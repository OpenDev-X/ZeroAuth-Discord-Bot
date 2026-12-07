import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleTriggerType,
  EmbedBuilder,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildMember,
  type Message,
  type PartialMessage,
  type TextChannel,
} from 'discord.js';
import {
  getBotConfig,
  isValidSnowflake,
  redactSensitiveText,
} from './config';
import { EMBED_COLORS } from './embeds';
import { getGuildRoleConfig } from './guild-settings';
import { getOfficialSystemsConfig } from './official-systems';

export type AutoModViolationType =
  | 'phishing'
  | 'executable_upload'
  | 'external_invite'
  | 'mass_mention'
  | 'message_flood'
  | 'duplicate_spam'
  | 'link_flood'
  | 'zalgo_spam';

export interface AutoModEvaluation {
  violation: AutoModViolationType;
  severity: 'critical' | 'high' | 'medium' | 'low';
  timeoutMs: number;
  immediateTimeout: boolean;
  reason: string;
  matchedEvidence: string;
}

const DANGEROUS_EXTENSIONS = new Set([
  '.exe',
  '.scr',
  '.bat',
  '.cmd',
  '.vbs',
  '.vbe',
  '.ps1',
  '.msi',
  '.hta',
  '.cpl',
  '.pif',
  '.lnk',
]);

const PHISHING_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'Discord Webhook URL',
    regex: /https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/i,
  },
  {
    label: 'Webhook.site exfiltration',
    regex: /https?:\/\/(?:www\.)?webhook\.site\/[A-Za-z0-9-]+/i,
  },
  {
    label: 'IP logger / Grabify link',
    regex: /https?:\/\/(?:www\.)?(?:grabify\.link|iplogger\.(?:org|com|co)|2no\.co|yip\.su)\b/i,
  },
  {
    label: 'Spoofed Discord / Steam / Roblox domain',
    regex: /https?:\/\/[^\s/]*(?:discrod|dlscord|discorcl|disc0rd|steamcornmunity|steancommunity|robiox|r0blox)\.[a-z]{2,}/i,
  },
  {
    label: 'Token grabber / scam keyword',
    regex: /\b(?:token\s*(?:grabber|logger)|free\s+discord\s+nitro|steamgift\.(?:com|org)|nitro\s+airdrop)\b/i,
  },
];

const INVITE_REGEX =
  /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg|discord\.io|discord\.me|invite\.gg)\/([A-Za-z0-9-]{2,64})/gi;

const URL_REGEX = /https?:\/\/[^\s<>()]+/gi;
const ZALGO_REGEX = /[\u0300-\u036f\u0489]/g;

interface UserMessageEntry {
  timestamp: number;
  normalizedText: string;
}

const recentMessagesMap = new Map<string, UserMessageEntry[]>();
const strikeHistoryMap = new Map<string, number[]>();
const guildInviteCache = new Map<string, { expiresAt: number; codes: Set<string> }>();
const recentJoinsMap = new Map<string, number[]>();
const lastRaidAlertMap = new Map<string, number>();

const FLOOD_WINDOW_MS = 6_000;
const FLOOD_MAX_MESSAGES = 5;
const DUPLICATE_WINDOW_MS = 15_000;
const DUPLICATE_MAX_COUNT = 3;
const STRIKE_WINDOW_MS = 30 * 60 * 1000;
const STRIKES_FOR_TIMEOUT = 3;
const RAID_WINDOW_MS = 15_000;
const RAID_JOIN_THRESHOLD = 6;
const RAID_ALERT_COOLDOWN_MS = 60_000;

export function resetAutoModStateForTests(): void {
  recentMessagesMap.clear();
  strikeHistoryMap.clear();
  guildInviteCache.clear();
  recentJoinsMap.clear();
  lastRaidAlertMap.clear();
}

export function evaluateStaticMessageContent(params: {
  content: string;
  attachmentNames?: string[];
  mentionCount?: number;
  mentionsEveryone?: boolean;
  allowedInviteCodes?: Set<string>;
}): AutoModEvaluation | null {
  const {
    content,
    attachmentNames = [],
    mentionCount = 0,
    mentionsEveryone = false,
    allowedInviteCodes = new Set<string>(),
  } = params;

  // 1. Phishing, token grabbers, and webhook exfiltration URLs
  for (const rule of PHISHING_PATTERNS) {
    const match = content.match(rule.regex);
    if (match) {
      return {
        violation: 'phishing',
        severity: 'critical',
        timeoutMs: 30 * 60 * 1000,
        immediateTimeout: true,
        reason: 'Blocked phishing, scam, or token-grabber link.',
        matchedEvidence: redactSensitiveText(match[0]).slice(0, 120),
      };
    }
  }

  // 2. Dangerous executable file uploads (.lua/.luau/.txt/.png remain allowed)
  for (const rawName of attachmentNames) {
    const lower = rawName.trim().toLowerCase();
    const dotIdx = lower.lastIndexOf('.');
    const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';
    if (DANGEROUS_EXTENSIONS.has(ext)) {
      return {
        violation: 'executable_upload',
        severity: 'high',
        timeoutMs: 15 * 60 * 1000,
        immediateTimeout: false,
        reason: `Blocked potentially unsafe executable upload (\`${ext}\`).`,
        matchedEvidence: rawName.slice(0, 100),
      };
    }
  }

  // 3. Unauthorized external Discord invites
  INVITE_REGEX.lastIndex = 0;
  let inviteMatch: RegExpExecArray | null;
  while ((inviteMatch = INVITE_REGEX.exec(content)) !== null) {
    const code = inviteMatch[1]?.toLowerCase();
    if (code && !allowedInviteCodes.has(code)) {
      return {
        violation: 'external_invite',
        severity: 'medium',
        timeoutMs: 10 * 60 * 1000,
        immediateTimeout: false,
        reason: 'Unauthorized external Discord server invite links are not allowed.',
        matchedEvidence: inviteMatch[0].slice(0, 100),
      };
    }
  }

  // 4. Mass mention / @everyone abuse
  if (mentionsEveryone || mentionCount >= 5) {
    return {
      violation: 'mass_mention',
      severity: 'high',
      timeoutMs: 10 * 60 * 1000,
      immediateTimeout: mentionCount >= 8 || mentionsEveryone,
      reason: 'Mass mentions and unauthorized @everyone/@here pings are not allowed.',
      matchedEvidence: mentionsEveryone
        ? '@everyone / @here attempt'
        : `${mentionCount} mentions in one message`,
    };
  }

  // 5. Link flood (4+ URLs in a single message)
  const urls = content.match(URL_REGEX);
  if (urls && urls.length >= 4) {
    return {
      violation: 'link_flood',
      severity: 'medium',
      timeoutMs: 10 * 60 * 1000,
      immediateTimeout: false,
      reason: 'Blocked excessive external links (link spam).',
      matchedEvidence: `${urls.length} URLs in one message`,
    };
  }

  // 6. ZalGo / corrupted character spam
  const zalgoMatches = content.match(ZALGO_REGEX);
  if (zalgoMatches && zalgoMatches.length >= 15) {
    return {
      violation: 'zalgo_spam',
      severity: 'low',
      timeoutMs: 5 * 60 * 1000,
      immediateTimeout: false,
      reason: 'Blocked excessive ZalGo / corrupted text spam.',
      matchedEvidence: `${zalgoMatches.length} combining characters`,
    };
  }

  return null;
}

export function evaluateFloodAndDuplicates(params: {
  guildId: string;
  userId: string;
  content: string;
  nowMs?: number;
}): AutoModEvaluation | null {
  const now = params.nowMs ?? Date.now();
  const key = `${params.guildId}:${params.userId}`;
  const normalizedText = params.content
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 240);

  const entries = (recentMessagesMap.get(key) ?? []).filter(
    (e) => now - e.timestamp <= DUPLICATE_WINDOW_MS,
  );
  entries.push({ timestamp: now, normalizedText });
  recentMessagesMap.set(key, entries);

  const burstCount = entries.filter((e) => now - e.timestamp <= FLOOD_WINDOW_MS).length;
  if (burstCount >= FLOOD_MAX_MESSAGES) {
    return {
      violation: 'message_flood',
      severity: 'high',
      timeoutMs: 5 * 60 * 1000,
      immediateTimeout: true,
      reason: 'Slow down — rapid message flood detected.',
      matchedEvidence: `${burstCount} messages within ${FLOOD_WINDOW_MS / 1000}s`,
    };
  }

  if (normalizedText.length >= 8) {
    const dupCount = entries.filter(
      (e) => e.normalizedText === normalizedText,
    ).length;
    if (dupCount >= DUPLICATE_MAX_COUNT) {
      return {
        violation: 'duplicate_spam',
        severity: 'medium',
        timeoutMs: 5 * 60 * 1000,
        immediateTimeout: false,
        reason: 'Blocked repeated duplicate message spam.',
        matchedEvidence: `${dupCount} identical messages within ${DUPLICATE_WINDOW_MS / 1000}s`,
      };
    }
  }

  return null;
}

function recordUserStrike(guildId: string, userId: string, nowMs = Date.now()): number {
  const key = `${guildId}:${userId}`;
  const active = (strikeHistoryMap.get(key) ?? []).filter(
    (ts) => nowMs - ts <= STRIKE_WINDOW_MS,
  );
  active.push(nowMs);
  strikeHistoryMap.set(key, active);
  return active.length;
}

function discoverStaffRoleIds(guild: Guild): string[] {
  const sysCfg = getOfficialSystemsConfig(guild.id);
  const roleCfg = getGuildRoleConfig(guild.id);
  const byName = guild.roles.cache
    .filter((r) =>
      /^(founder|core\s*dev|moderator|support|staff|admin|mod)$/i.test(r.name.trim()),
    )
    .map((r) => r.id);

  return Array.from(
    new Set(
      [
        sysCfg?.roles.founderRoleId,
        sysCfg?.roles.coreDevRoleId,
        sysCfg?.roles.moderatorRoleId,
        sysCfg?.roles.supportRoleId,
        ...roleCfg.allowedKeyGenRoleIds,
        ...byName,
      ].filter((id): id is string => isValidSnowflake(id)),
    ),
  );
}

function discoverExemptChannelIds(guild: Guild): string[] {
  const sysCfg = getOfficialSystemsConfig(guild.id);
  const byName = guild.channels.cache
    .filter(
      (c) =>
        !c.isThread() &&
        /^(staff-chat|mod-logs|zeroauth-audit-logs|security-alerts|automod-logs|announcements|welcome|rules-and-roles|welcome-and-rules|website-and-links|quickstart-and-docs|script-catalog|giveaways-and-drops)$/i.test(
          c.name.trim(),
        ),
    )
    .map((c) => c.id);

  return Array.from(
    new Set(
      [
        sysCfg?.channels.staffChatChannelId,
        sysCfg?.channels.modLogsChannelId,
        sysCfg?.channels.auditLogsChannelId,
        sysCfg?.channels.securityAlertsChannelId,
        sysCfg?.channels.announcementsChannelId,
        sysCfg?.channels.welcomeChannelId,
        sysCfg?.channels.memberWelcomeChannelId,
        sysCfg?.channels.websiteLinksChannelId,
        sysCfg?.channels.quickstartChannelId,
        sysCfg?.channels.scriptsChannelId,
        sysCfg?.channels.giveawaysChannelId,
        ...byName,
      ].filter((id): id is string => isValidSnowflake(id)),
    ),
  );
}

async function resolveSecurityLogChannel(guild: Guild): Promise<TextChannel | null> {
  const sysCfg = getOfficialSystemsConfig(guild.id);
  const preferredIds = [
    sysCfg?.channels.securityAlertsChannelId,
    sysCfg?.channels.modLogsChannelId,
    sysCfg?.channels.auditLogsChannelId,
  ].filter((id): id is string => isValidSnowflake(id));

  for (const id of preferredIds) {
    const ch =
      guild.channels.cache.get(id) ??
      (await guild.channels.fetch(id).catch(() => null));
    if (ch && ch.isTextBased() && !ch.isVoiceBased() && !ch.isThread()) {
      return ch as TextChannel;
    }
  }

  // Fallback discovery by common channel name even if .setup has never been run
  const byName = guild.channels.cache.find(
    (c) =>
      !c.isThread() &&
      c.isTextBased() &&
      !c.isVoiceBased() &&
      /^(security-alerts|automod-logs|mod-logs|zeroauth-audit-logs|logs)$/i.test(
        c.name.trim(),
      ),
  );
  return byName ? (byName as TextChannel) : null;
}

async function getAllowedInviteCodes(guild: Guild): Promise<Set<string>> {
  const now = Date.now();
  const cached = guildInviteCache.get(guild.id);
  if (cached && now < cached.expiresAt) {
    return cached.codes;
  }

  const codes = new Set<string>();
  const targetGuilds: Guild[] = [guild];

  // Also whitelist official main/backup failover server invites so failover links aren't blocked
  try {
    const cfg = getBotConfig();
    for (const id of [cfg.mainGuildId, cfg.backupGuildId]) {
      if (isValidSnowflake(id) && id !== guild.id) {
        const other = guild.client.guilds.cache.get(id);
        if (other) targetGuilds.push(other);
      }
    }
  } catch {
    // Ignore config read issues
  }

  for (const g of targetGuilds) {
    if (g.vanityURLCode) {
      codes.add(g.vanityURLCode.toLowerCase());
    }
    const me = g.members.me ?? (await g.members.fetchMe().catch(() => null));
    if (me?.permissions.has(PermissionFlagsBits.ManageGuild)) {
      const invites = await g.invites.fetch().catch(() => null);
      if (invites) {
        for (const inv of invites.values()) {
          codes.add(inv.code.toLowerCase());
        }
      }
    }
  }

  guildInviteCache.set(guild.id, {
    expiresAt: now + 5 * 60 * 1000,
    codes,
  });
  return codes;
}

async function isPrivilegedStaffMember(
  guild: Guild,
  member: GuildMember | null,
  userId: string,
): Promise<boolean> {
  if (userId === guild.ownerId) {
    return true;
  }
  const resolved =
    member ?? (await guild.members.fetch(userId).catch(() => null));
  if (!resolved) {
    return false;
  }
  if (
    resolved.permissions.has(PermissionFlagsBits.Administrator) ||
    resolved.permissions.has(PermissionFlagsBits.ManageMessages) ||
    resolved.permissions.has(PermissionFlagsBits.ModerateMembers)
  ) {
    return true;
  }
  const staffIds = discoverStaffRoleIds(guild);
  return staffIds.some((id) => resolved.roles.cache.has(id));
}

export async function ensureAutonomousNativeAutoMod(guild: Guild): Promise<number> {
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me || !me.permissions.has(PermissionFlagsBits.ManageGuild)) {
    console.warn(
      `[ZeroAuth AutoMod] Missing "Manage Server" permission in "${guild.name}" (${guild.id}); native Discord AutoMod rules skipped (real-time bot filtering remains active).`,
    );
    return 0;
  }

  try {
    const existing = await guild.autoModerationRules.fetch();
    const staffRoleIds = discoverStaffRoleIds(guild);
    const exemptChannelIds = discoverExemptChannelIds(guild);
    let created = 0;

    const addIfMissing = async (
      name: string,
      triggerType: AutoModerationRuleTriggerType,
      triggerMetadata: Record<string, unknown>,
    ) => {
      if (existing.some((r) => r.name === name)) {
        return;
      }
      await guild.autoModerationRules.create({
        name,
        eventType: AutoModerationRuleEventType.MessageSend,
        triggerType,
        triggerMetadata,
        actions: [
          {
            type: AutoModerationActionType.BlockMessage,
            metadata: {
              customMessage:
                'Blocked by ZeroAuth Autonomous AutoMod: phishing, external invites, or mass mentions are disallowed.',
            },
          },
        ],
        exemptRoles: staffRoleIds,
        exemptChannels: exemptChannelIds,
        enabled: true,
        reason: 'ZeroAuth autonomous AutoMod protection (auto-initialized on startup)',
      });
      created += 1;
    };

    await addIfMissing('ZeroAuth Anti-Phishing & Token Grabber', AutoModerationRuleTriggerType.Keyword, {
      keywordFilter: ['*token grabber*', '*token logger*', '*free nitro*', '*steamgift*', '*webhook.site/*'],
    });

    await addIfMissing('ZeroAuth Anti-Invite Links', AutoModerationRuleTriggerType.Keyword, {
      regexPatterns: [
        'discord\\.gg/[A-Za-z0-9-]+',
        'discord\\.com/invite/[A-Za-z0-9-]+',
        'discordapp\\.com/invite/[A-Za-z0-9-]+',
        'dsc\\.gg/[A-Za-z0-9-]+',
      ],
    });

    await addIfMissing('ZeroAuth Anti-Mention Spam', AutoModerationRuleTriggerType.MentionSpam, {
      mentionTotalLimit: 5,
      mentionRaidProtectionEnabled: true,
    });

    return created;
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Unable to sync native AutoMod rules',
    );
    console.warn(`[ZeroAuth AutoMod] Native rule sync warning in "${guild.name}": ${msg}`);
    return 0;
  }
}

export async function bootstrapGuildAutonomousAutoMod(
  guild: Guild,
  hasMessageContentIntent = true,
): Promise<void> {
  const created = await ensureAutonomousNativeAutoMod(guild);
  if (created > 0) {
    console.info(
      `[ZeroAuth AutoMod] Provisioned ${created} native AutoMod rule(s) automatically in "${guild.name}".`,
    );
  }

  if (!hasMessageContentIntent) {
    const logCh = await resolveSecurityLogChannel(guild);
    if (logCh) {
      await logCh
        .send({
          embeds: [
            new EmbedBuilder()
              .setColor(EMBED_COLORS.AMBER)
              .setAuthor({ name: 'ZEROAUTH AUTOMOD • INTENT NOTICE' })
              .setTitle('⚠️ Message Content Intent Disabled')
              .setDescription(
                'Enable **Message Content Intent** in **Discord Developer Portal → Bot → Privileged Gateway Intents** and restart the bot so ZeroAuth AutoMod and `#verify` message auto-purge can inspect message text.',
              )
              .setTimestamp(),
          ],
        })
        .catch(() => undefined);
    }
  }
}

export async function bootstrapAutonomousAutoMod(
  client: Client,
  hasMessageContentIntent = true,
): Promise<void> {
  let protectedGuilds = 0;
  for (const guild of client.guilds.cache.values()) {
    protectedGuilds += 1;
    await bootstrapGuildAutonomousAutoMod(guild, hasMessageContentIntent);
  }
  console.info(
    `[ZeroAuth AutoMod] Autonomous protection active across ${protectedGuilds} server(s) (zero commands required).`,
  );
}

async function enforceAutoModViolation(
  message: Message,
  result: AutoModEvaluation,
  isPrivilegedStaff: boolean,
): Promise<void> {
  const guild = message.guild;
  if (!guild) {
    return;
  }

  // Delete offending message immediately
  const deleted = await message
    .delete()
    .then(() => true)
    .catch((err) => {
      const msg = redactSensitiveText(err instanceof Error ? err.message : 'Delete failed');
      console.warn(
        `[ZeroAuth AutoMod] Could not delete message in "${guild.name}" (#${message.channelId}): ${msg}`,
      );
      return false;
    });

  const strikes = isPrivilegedStaff
    ? 1
    : recordUserStrike(guild.id, message.author.id);
  const shouldTimeout =
    !isPrivilegedStaff && (result.immediateTimeout || strikes >= STRIKES_FOR_TIMEOUT);
  let timedOutMinutes: number | null = null;

  if (shouldTimeout) {
    const member =
      message.member ?? (await guild.members.fetch(message.author.id).catch(() => null));
    const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    if (
      member &&
      member.moderatable &&
      me?.permissions.has(PermissionFlagsBits.ModerateMembers)
    ) {
      const ok = await member
        .timeout(result.timeoutMs, `ZeroAuth AutoMod: ${result.reason}`)
        .then(() => true)
        .catch(() => false);
      if (ok) {
        timedOutMinutes = Math.max(1, Math.round(result.timeoutMs / 60_000));
      }
    }
  }

  // Self-destructing channel warning so public chats stay clean
  if (message.channel && message.channel.isTextBased() && message.channel.isSendable()) {
    const warningText = isPrivilegedStaff
      ? `🛡️ <@${message.author.id}> ${result.reason} *(Post allowed invites in \`#announcements\` or \`#staff-chat\`)*`
      : timedOutMinutes
        ? `🛡️ <@${message.author.id}> ${result.reason} (**Timed out for ${timedOutMinutes}m**, strike ${strikes})`
        : `🛡️ <@${message.author.id}> ${result.reason} (Strike ${strikes}/${STRIKES_FOR_TIMEOUT})`;

    const notice = await message.channel
      .send({ content: warningText })
      .catch(() => null);

    if (notice) {
      setTimeout(() => {
        void notice.delete().catch(() => undefined);
      }, 8_000);
    }
  }

  // Best-effort DM notice on violation / timeout for non-staff
  if (!isPrivilegedStaff) {
    await message.author
      .send({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.CRIMSON)
            .setTitle(`🛡️ ZeroAuth AutoMod • ${guild.name}`)
            .setDescription(
              timedOutMinutes
                ? `You were timed out for **${timedOutMinutes} minute(s)**: ${result.reason}`
                : `Your message in **${guild.name}** was removed by AutoMod: ${result.reason} (Strike ${strikes}/${STRIKES_FOR_TIMEOUT})`,
            )
            .setTimestamp(),
        ],
      })
      .catch(() => undefined);
  }

  // Audit log in #security-alerts / #mod-logs
  const logCh = await resolveSecurityLogChannel(guild);
  if (logCh) {
    const sanitizedSnippet = message.content?.trim()
      ? redactSensitiveText(message.content.trim()).slice(0, 400)
      : '*Attachment / Empty text*';

    await logCh
      .send({
        embeds: [
          new EmbedBuilder()
            .setColor(
              result.severity === 'critical'
                ? EMBED_COLORS.CRIMSON
                : result.severity === 'high'
                  ? EMBED_COLORS.AMBER
                  : EMBED_COLORS.PURPLE,
            )
            .setAuthor({ name: 'ZEROAUTH AUTONOMOUS AUTOMOD • ACTION TAKEN' })
            .setTitle(`🛡️ ${result.violation.replace(/_/g, ' ').toUpperCase()}`)
            .addFields(
              { name: 'User', value: `<@${message.author.id}> (\`${message.author.tag}\`)`, inline: true },
              { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
              {
                name: 'Action',
                value: isPrivilegedStaff
                  ? deleted
                    ? 'Deleted + Staff Warned'
                    : 'Staff Warned'
                  : timedOutMinutes
                    ? `Deleted + ${timedOutMinutes}m Timeout (Strike ${strikes})`
                    : deleted
                      ? `Deleted (Strike ${strikes}/${STRIKES_FOR_TIMEOUT})`
                      : `Warned (Strike ${strikes}/${STRIKES_FOR_TIMEOUT})`,
                inline: true,
              },
              { name: 'Trigger', value: result.matchedEvidence, inline: false },
              { name: 'Message (Redacted)', value: sanitizedSnippet, inline: false },
            )
            .setTimestamp(),
        ],
      })
      .catch(() => undefined);
  }
}

export async function handleAutonomousMessageAutoMod(
  message: Message,
): Promise<boolean> {
  if (message.author.bot || message.webhookId || !message.inGuild() || !message.guildId) {
    return false;
  }

  const guild = message.guild;
  const exemptChannels = discoverExemptChannelIds(guild);
  if (exemptChannels.includes(message.channelId)) {
    return false;
  }

  const isPrivileged = await isPrivilegedStaffMember(guild, message.member, message.author.id);
  const attachmentNames = Array.from(message.attachments.values()).map((a) => a.name || '');
  const mentionCount = message.mentions.users.size + message.mentions.roles.size;
  const mentionsEveryone = message.mentions.everyone;
  const allowedInvites = await getAllowedInviteCodes(guild);

  const staticHit = evaluateStaticMessageContent({
    content: message.content || '',
    attachmentNames,
    mentionCount,
    mentionsEveryone,
    allowedInviteCodes: allowedInvites,
  });

  if (staticHit) {
    // Staff/Owners bypass spam/caps/uploads, but external Discord invites & phishing in regular chat channels still trigger purge+warn
    if (
      isPrivileged &&
      staticHit.violation !== 'external_invite' &&
      staticHit.violation !== 'phishing'
    ) {
      return false;
    }
    await enforceAutoModViolation(message, staticHit, isPrivileged);
    return true;
  }

  if (isPrivileged) {
    return false;
  }

  const floodHit = evaluateFloodAndDuplicates({
    guildId: guild.id,
    userId: message.author.id,
    content: message.content || '',
  });

  if (floodHit) {
    await enforceAutoModViolation(message, floodHit, false);
    return true;
  }

  return false;
}

export async function handleAutonomousMessageUpdateAutoMod(
  _oldMessage: Message | PartialMessage,
  newMessage: Message | PartialMessage,
): Promise<boolean> {
  if (!newMessage.inGuild() || !newMessage.guildId) {
    return false;
  }
  if (newMessage.partial) {
    const fetched = await newMessage.fetch().catch(() => null);
    if (!fetched) return false;
    return handleAutonomousMessageAutoMod(fetched);
  }
  return handleAutonomousMessageAutoMod(newMessage);
}

export async function handleAutonomousMemberAutoMod(
  member: GuildMember,
): Promise<void> {
  if (member.user.bot) {
    return;
  }

  const now = Date.now();
  const existing = (recentJoinsMap.get(member.guild.id) ?? []).filter(
    (ts) => now - ts <= RAID_WINDOW_MS,
  );
  existing.push(now);
  recentJoinsMap.set(member.guild.id, existing);

  if (existing.length < RAID_JOIN_THRESHOLD) {
    return;
  }

  // Active join burst detected: timeout ultra-new accounts (<24h) automatically for 10m
  const accountAgeMs = now - member.user.createdTimestamp;
  let quarantinedNewAccount = false;
  if (accountAgeMs < 24 * 60 * 60 * 1000 && member.moderatable) {
    const me =
      member.guild.members.me ??
      (await member.guild.members.fetchMe().catch(() => null));
    if (me?.permissions.has(PermissionFlagsBits.ModerateMembers)) {
      quarantinedNewAccount = await member
        .timeout(10 * 60 * 1000, 'ZeroAuth Anti-Raid: new account joined during rapid join burst')
        .then(() => true)
        .catch(() => false);
    }
  }

  const lastAlert = lastRaidAlertMap.get(member.guild.id) ?? 0;
  if (now - lastAlert < RAID_ALERT_COOLDOWN_MS && !quarantinedNewAccount) {
    return;
  }
  lastRaidAlertMap.set(member.guild.id, now);

  const logCh = await resolveSecurityLogChannel(member.guild);
  if (logCh) {
    await logCh
      .send({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.CRIMSON)
            .setAuthor({ name: 'ZEROAUTH ANTI-RAID SHIELD • BURST DETECTED' })
            .setTitle('🚨 Rapid Member Join Burst Detected')
            .setDescription(
              `**${existing.length} members** joined **${member.guild.name}** within ${RAID_WINDOW_MS / 1000} seconds.`,
            )
            .addFields(
              { name: 'Latest Member', value: `<@${member.id}> (\`${member.user.tag}\`)`, inline: true },
              {
                name: 'Protective Action',
                value: quarantinedNewAccount
                  ? 'Auto-timed out <24h account for 10m'
                  : 'Monitoring join wave',
                inline: true,
              },
            )
            .setTimestamp(),
        ],
      })
      .catch(() => undefined);
  }
}
