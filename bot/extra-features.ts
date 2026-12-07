import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type Guild,
  type GuildMember,
  type Message,
  type TextChannel,
  type User,
} from 'discord.js';
import {
  ANIMATED_BANNER_ATTACHMENT_URL,
  ANIMATED_ORB_ATTACHMENT_URL,
} from './animated-banner';
import {
  isValidSnowflake,
  redactSensitiveText,
} from './config';
import {
  EMBED_COLORS,
  buildAnimatedCommandStageEmbed,
  buildScriptsCatalogEmbed,
  createAnimatedBannerAttachment,
  createAnimatedOrbAttachment,
  extractMintedKeys,
  resolveGetKeyUrl,
} from './embeds';
import { getGuildRoleConfig } from './guild-settings';
import {
  claimOfficialTicket,
  closeTicketChannel,
  createCustomSupportTicket,
  deletePrefixTriggerMessage,
  getOfficialSystemsConfig,
  getOpenTicketsList,
  isOfficialStaffMember,
  isStrictOfficialGuild,
  loadOfficialSystems,
  markTicketInactivityWarned,
  parseTargetUserId,
  resolveTextChannel,
  sendToConfiguredChannel,
} from './official-systems';
import {
  buildAntiNukeRestoreResultEmbed,
  buildAntiNukeStatusEmbed,
  captureServerSnapshot,
  getGuildAntiNukeConfig,
  loadAntiNukeState,
  restoreGuildFromSnapshot,
  setAntiNukeEnabled,
  setAntiNukePunishMode,
  updateAntiNukeWhitelist,
} from './anti-nuke';
import {
  getActorGuildContext,
  isCertifiedOrOwnerInteraction,
  isPersonalServerGuildId,
  isServerOwnerInteraction,
} from './permissions';
import { globalRateLimiter } from './rate-limiter';
import type { ZeroAuthKeyType } from './types';
import { zeroAuthClient } from './zeroauth-client';

export const EXTRA_BUTTON_IDS = {
  TICKET_RATE_PREFIX: 'extra_ticket_rate:',
  DROP_CLAIM_PREFIX: 'extra_drop_claim:',
  GIVEAWAY_ENTER_PREFIX: 'extra_gw_enter:',
  UNQUARANTINE_PREFIX: 'extra_unquarantine:',
  QUARANTINE_APPEAL_PREFIX: 'extra_quarantine_appeal:',
  SYNC_MY_ROLES: 'extra_sync_my_roles',
} as const;

interface ModWarningRecord {
  caseId: number;
  guildId: string;
  userId: string;
  moderatorId: string;
  reason: string;
  createdAt: string;
}

interface KeyDropRecord {
  id: string;
  guildId: string;
  channelId: string;
  messageId?: string | null;
  createdById: string;
  prizeLabel: string;
  mintedKey: string;
  keyType: ZeroAuthKeyType;
  durationDays: number;
  claimedById?: string | null;
  claimedAt?: string | null;
  createdAt: string;
}

interface GiveawayRecord {
  id: string;
  guildId: string;
  channelId: string;
  messageId?: string | null;
  hostId: string;
  prizeLabel: string;
  winnerCount: number;
  durationDays: number;
  keyType: ZeroAuthKeyType;
  participants: string[];
  winners: string[];
  endsAt: string;
  ended: boolean;
  createdAt: string;
}

interface TicketRatingRecord {
  guildId: string;
  ticketNumber: number;
  userId: string;
  staffId?: string | null;
  score: number;
  createdAt: string;
}

interface GuildExtraConfig {
  modCaseCounter: number;
  liveStatusMessageId?: string | null;
  scriptsCatalogMessageId?: string | null;
  altShieldDays: number; // 0 = disabled, default 3
}

interface StoredExtrasFile {
  guilds: Record<string, GuildExtraConfig>;
  warnings: Record<string, ModWarningRecord[]>; // key: `${guildId}:${userId}`
  drops: Record<string, KeyDropRecord>;
  giveaways: Record<string, GiveawayRecord>;
  ratings: TicketRatingRecord[];
}

const DEFAULT_EXTRAS_FILE = path.resolve(
  process.cwd(),
  'zeroauth-extras-state.json',
);

const DEFAULT_ALT_SHIELD_DAYS = 3;
const TICKET_INACTIVITY_WARN_MS = 24 * 60 * 60 * 1000;
const TICKET_INACTIVITY_CLOSE_MS = 36 * 60 * 60 * 1000;

let extrasLoaded = false;
const guildExtrasCache = new Map<string, GuildExtraConfig>();
const warningsCache = new Map<string, ModWarningRecord[]>();
const dropsCache = new Map<string, KeyDropRecord>();
const giveawaysCache = new Map<string, GiveawayRecord>();
const ratingsCache: TicketRatingRecord[] = [];
const dropClaimLocks = new Set<string>();

function getExtrasFilePath(): string {
  return process.env.EXTRA_FEATURES_FILE?.trim() || DEFAULT_EXTRAS_FILE;
}

function getGuildExtraConfig(guildId: string): GuildExtraConfig {
  const existing = guildExtrasCache.get(guildId);
  if (existing) {
    return existing;
  }
  const fresh: GuildExtraConfig = {
    modCaseCounter: 0,
    liveStatusMessageId: null,
    scriptsCatalogMessageId: null,
    altShieldDays: DEFAULT_ALT_SHIELD_DAYS,
  };
  guildExtrasCache.set(guildId, fresh);
  return fresh;
}

export async function loadExtraFeatures(): Promise<void> {
  if (extrasLoaded) {
    return;
  }
  extrasLoaded = true;

  try {
    const raw = await fs.readFile(getExtrasFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredExtrasFile>;
    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    if (parsed.guilds && typeof parsed.guilds === 'object') {
      for (const [guildId, cfg] of Object.entries(parsed.guilds)) {
        if (!isValidSnowflake(guildId) || !cfg || typeof cfg !== 'object') continue;
        guildExtrasCache.set(guildId, {
          modCaseCounter:
            typeof cfg.modCaseCounter === 'number' && cfg.modCaseCounter >= 0
              ? Math.floor(cfg.modCaseCounter)
              : 0,
          liveStatusMessageId: isValidSnowflake(cfg.liveStatusMessageId)
            ? cfg.liveStatusMessageId
            : null,
          scriptsCatalogMessageId: isValidSnowflake(cfg.scriptsCatalogMessageId)
            ? cfg.scriptsCatalogMessageId
            : null,
          altShieldDays:
            typeof cfg.altShieldDays === 'number' && cfg.altShieldDays >= 0
              ? Math.min(30, Math.floor(cfg.altShieldDays))
              : DEFAULT_ALT_SHIELD_DAYS,
        });
      }
    }

    if (parsed.warnings && typeof parsed.warnings === 'object') {
      for (const [key, list] of Object.entries(parsed.warnings)) {
        if (Array.isArray(list)) {
          warningsCache.set(key, list.slice(-50));
        }
      }
    }

    if (parsed.drops && typeof parsed.drops === 'object') {
      for (const [id, drop] of Object.entries(parsed.drops)) {
        if (drop && typeof drop === 'object' && isValidSnowflake(drop.guildId)) {
          dropsCache.set(id, drop);
        }
      }
    }

    if (parsed.giveaways && typeof parsed.giveaways === 'object') {
      for (const [id, gw] of Object.entries(parsed.giveaways)) {
        if (gw && typeof gw === 'object' && isValidSnowflake(gw.guildId)) {
          giveawaysCache.set(id, {
            ...gw,
            participants: Array.isArray(gw.participants) ? gw.participants : [],
            winners: Array.isArray(gw.winners) ? gw.winners : [],
          });
        }
      }
    }

    if (Array.isArray(parsed.ratings)) {
      ratingsCache.push(...parsed.ratings.slice(-200));
    }
  } catch {
    // Missing state file on initial startup is expected.
  }
}

async function persistExtraFeatures(): Promise<void> {
  const payload: StoredExtrasFile = {
    guilds: Object.fromEntries(guildExtrasCache.entries()),
    warnings: Object.fromEntries(warningsCache.entries()),
    drops: Object.fromEntries(dropsCache.entries()),
    giveaways: Object.fromEntries(giveawaysCache.entries()),
    ratings: ratingsCache.slice(-200),
  };

  try {
    await fs.writeFile(
      getExtrasFilePath(),
      JSON.stringify(payload, null, 2),
      'utf8',
    );
  } catch {
    // Continue operating in-memory if filesystem is read-only.
  }
}

export function parseDurationToMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  const match = cleaned.match(/^(\d+)\s*(s|sec|m|min|h|hr|d|day)?$/);
  if (!match) return null;
  const amount = Number.parseInt(match[1], 10);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2] || 'm';

  const mult =
    unit.startsWith('s')
      ? 1_000
      : unit.startsWith('m')
        ? 60_000
        : unit.startsWith('h')
          ? 3_600_000
          : 86_400_000;

  return amount * mult;
}

function formatModDuration(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins >= 1440 && mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`;
  return `${Math.max(1, mins)}m`;
}

function nextModCaseNumber(guildId: string): number {
  const cfg = getGuildExtraConfig(guildId);
  cfg.modCaseCounter += 1;
  return cfg.modCaseCounter;
}

function assertModHierarchy(params: {
  guild: Guild;
  actorId: string;
  actorHighestPos: number;
  targetMember: GuildMember | null;
  targetUserId: string;
}): void {
  const { guild, actorId, actorHighestPos, targetMember, targetUserId } = params;
  if (targetUserId === actorId) {
    throw new Error('You cannot run moderation actions on yourself.');
  }
  if (targetUserId === guild.ownerId) {
    throw new Error('Cannot moderate the Discord Server Owner.');
  }
  if (targetUserId === guild.client.user?.id) {
    throw new Error('Cannot moderate ZeroAuth Bot.');
  }
  if (
    targetMember &&
    actorId !== guild.ownerId &&
    targetMember.roles.highest.position >= actorHighestPos
  ) {
    throw new Error(
      'Role hierarchy prevents moderating a member with an equal or higher role than yours.',
    );
  }
}

async function logModActionToGuild(params: {
  guild: Guild;
  caseId: number;
  action: string;
  color: number;
  moderatorId: string;
  targetDisplay: string;
  reason: string;
  extraField?: { name: string; value: string };
}): Promise<void> {
  const sysCfg = getOfficialSystemsConfig(params.guild.id);
  const channelId =
    sysCfg?.channels.modLogsChannelId || sysCfg?.channels.auditLogsChannelId;
  if (!channelId) return;

  const embed = new EmbedBuilder()
    .setColor(params.color)
    .setAuthor({
      name: `ZEROAUTH MODERATION • CASE #${String(params.caseId).padStart(4, '0')}`,
    })
    .setTitle(`🛡️ ${params.action}`)
    .addFields(
      { name: 'Target', value: params.targetDisplay, inline: true },
      { name: 'Moderator', value: `<@${params.moderatorId}>`, inline: true },
      ...(params.extraField
        ? [{ ...params.extraField, inline: true }]
        : []),
      {
        name: 'Reason',
        value: redactSensitiveText(params.reason).slice(0, 500),
        inline: false,
      },
    )
    .setTimestamp();

  await sendToConfiguredChannel(params.guild, channelId, embed);
}

// =============================================================================
// 1. STAFF MODERATION & LOCKDOWN HELPERS
// =============================================================================

async function performWarn(params: {
  guild: Guild;
  actor: User;
  actorMember: GuildMember | null;
  targetUser: User;
  targetMember: GuildMember | null;
  reason: string;
}): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  const actorPos = params.actorMember?.roles.highest.position ?? 0;
  assertModHierarchy({
    guild: params.guild,
    actorId: params.actor.id,
    actorHighestPos: actorPos,
    targetMember: params.targetMember,
    targetUserId: params.targetUser.id,
  });

  const safeReason = redactSensitiveText(params.reason.trim() || 'No reason provided').slice(0, 400);
  const caseId = nextModCaseNumber(params.guild.id);
  const key = `${params.guild.id}:${params.targetUser.id}`;
  const list = warningsCache.get(key) ?? [];
  list.push({
    caseId,
    guildId: params.guild.id,
    userId: params.targetUser.id,
    moderatorId: params.actor.id,
    reason: safeReason,
    createdAt: new Date().toISOString(),
  });
  warningsCache.set(key, list.slice(-50));
  await persistExtraFeatures();

  await params.targetUser
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle(`⚠️ Warning Received in ${params.guild.name}`)
          .setDescription(`You have received a staff warning (**Case #${String(caseId).padStart(4, '0')}**).`)
          .addFields(
            { name: 'Reason', value: safeReason, inline: false },
            { name: 'Total Warnings', value: `\`${list.length}\``, inline: true },
          )
          .setTimestamp(),
      ],
    })
    .catch(() => undefined);

  await logModActionToGuild({
    guild: params.guild,
    caseId,
    action: 'Member Warned',
    color: EMBED_COLORS.AMBER,
    moderatorId: params.actor.id,
    targetDisplay: `<@${params.targetUser.id}> (\`${params.targetUser.tag}\`)`,
    reason: safeReason,
    extraField: { name: 'Warning Count', value: `\`${list.length}\`` },
  });

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.AMBER)
    .setTitle(`⚠️ Warned ${params.targetUser.tag}`)
    .setDescription(
      `<@${params.targetUser.id}> has been warned (**Case #${String(caseId).padStart(4, '0')}**).\n**Reason:** ${safeReason}\n**Total Warnings:** \`${list.length}\``,
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

async function performWarningsLookup(
  guild: Guild,
  targetUser: User,
): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  const list = warningsCache.get(`${guild.id}:${targetUser.id}`) ?? [];
  const lines =
    list.length > 0
      ? list
          .slice(-10)
          .reverse()
          .map((w) => {
            const unix = Math.floor(Date.parse(w.createdAt) / 1000);
            return `• **Case #${String(w.caseId).padStart(4, '0')}** (<t:${unix}:R>) by <@${w.moderatorId}>\n  ${w.reason}`;
          })
          .join('\n')
      : 'No warnings recorded for this member.';

  return new EmbedBuilder()
    .setColor(list.length > 0 ? EMBED_COLORS.AMBER : EMBED_COLORS.EMERALD)
    .setTitle(`📋 Warnings for ${targetUser.tag}`)
    .setDescription(lines.slice(0, 3800))
    .addFields({ name: 'Total Recorded', value: `\`${list.length}\``, inline: true })
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

async function performClearWarnings(
  guild: Guild,
  actor: User,
  targetUser: User,
): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  const key = `${guild.id}:${targetUser.id}`;
  const count = warningsCache.get(key)?.length ?? 0;
  warningsCache.delete(key);
  const caseId = nextModCaseNumber(guild.id);
  await persistExtraFeatures();

  await logModActionToGuild({
    guild,
    caseId,
    action: 'Warnings Cleared',
    color: EMBED_COLORS.EMERALD,
    moderatorId: actor.id,
    targetDisplay: `<@${targetUser.id}> (\`${targetUser.tag}\`)`,
    reason: `Cleared ${count} warning(s).`,
  });

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.EMERALD)
    .setTitle('🧹 Warnings Cleared')
    .setDescription(`Cleared **${count}** warning(s) for <@${targetUser.id}>.`)
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

async function performTimeout(params: {
  guild: Guild;
  actor: User;
  actorMember: GuildMember | null;
  targetMember: GuildMember;
  durationMs: number;
  reason: string;
}): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  const actorPos = params.actorMember?.roles.highest.position ?? 0;
  assertModHierarchy({
    guild: params.guild,
    actorId: params.actor.id,
    actorHighestPos: actorPos,
    targetMember: params.targetMember,
    targetUserId: params.targetMember.id,
  });

  const clampedMs = Math.min(28 * 86_400_000, Math.max(60_000, params.durationMs));
  const safeReason = redactSensitiveText(params.reason.trim() || 'Moderator action').slice(0, 400);
  if (!params.targetMember.moderatable) {
    throw new Error('I do not have permission/hierarchy to timeout this member.');
  }

  await params.targetMember.timeout(clampedMs, `${safeReason} (by ${params.actor.tag})`);
  const caseId = nextModCaseNumber(params.guild.id);
  await persistExtraFeatures();

  const durLabel = formatModDuration(clampedMs);
  await params.targetMember.user
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle(`⏳ Timed Out in ${params.guild.name}`)
          .setDescription(`You have been timed out for **${durLabel}**.\n**Reason:** ${safeReason}`)
          .setTimestamp(),
      ],
    })
    .catch(() => undefined);

  await logModActionToGuild({
    guild: params.guild,
    caseId,
    action: 'Member Timed Out',
    color: EMBED_COLORS.AMBER,
    moderatorId: params.actor.id,
    targetDisplay: `<@${params.targetMember.id}> (\`${params.targetMember.user.tag}\`)`,
    reason: safeReason,
    extraField: { name: 'Duration', value: `\`${durLabel}\`` },
  });

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.AMBER)
    .setTitle(`⏳ Timed Out ${params.targetMember.user.tag}`)
    .setDescription(
      `<@${params.targetMember.id}> timed out for **${durLabel}** (**Case #${String(caseId).padStart(4, '0')}**).\n**Reason:** ${safeReason}`,
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

async function performKick(params: {
  guild: Guild;
  actor: User;
  actorMember: GuildMember | null;
  targetMember: GuildMember;
  reason: string;
}): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  const actorPos = params.actorMember?.roles.highest.position ?? 0;
  assertModHierarchy({
    guild: params.guild,
    actorId: params.actor.id,
    actorHighestPos: actorPos,
    targetMember: params.targetMember,
    targetUserId: params.targetMember.id,
  });

  const safeReason = redactSensitiveText(params.reason.trim() || 'Moderator action').slice(0, 400);
  if (!params.targetMember.kickable) {
    throw new Error('I do not have permission/hierarchy to kick this member.');
  }

  await params.targetMember.user
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle(`👢 Kicked from ${params.guild.name}`)
          .setDescription(`**Reason:** ${safeReason}`)
          .setTimestamp(),
      ],
    })
    .catch(() => undefined);

  await params.targetMember.kick(`${safeReason} (by ${params.actor.tag})`);
  const caseId = nextModCaseNumber(params.guild.id);
  await persistExtraFeatures();

  await logModActionToGuild({
    guild: params.guild,
    caseId,
    action: 'Member Kicked',
    color: EMBED_COLORS.CRIMSON,
    moderatorId: params.actor.id,
    targetDisplay: `<@${params.targetMember.id}> (\`${params.targetMember.user.tag}\`)`,
    reason: safeReason,
  });

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.CRIMSON)
    .setTitle(`👢 Kicked ${params.targetMember.user.tag}`)
    .setDescription(
      `<@${params.targetMember.id}> was kicked (**Case #${String(caseId).padStart(4, '0')}**).\n**Reason:** ${safeReason}`,
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

async function performBan(params: {
  guild: Guild;
  actor: User;
  actorMember: GuildMember | null;
  targetUser: User;
  targetMember: GuildMember | null;
  reason: string;
}): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  const actorPos = params.actorMember?.roles.highest.position ?? 0;
  assertModHierarchy({
    guild: params.guild,
    actorId: params.actor.id,
    actorHighestPos: actorPos,
    targetMember: params.targetMember,
    targetUserId: params.targetUser.id,
  });

  const safeReason = redactSensitiveText(params.reason.trim() || 'Moderator action').slice(0, 400);
  if (params.targetMember && !params.targetMember.bannable) {
    throw new Error('I do not have permission/hierarchy to ban this member.');
  }

  await params.targetUser
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle(`🔨 Banned from ${params.guild.name}`)
          .setDescription(`**Reason:** ${safeReason}`)
          .setTimestamp(),
      ],
    })
    .catch(() => undefined);

  await params.guild.members.ban(params.targetUser.id, {
    reason: `${safeReason} (by ${params.actor.tag})`,
  });
  const caseId = nextModCaseNumber(params.guild.id);
  await persistExtraFeatures();

  await logModActionToGuild({
    guild: params.guild,
    caseId,
    action: 'Member Banned',
    color: EMBED_COLORS.CRIMSON,
    moderatorId: params.actor.id,
    targetDisplay: `<@${params.targetUser.id}> (\`${params.targetUser.tag}\`)`,
    reason: safeReason,
  });

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.CRIMSON)
    .setTitle(`🔨 Banned ${params.targetUser.tag}`)
    .setDescription(
      `<@${params.targetUser.id}> was banned (**Case #${String(caseId).padStart(4, '0')}**).\n**Reason:** ${safeReason}`,
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

async function performUnban(params: {
  guild: Guild;
  actor: User;
  targetUserId: string;
  reason: string;
}): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  if (!isValidSnowflake(params.targetUserId)) {
    throw new Error('Please provide a valid Discord user ID to unban.');
  }
  const safeReason = redactSensitiveText(params.reason.trim() || 'Unbanned by staff').slice(0, 400);
  await params.guild.bans.remove(
    params.targetUserId,
    `${safeReason} (by ${params.actor.tag})`,
  );
  const caseId = nextModCaseNumber(params.guild.id);
  await persistExtraFeatures();

  await logModActionToGuild({
    guild: params.guild,
    caseId,
    action: 'Member Unbanned',
    color: EMBED_COLORS.EMERALD,
    moderatorId: params.actor.id,
    targetDisplay: `<@${params.targetUserId}> (\`${params.targetUserId}\`)`,
    reason: safeReason,
  });

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.EMERALD)
    .setTitle('🔓 User Unbanned')
    .setDescription(
      `<@${params.targetUserId}> has been unbanned (**Case #${String(caseId).padStart(4, '0')}**).`,
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

async function performPurge(params: {
  guild: Guild;
  channel: TextChannel;
  actor: User;
  count: number;
  excludeMessageId?: string;
}): Promise<number> {
  await loadExtraFeatures();
  const me = params.guild.members.me ?? (await params.guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageMessages)) {
    throw new Error('I need the `Manage Messages` permission to purge messages.');
  }
  const clamped = Math.min(100, Math.max(1, Math.floor(params.count)));
  const fetched = await params.channel.messages.fetch({
    limit: Math.min(100, clamped + (params.excludeMessageId ? 1 : 0)),
  });
  const toDelete = fetched.filter((m) => m.id !== params.excludeMessageId && !m.pinned);
  const sliced = Array.from(toDelete.values()).slice(0, clamped);
  if (sliced.length === 0) {
    return 0;
  }
  const deleted = await params.channel.bulkDelete(sliced, true);
  const caseId = nextModCaseNumber(params.guild.id);
  await persistExtraFeatures();

  await logModActionToGuild({
    guild: params.guild,
    caseId,
    action: 'Messages Purged',
    color: EMBED_COLORS.PURPLE,
    moderatorId: params.actor.id,
    targetDisplay: `<#${params.channel.id}>`,
    reason: `Purged ${deleted.size} message(s).`,
  });

  return deleted.size;
}

async function performChannelLock(params: {
  guild: Guild;
  channel: TextChannel;
  actor: User;
  locked: boolean;
  reason?: string;
}): Promise<EmbedBuilder> {
  await loadExtraFeatures();
  const me = params.guild.members.me ?? (await params.guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new Error('I need the `Manage Channels` permission to lock/unlock channels.');
  }

  await params.channel.permissionOverwrites.edit(
    params.guild.roles.everyone.id,
    { SendMessages: params.locked ? false : null },
    { reason: `Channel ${params.locked ? 'locked' : 'unlocked'} by ${params.actor.tag}` },
  );

  const safeReason = redactSensitiveText(
    params.reason?.trim() || (params.locked ? 'Staff lockdown' : 'Lockdown lifted'),
  ).slice(0, 300);
  const caseId = nextModCaseNumber(params.guild.id);
  await persistExtraFeatures();

  await logModActionToGuild({
    guild: params.guild,
    caseId,
    action: params.locked ? 'Channel Locked' : 'Channel Unlocked',
    color: params.locked ? EMBED_COLORS.CRIMSON : EMBED_COLORS.EMERALD,
    moderatorId: params.actor.id,
    targetDisplay: `<#${params.channel.id}>`,
    reason: safeReason,
  });

  return new EmbedBuilder()
    .setColor(params.locked ? EMBED_COLORS.CRIMSON : EMBED_COLORS.EMERALD)
    .setTitle(params.locked ? '🔒 Channel Locked' : '🔓 Channel Unlocked')
    .setDescription(
      params.locked
        ? `This channel has been locked by <@${params.actor.id}>.\n**Reason:** ${safeReason}`
        : `This channel has been unlocked by <@${params.actor.id}>. Normal chat is restored.`,
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

// =============================================================================
// 2. LIVE STATUS BOARD + FORMATTED ANNOUNCEMENTS & CHANGELOGS
// =============================================================================

function formatBotUptime(uptimeMs: number): string {
  const totalSec = Math.max(0, Math.floor(uptimeMs / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  parts.push(`${mins}m`);
  return parts.join(' ');
}

export async function refreshLiveStatusBoardForGuild(
  guild: Guild,
  fallbackChannel?: TextChannel | null,
): Promise<{ ok: boolean; channelId?: string; message: string }> {
  await loadOfficialSystems();
  await loadExtraFeatures();

  const sysCfg = getOfficialSystemsConfig(guild.id);
  const targetChannel =
    (await resolveTextChannel(guild, sysCfg?.channels.statusChannelId)) ??
    fallbackChannel ??
    null;

  if (!targetChannel) {
    return {
      ok: false,
      message: 'No `#status-and-uptime` channel configured yet. Run `.setup` first.',
    };
  }

  const startedAt = Date.now();
  let apiHealthy = false;
  let apiLatencyMs: number | null = null;
  let hubName = 'ZeroAuth Platform';
  let totalKeys = 0;
  let activeKeys = 0;
  let linkedKeys = 0;
  let boundDevices = 0;
  let activeScriptsCount = 0;
  let portalUrl: string | null = null;
  let failoverLabel = '🟢 Primary Active';

  try {
    const context = {
      actorDiscordId: guild.ownerId,
      guildId: guild.id,
      guildOwnerId: guild.ownerId,
    };
    const [status, failover] = await Promise.all([
      zeroAuthClient.getStatus(true, context),
      zeroAuthClient.getGuildFailoverStatus(false, context).catch(() => null),
    ]);
    apiLatencyMs = Date.now() - startedAt;
    apiHealthy = status.ok !== false;
    hubName = status.project?.name?.trim() || hubName;
    const m = status.metrics ?? status.stats;
    totalKeys = m?.totalKeys ?? 0;
    activeKeys = m?.activeKeys ?? 0;
    linkedKeys = m?.linkedKeys ?? 0;
    boundDevices = m?.boundDevices ?? m?.totalDevices ?? 0;
    const scripts = status.activeScripts ?? status.scripts ?? [];
    activeScriptsCount = scripts.filter(
      (s) => s.active !== false && s.isActive !== false,
    ).length;
    portalUrl = resolveGetKeyUrl(status);

    const gs = failover ? (failover.guildStatus ?? failover) : null;
    if (gs && (gs.isFailover || gs.activeSlot === 'backup')) {
      failoverLabel = `⚠️ Backup Vault (${gs.activeGuildName || 'Failover'})`;
    } else if (gs?.activeGuildName) {
      failoverLabel = `🟢 Primary (${gs.activeGuildName})`;
    }
  } catch {
    apiHealthy = false;
  }

  const ping = Math.max(0, guild.client.ws.ping);
  const uptimeStr = formatBotUptime(Math.round(process.uptime() * 1000));
  const nowUnix = Math.floor(Date.now() / 1000);

  const embed = new EmbedBuilder()
    .setColor(apiHealthy ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
    .setAuthor({ name: 'ZEROAUTH TELEMETRY • LIVE STATUS BOARD' })
    .setTitle(
      apiHealthy
        ? `🟢 ${hubName} — All Systems Operational`
        : `🟡 ${hubName} — API Telemetry Degraded`,
    )
    .setDescription(
      `Live automated status feed for **ZeroAuth Gateway**, **Script Loaders**, **Key System**, and **Discord Bot**.\nLast refreshed <t:${nowUnix}:R>.`,
    )
    .addFields(
      {
        name: '🌐 API Gateway',
        value: apiHealthy
          ? `\`🟢 Online (${apiLatencyMs ?? 0}ms)\``
          : '`🟡 Reconnecting`',
        inline: true,
      },
      {
        name: '🤖 Bot Latency',
        value: `\`${ping}ms · Up ${uptimeStr}\``,
        inline: true,
      },
      {
        name: '🛡️ Server Routing',
        value: `\`${failoverLabel}\``,
        inline: true,
      },
      {
        name: '🔑 Active / Total Keys',
        value: `\`${activeKeys} / ${totalKeys}\``,
        inline: true,
      },
      {
        name: '🔗 Linked / Devices',
        value: `\`${linkedKeys} linked · ${boundDevices} HWID\``,
        inline: true,
      },
      {
        name: '📜 Hosted Scripts',
        value: `\`${activeScriptsCount} active\``,
        inline: true,
      },
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'Auto-updates every 3 minutes • ZeroAuth Official' })
    .setTimestamp();

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (portalUrl) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setLabel('Open Key Portal')
          .setStyle(ButtonStyle.Link)
          .setURL(portalUrl),
      ),
    );
  }

  const extraCfg = getGuildExtraConfig(guild.id);
  const files = [createAnimatedBannerAttachment()];

  if (isValidSnowflake(extraCfg.liveStatusMessageId)) {
    const existingMsg = await targetChannel.messages
      .fetch(extraCfg.liveStatusMessageId)
      .catch(() => null);
    if (existingMsg && existingMsg.author.id === guild.client.user?.id) {
      await existingMsg
        .edit({ embeds: [embed], components, attachments: [], files })
        .catch(() => undefined);
      return {
        ok: true,
        channelId: targetChannel.id,
        message: `Live status board refreshed in <#${targetChannel.id}>.`,
      };
    }
  }

  const posted = await targetChannel.send({
    embeds: [embed],
    components,
    files,
  });
  extraCfg.liveStatusMessageId = posted.id;
  await persistExtraFeatures();

  return {
    ok: true,
    channelId: targetChannel.id,
    message: `Live status board posted in <#${targetChannel.id}>.`,
  };
}

export async function refreshScriptsCatalogForGuild(
  guild: Guild,
  fallbackChannel?: TextChannel | null,
): Promise<{ ok: boolean; channelId?: string; message: string }> {
  await loadOfficialSystems();
  await loadExtraFeatures();

  const sysCfg = getOfficialSystemsConfig(guild.id);
  const targetChannel =
    (await resolveTextChannel(guild, sysCfg?.channels.scriptsChannelId)) ??
    fallbackChannel ??
    null;

  if (!targetChannel) {
    return {
      ok: false,
      message: 'No `#script-catalog` channel configured yet. Run `.setup` first.',
    };
  }

  const status = await zeroAuthClient.getStatus(true, {
    actorDiscordId: guild.ownerId,
    guildId: guild.id,
    guildOwnerId: guild.ownerId,
  });

  const embed = buildScriptsCatalogEmbed(status);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(EXTRA_BUTTON_IDS.SYNC_MY_ROLES)
      .setLabel('Sync My Roles')
      .setEmoji('🎭')
      .setStyle(ButtonStyle.Primary),
  );

  const extraCfg = getGuildExtraConfig(guild.id);
  const files = [createAnimatedOrbAttachment()];

  if (isValidSnowflake(extraCfg.scriptsCatalogMessageId)) {
    const existingMsg = await targetChannel.messages
      .fetch(extraCfg.scriptsCatalogMessageId)
      .catch(() => null);
    if (existingMsg && existingMsg.author.id === guild.client.user?.id) {
      await existingMsg
        .edit({ embeds: [embed], components: [row], attachments: [], files })
        .catch(() => undefined);
      return {
        ok: true,
        channelId: targetChannel.id,
        message: `Script catalog refreshed in <#${targetChannel.id}>.`,
      };
    }
  }

  const posted = await targetChannel.send({
    embeds: [embed],
    components: [row],
    files,
  });
  extraCfg.scriptsCatalogMessageId = posted.id;
  await persistExtraFeatures();

  return {
    ok: true,
    channelId: targetChannel.id,
    message: `Script catalog posted in <#${targetChannel.id}>.`,
  };
}

async function resolveGiveawayTargetChannel(
  guild: Guild,
  fallbackChannel: TextChannel,
  explicitChannelId?: string | null,
): Promise<TextChannel> {
  if (isValidSnowflake(explicitChannelId)) {
    const explicit = await resolveTextChannel(guild, explicitChannelId);
    if (explicit) {
      return explicit;
    }
  }
  await loadOfficialSystems();
  const sysCfg = getOfficialSystemsConfig(guild.id);
  const dedicated = await resolveTextChannel(guild, sysCfg?.channels.giveawaysChannelId);
  return dedicated ?? fallbackChannel;
}

async function publishAnnouncement(params: {
  guild: Guild;
  actor: User;
  title: string;
  body: string;
  pingAlerts: boolean;
  fallbackChannel: TextChannel;
}): Promise<{ channelId: string }> {
  await loadOfficialSystems();
  const sysCfg = getOfficialSystemsConfig(params.guild.id);
  const target =
    (await resolveTextChannel(guildOrSelf(params.guild), sysCfg?.channels.announcementsChannelId)) ??
    params.fallbackChannel;

  const pingText =
    params.pingAlerts && isValidSnowflake(sysCfg?.roles.statusAlertsRoleId)
      ? `<@&${sysCfg?.roles.statusAlertsRoleId}>`
      : undefined;

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({
      name: `ZEROAUTH ANNOUNCEMENT • ${params.actor.username.toUpperCase()}`,
      iconURL: params.actor.displayAvatarURL(),
    })
    .setTitle(`📢 ${redactSensitiveText(params.title).slice(0, 150)}`)
    .setDescription(redactSensitiveText(params.body).slice(0, 3500))
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Official Notice' })
    .setTimestamp();

  await target.send({
    ...(pingText ? { content: pingText } : {}),
    embeds: [embed],
    files: [createAnimatedBannerAttachment()],
  });

  return { channelId: target.id };
}

function guildOrSelf(guild: Guild): Guild {
  return guild;
}

async function publishChangelog(params: {
  guild: Guild;
  actor: User;
  version: string;
  rawNotes: string;
  pingChangelog: boolean;
  fallbackChannel: TextChannel;
}): Promise<{ channelId: string }> {
  await loadOfficialSystems();
  const sysCfg = getOfficialSystemsConfig(params.guild.id);
  const target =
    (await resolveTextChannel(params.guild, sysCfg?.channels.changelogsChannelId)) ??
    params.fallbackChannel;

  const lines = redactSensitiveText(params.rawNotes)
    .split(/\s*\|\s*|\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line.startsWith('•') || line.startsWith('-') ? line : `• ${line}`));

  const pingText =
    params.pingChangelog && isValidSnowflake(sysCfg?.roles.changelogPingsRoleId)
      ? `<@&${sysCfg?.roles.changelogPingsRoleId}>`
      : undefined;

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.ROYAL_PURPLE)
    .setAuthor({ name: 'ZEROAUTH CHANGELOG • RELEASE NOTES' })
    .setTitle(`🚀 Release ${redactSensitiveText(params.version).slice(0, 48)}`)
    .setDescription(lines.join('\n').slice(0, 3500) || '• Stability and security improvements.')
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: `Published by ${params.actor.tag}` })
    .setTimestamp();

  await target.send({
    ...(pingText ? { content: pingText } : {}),
    embeds: [embed],
    files: [createAnimatedOrbAttachment()],
  });

  return { channelId: target.id };
}

// =============================================================================
// 3. LICENSE KEY DROPS & TIMED GIVEAWAYS
// =============================================================================

async function createKeyDrop(params: {
  guild: Guild;
  channel: TextChannel;
  actor: User;
  durationDays: number;
  keyType: ZeroAuthKeyType;
  prizeLabel?: string;
}): Promise<KeyDropRecord> {
  await loadExtraFeatures();
  const context = {
    actorDiscordId: params.actor.id,
    guildId: params.guild.id,
    guildOwnerId: params.guild.ownerId,
  };

  const mintRes = await zeroAuthClient.mintKey({
    count: 1,
    type: params.keyType,
    durationDays: params.durationDays,
    maxDevices: 1,
    prefix: 'ZA',
    context,
  });

  const keys = extractMintedKeys(mintRes);
  const mintedKey = keys[0];
  if (!mintedKey) {
    throw new Error('ZeroAuth API did not return a minted key for this drop.');
  }

  const dropId = `drop_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const label =
    params.prizeLabel?.trim() ||
    (params.keyType === 'permanent'
      ? 'Lifetime ZeroAuth License Key'
      : `${params.durationDays}-Day ZeroAuth ${params.keyType.toUpperCase()} Key`);

  const record: KeyDropRecord = {
    id: dropId,
    guildId: params.guild.id,
    channelId: params.channel.id,
    messageId: null,
    createdById: params.actor.id,
    prizeLabel: label,
    mintedKey,
    keyType: params.keyType,
    durationDays: params.durationDays,
    claimedById: null,
    claimedAt: null,
    createdAt: new Date().toISOString(),
  };

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH FLASH DROP • FIRST CLICK WINS' })
    .setTitle(`🎁 ${label}`)
    .setDescription(
      'Click **Claim License Key** below before anyone else! The winner receives the key privately and can redeem it with `/redeem`.',
    )
    .addFields(
      { name: 'Dropped By', value: `<@${params.actor.id}>`, inline: true },
      { name: 'Status', value: '`🟢 Available`', inline: true },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Key Drop' })
    .setTimestamp();

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${EXTRA_BUTTON_IDS.DROP_CLAIM_PREFIX}${dropId}`)
      .setLabel('Claim License Key')
      .setEmoji('⚡')
      .setStyle(ButtonStyle.Success),
  );

  const msg = await params.channel.send({
    embeds: [embed],
    components: [row],
    files: [createAnimatedOrbAttachment()],
  });
  record.messageId = msg.id;
  dropsCache.set(dropId, record);
  await persistExtraFeatures();
  return record;
}

async function createTimedGiveaway(params: {
  guild: Guild;
  channel: TextChannel;
  actor: User;
  durationMs: number;
  winnerCount: number;
  durationDays: number;
  keyType: ZeroAuthKeyType;
  prizeLabel?: string;
}): Promise<GiveawayRecord> {
  await loadExtraFeatures();
  const clampedDuration = Math.max(30_000, Math.min(30 * 86_400_000, params.durationMs));
  const clampedWinners = Math.max(1, Math.min(10, Math.floor(params.winnerCount)));
  const endsAtDate = new Date(Date.now() + clampedDuration);
  const endsUnix = Math.floor(endsAtDate.getTime() / 1000);
  const gwId = `gw_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const label =
    params.prizeLabel?.trim() ||
    (params.keyType === 'permanent'
      ? 'Lifetime ZeroAuth License Key'
      : `${params.durationDays}-Day ZeroAuth License Key`);

  const record: GiveawayRecord = {
    id: gwId,
    guildId: params.guild.id,
    channelId: params.channel.id,
    messageId: null,
    hostId: params.actor.id,
    prizeLabel: label,
    winnerCount: clampedWinners,
    durationDays: params.durationDays,
    keyType: params.keyType,
    participants: [],
    winners: [],
    endsAt: endsAtDate.toISOString(),
    ended: false,
    createdAt: new Date().toISOString(),
  };

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.ROYAL_PURPLE)
    .setAuthor({ name: 'ZEROAUTH GIVEAWAY • ENTER NOW' })
    .setTitle(`🎉 ${label}`)
    .setDescription(
      `Click **Enter Giveaway** below for a chance to win!\nWinners are automatically minted fresh ZeroAuth keys via DM.`,
    )
    .addFields(
      { name: '🏆 Winners', value: `\`${clampedWinners}\``, inline: true },
      { name: '👥 Entries', value: '`0`', inline: true },
      { name: '⏳ Ends', value: `<t:${endsUnix}:R> (<t:${endsUnix}:f>)`, inline: false },
      { name: '👑 Hosted By', value: `<@${params.actor.id}>`, inline: true },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: `Giveaway ID: ${gwId}` })
    .setTimestamp(endsAtDate);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${EXTRA_BUTTON_IDS.GIVEAWAY_ENTER_PREFIX}${gwId}`)
      .setLabel('Enter Giveaway (0)')
      .setEmoji('🎟️')
      .setStyle(ButtonStyle.Primary),
  );

  const msg = await params.channel.send({
    embeds: [embed],
    components: [row],
    files: [createAnimatedOrbAttachment()],
  });
  record.messageId = msg.id;
  giveawaysCache.set(gwId, record);
  await persistExtraFeatures();
  return record;
}

function pickRandomUnique(items: string[], count: number): string[] {
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count);
}

async function finalizeGiveaway(
  client: Client,
  gw: GiveawayRecord,
): Promise<{ winners: string[]; deliverySummary: string }> {
  if (gw.ended) {
    return { winners: gw.winners, deliverySummary: 'Already ended.' };
  }
  gw.ended = true;

  const guild = await client.guilds.fetch(gw.guildId).catch(() => null);
  const channel = guild ? await resolveTextChannel(guild, gw.channelId) : null;
  const winners = pickRandomUnique(gw.participants, gw.winnerCount);
  gw.winners = winners;

  let mintedKeys: string[] = [];
  if (winners.length > 0 && guild) {
    const mintRes = await zeroAuthClient
      .mintKey({
        count: winners.length,
        type: gw.keyType,
        durationDays: gw.durationDays,
        maxDevices: 1,
        prefix: 'ZA',
        context: {
          actorDiscordId: gw.hostId,
          guildId: guild.id,
          guildOwnerId: guild.ownerId,
        },
      })
      .catch(() => null);
    mintedKeys = mintRes ? extractMintedKeys(mintRes) : [];
  }

  let deliveredCount = 0;
  for (let i = 0; i < winners.length; i++) {
    const winnerId = winners[i];
    const key = mintedKeys[i];
    const user = await client.users.fetch(winnerId).catch(() => null);
    if (!user) continue;

    const dmEmbed = new EmbedBuilder()
      .setColor(EMBED_COLORS.EMERALD)
      .setTitle(`🎉 You Won: ${gw.prizeLabel}!`)
      .setDescription(
        key
          ? `Congratulations! Here is your ZeroAuth license key:\n\`\`\`\n${key}\n\`\`\`\nRun \`/redeem <key>\` inside **${guild?.name || 'the server'}** to unlock access.`
          : `Congratulations on winning **${gw.prizeLabel}** in **${guild?.name || 'ZeroAuth'}**! Contact <@${gw.hostId}> if your reward requires manual fulfillment.`,
      )
      .setTimestamp();

    const sent = await user
      .send({ embeds: [dmEmbed] })
      .then(() => true)
      .catch(() => false);
    if (sent) deliveredCount += 1;
  }

  await persistExtraFeatures();

  if (channel && gw.messageId) {
    const msg = await channel.messages.fetch(gw.messageId).catch(() => null);
    const winnerMentions =
      winners.length > 0
        ? winners.map((id) => `<@${id}>`).join(', ')
        : '`No entries`';

    const closedEmbed = new EmbedBuilder()
      .setColor(winners.length > 0 ? EMBED_COLORS.EMERALD : EMBED_COLORS.SLATE)
      .setAuthor({ name: 'ZEROAUTH GIVEAWAY • ENDED' })
      .setTitle(`🏁 ${gw.prizeLabel}`)
      .addFields(
        { name: '🏆 Winner(s)', value: winnerMentions, inline: false },
        { name: '👥 Total Entries', value: `\`${gw.participants.length}\``, inline: true },
        {
          name: '🔑 Key Delivery',
          value:
            winners.length === 0
              ? '`N/A`'
              : mintedKeys.length > 0
                ? `\`${deliveredCount}/${winners.length} DM'd\``
                : '`Manual / Host`',
          inline: true,
        },
      )
      .setFooter({ text: `Giveaway ID: ${gw.id}` })
      .setTimestamp();

    const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${EXTRA_BUTTON_IDS.GIVEAWAY_ENTER_PREFIX}${gw.id}`)
        .setLabel(`Giveaway Ended (${gw.participants.length})`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true),
    );

    if (msg) {
      await msg
        .edit({ embeds: [closedEmbed], components: [disabledRow] })
        .catch(() => undefined);
    }

    await channel
      .send({
        content:
          winners.length > 0
            ? `🎉 Congratulations ${winnerMentions}! You won **${gw.prizeLabel}**!`
            : `⌛ Giveaway **${gw.prizeLabel}** ended with no participants.`,
      })
      .catch(() => undefined);
  }

  return {
    winners,
    deliverySummary: `${winners.length} winner(s), ${deliveredCount} DM delivered.`,
  };
}

// =============================================================================
// 4. ALT / NEW-ACCOUNT QUARANTINE & MANUAL QUARANTINE
// =============================================================================

async function applyQuarantineToMember(params: {
  guild: Guild;
  member: GuildMember;
  actorId: string;
  reason: string;
  automatic: boolean;
}): Promise<{ applied: boolean; note: string }> {
  await loadOfficialSystems();
  const sysCfg = getOfficialSystemsConfig(params.guild.id);
  const mutedRoleId = sysCfg?.roles.mutedRoleId;
  if (!isValidSnowflake(mutedRoleId)) {
    return {
      applied: false,
      note: 'No `Muted / Quarantined` role configured yet (run `.setup` first).',
    };
  }

  if (params.member.id === params.guild.ownerId || params.member.user.bot) {
    return { applied: false, note: 'Skipped owner/bot.' };
  }

  const added = await params.member.roles
    .add(mutedRoleId, params.reason)
    .then(() => true)
    .catch(() => false);
  if (!added) {
    return {
      applied: false,
      note: 'Failed to assign quarantine role (check bot role hierarchy).',
    };
  }

  const appealRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${EXTRA_BUTTON_IDS.QUARANTINE_APPEAL_PREFIX}${params.guild.id}`)
      .setLabel('Open Quarantine Appeal Ticket')
      .setEmoji('🛡️')
      .setStyle(ButtonStyle.Primary),
  );

  await params.member.user
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle(`🛡️ Account Held in Quarantine — ${params.guild.name}`)
          .setDescription(
            `${params.reason}\n\nClick the button below to open a private manual-verification / appeal ticket with ZeroAuth Staff.`,
          )
          .setTimestamp(),
      ],
      components: [appealRow],
    })
    .catch(() => undefined);

  const alertChannelId =
    sysCfg?.channels.securityAlertsChannelId || sysCfg?.channels.modLogsChannelId;
  const alertCh = await resolveTextChannel(params.guild, alertChannelId);
  if (alertCh) {
    const staffRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${EXTRA_BUTTON_IDS.UNQUARANTINE_PREFIX}${params.member.id}`)
        .setLabel('Approve & Unquarantine')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
    );
    const createdUnix = Math.floor(params.member.user.createdTimestamp / 1000);
    await alertCh
      .send({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.AMBER)
            .setAuthor({
              name: params.automatic
                ? 'ZEROAUTH ALT SHIELD • NEW ACCOUNT QUARANTINED'
                : 'ZEROAUTH SECURITY • MEMBER QUARANTINED',
            })
            .addFields(
              {
                name: 'Member',
                value: `<@${params.member.id}> (\`${params.member.user.tag}\`)`,
                inline: true,
              },
              {
                name: 'Account Created',
                value: `<t:${createdUnix}:R>`,
                inline: true,
              },
              {
                name: 'Action By',
                value: params.automatic ? '`Autonomous Alt Shield`' : `<@${params.actorId}>`,
                inline: true,
              },
              {
                name: 'Reason',
                value: redactSensitiveText(params.reason).slice(0, 400),
                inline: false,
              },
            )
            .setTimestamp(),
        ],
        components: [staffRow],
      })
      .catch(() => undefined);
  }

  return { applied: true, note: `Assigned <@&${mutedRoleId}>.` };
}

export async function handleExtraMemberJoinAltCheck(
  member: GuildMember,
): Promise<void> {
  if (member.user.bot || !isStrictOfficialGuild(member.guild.id)) {
    return;
  }
  await loadOfficialSystems();
  await loadExtraFeatures();

  const extraCfg = getGuildExtraConfig(member.guild.id);
  if (extraCfg.altShieldDays <= 0) {
    return;
  }

  const accountAgeDays =
    (Date.now() - member.user.createdTimestamp) / 86_400_000;
  if (accountAgeDays >= extraCfg.altShieldDays) {
    return;
  }

  await applyQuarantineToMember({
    guild: member.guild,
    member,
    actorId: member.client.user?.id || member.guild.ownerId,
    reason: `Automatic Alt-Shield Quarantine: Discord account is ${accountAgeDays.toFixed(1)} day(s) old (minimum threshold: ${extraCfg.altShieldDays} days).`,
    automatic: true,
  });
}

// =============================================================================
// 5. TIER & SCRIPT CATALOG SYNC
// =============================================================================

export async function syncMemberZeroAuthRoles(params: {
  client: Client;
  guildId: string | null | undefined;
  userId: string;
}): Promise<{
  synced: boolean;
  addedRoles: string[];
  removedRoles: string[];
  note: string;
}> {
  if (!isValidSnowflake(params.guildId)) {
    return { synced: false, addedRoles: [], removedRoles: [], note: 'No guild context.' };
  }

  await loadOfficialSystems();
  const guild = await params.client.guilds.fetch(params.guildId).catch(() => null);
  if (!guild) {
    return { synced: false, addedRoles: [], removedRoles: [], note: 'Guild not accessible.' };
  }

  const member = await guild.members.fetch(params.userId).catch(() => null);
  if (!member) {
    return { synced: false, addedRoles: [], removedRoles: [], note: 'Member not found in server.' };
  }

  const sysCfg = getOfficialSystemsConfig(guild.id);
  const roleCfg = getGuildRoleConfig(guild.id);

  const verifiedRoleId = sysCfg?.roles.verifiedDevRoleId ?? roleCfg.verifiedRoleId;
  const buyerRoleId = sysCfg?.roles.scriptBuyerRoleId ?? roleCfg.buyerRoleId;

  let lookupRes;
  try {
    lookupRes = await zeroAuthClient.lookupKey({
      discordUserId: params.userId,
      context: {
        actorDiscordId: params.userId,
        guildId: guild.id,
        guildOwnerId: guild.ownerId,
      },
    });
  } catch {
    return {
      synced: false,
      addedRoles: [],
      removedRoles: [],
      note: 'Could not reach ZeroAuth API to verify license status.',
    };
  }

  const keyObj = lookupRes.linkedKey ?? lookupRes.key;
  const statusStr = String(keyObj?.status || '').toLowerCase();
  const isExpired =
    Boolean(keyObj?.expired) ||
    statusStr === 'expired' ||
    (keyObj?.expiresAt ? Date.parse(keyObj.expiresAt) <= Date.now() : false);
  const isRevoked = Boolean(keyObj?.revoked) || statusStr === 'revoked';
  const hasActiveKey = Boolean(keyObj && !isExpired && !isRevoked);

  const keyType = String(keyObj?.type || '').toLowerCase();

  const addedRoles: string[] = [];
  const removedRoles: string[] = [];

  const ensureRole = async (roleId: string | null | undefined, shouldHave: boolean) => {
    if (!isValidSnowflake(roleId)) return;
    const has = member.roles.cache.has(roleId);
    if (shouldHave && !has) {
      const ok = await member.roles
        .add(roleId, 'ZeroAuth Free Forever role sync')
        .then(() => true)
        .catch(() => false);
      if (ok) addedRoles.push(roleId);
    } else if (!shouldHave && has) {
      const ok = await member.roles
        .remove(roleId, 'ZeroAuth license expired or revoked')
        .then(() => true)
        .catch(() => false);
      if (ok) removedRoles.push(roleId);
    }
  };

  if (hasActiveKey) {
    await ensureRole(verifiedRoleId, true);
    await ensureRole(buyerRoleId, true);
  } else if (keyObj && (isExpired || isRevoked)) {
    await ensureRole(buyerRoleId, false);
  }

  return {
    synced: true,
    addedRoles,
    removedRoles,
    note: hasActiveKey
      ? `Active ${keyType || 'standard'} license synced (100% Free Forever).`
      : keyObj
        ? 'Linked license is expired or revoked; script access role cleared.'
        : 'No linked license key found for this user.',
  };
}

// =============================================================================
// 6. EXTRA PREFIX COMMANDS (OFFICIAL SERVER)
// =============================================================================

export const SECURITY_PREFIX_COMMANDS: ReadonlySet<string> = new Set([
  'warn',
  'warnings',
  'clearwarns',
  'timeout',
  'mute',
  'kick',
  'ban',
  'unban',
  'purge',
  'clear',
  'lock',
  'unlock',
  'quarantine',
  'unquarantine',
  'altshield',
  'antinuke',
  'an',
  'backup',
  'restore',
]);

export const SUPPORT_EXTRA_PREFIX_COMMANDS: ReadonlySet<string> = new Set([
  'claim',
]);

export const COMMUNITY_PREFIX_COMMANDS: ReadonlySet<string> = new Set([
  'announce',
  'changelog',
  'statuspost',
  'scriptspanel',
  'drop',
  'giveaway',
  'gend',
  'scripts',
  'syncroles',
]);

const EXTRA_PREFIX_COMMANDS = new Set([
  ...SECURITY_PREFIX_COMMANDS,
  ...SUPPORT_EXTRA_PREFIX_COMMANDS,
  ...COMMUNITY_PREFIX_COMMANDS,
]);

async function sendAnimatedPrefixAction(params: {
  channel: TextChannel;
  loadingTitle: string;
  loadingSubtitle: string;
  run: () => Promise<EmbedBuilder>;
}): Promise<void> {
  const working = await params.channel
    .send({
      embeds: [
        buildAnimatedCommandStageEmbed({
          title: params.loadingTitle,
          subtitle: params.loadingSubtitle,
          step: 1,
        }),
      ],
      files: [createAnimatedOrbAttachment()],
    })
    .catch(() => null);

  try {
    const finalEmbed = await params.run();
    if (working && working.editable) {
      await working.edit({ embeds: [finalEmbed] }).catch(() => undefined);
    } else {
      await params.channel
        .send({ embeds: [finalEmbed], files: [createAnimatedOrbAttachment()] })
        .catch(() => undefined);
    }
  } catch (error) {
    const errMsg = redactSensitiveText(
      error instanceof Error ? error.message : 'Command failed.',
    );
    const errEmbed = new EmbedBuilder()
      .setColor(EMBED_COLORS.CRIMSON)
      .setTitle('⚠️ Action Failed')
      .setDescription(errMsg)
      .setTimestamp();
    if (working && working.editable) {
      await working
        .edit({ embeds: [errEmbed], attachments: [], files: [] })
        .catch(() => undefined);
    } else {
      await params.channel.send({ embeds: [errEmbed] }).catch(() => undefined);
    }
  }
}

export async function handleExtraPrefixMessage(
  message: Message,
  allowedCommands: ReadonlySet<string> = EXTRA_PREFIX_COMMANDS,
): Promise<boolean> {
  if (message.author.bot || message.webhookId || !message.inGuild() || !message.guildId) {
    return false;
  }
  if (!isStrictOfficialGuild(message.guildId)) {
    return false;
  }

  const trimmed = message.content.trim();
  if (!trimmed.startsWith('.')) {
    return false;
  }
  const match = trimmed.match(/^\.([a-zA-Z]{2,24})(?:\s+([\s\S]*))?$/);
  if (!match) {
    return false;
  }
  const command = match[1].toLowerCase();
  if (!EXTRA_PREFIX_COMMANDS.has(command) || !allowedCommands.has(command)) {
    return false;
  }

  // Always auto-delete valid `.` command triggers & suppress mod-log noise
  await deletePrefixTriggerMessage(message);

  const textCh = message.channel as TextChannel;
  const actorMention = `<@${message.author.id}>`;

  try {
    globalRateLimiter.assertUserInteraction(message.author.id);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Rate limit active.';
    await textCh.send(`${actorMention} 🚦 ${msg}`).catch(() => undefined);
    return true;
  }

  await Promise.all([loadOfficialSystems(), loadExtraFeatures()]);

  const guild = message.guild;
  const rawArgs = (match[2] ?? '').trim();
  const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
  const actorMember =
    message.member ?? (await guild.members.fetch(message.author.id).catch(() => null));
  const isStaff = await isOfficialStaffMember(guild, message.author.id, actorMember);

  // Non-staff allowed commands: .scripts, .syncroles (self)
  if (command === 'scripts') {
    await sendAnimatedPrefixAction({
      channel: textCh,
      loadingTitle: '📜 Loading Script Catalog...',
      loadingSubtitle: 'Syncing active ZeroAuth script releases and loader hashes...',
      run: async () => {
        const status = await zeroAuthClient.getStatus(true, {
          actorDiscordId: message.author.id,
          guildId: guild.id,
          guildOwnerId: guild.ownerId,
        });
        return buildScriptsCatalogEmbed(status);
      },
    });
    return true;
  }

  if (command === 'syncroles') {
    const mentionedId = args[0] ? parseTargetUserId(args[0]) : null;
    if (mentionedId && mentionedId !== message.author.id && !isStaff) {
      await textCh
        .send(`${actorMention} 🛡️ Only Staff can sync another member's roles.`)
        .catch(() => undefined);
      return true;
    }
    const targetId = mentionedId || message.author.id;
    await sendAnimatedPrefixAction({
      channel: textCh,
      loadingTitle: '🎭 Syncing ZeroAuth Access Roles...',
      loadingSubtitle: `Verifying free license status and Discord roles for <@${targetId}>...`,
      run: async () => {
        const res = await syncMemberZeroAuthRoles({
          client: message.client,
          guildId: guild.id,
          userId: targetId,
        });
        const addedTxt =
          res.addedRoles.length > 0 ? res.addedRoles.map((r) => `<@&${r}>`).join(', ') : '`None`';
        const removedTxt =
          res.removedRoles.length > 0
            ? res.removedRoles.map((r) => `<@&${r}>`).join(', ')
            : '`None`';
        return new EmbedBuilder()
          .setColor(res.synced ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
          .setTitle('🎭 ZeroAuth Role Sync')
          .setDescription(`<@${targetId}>: ${res.note}`)
          .addFields(
            { name: 'Added', value: addedTxt, inline: true },
            { name: 'Removed', value: removedTxt, inline: true },
          )
          .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
          .setTimestamp();
      },
    });
    return true;
  }

  // All remaining extra prefix commands require Official Staff / Owner
  if (!isStaff) {
    await textCh
      .send(`${actorMention} 🛡️ Only Official ZeroAuth Staff or the Server Owner can use this command.`)
      .catch(() => undefined);
    return true;
  }

  try {
    switch (command) {
      case 'claim': {
        const claimed = await claimOfficialTicket(message.channelId, message.author.id);
        if (!claimed) {
          await textCh
            .send(`${actorMention} ❌ \`.claim\` can only be used inside an active support ticket.`)
            .catch(() => undefined);
          return true;
        }
        await textCh
          .send({
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.PURPLE)
                .setTitle('🙋 Ticket Claimed')
                .setDescription(`${actorMention} has claimed this support ticket.`)
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => undefined);
        return true;
      }

      case 'warn': {
        const targetId = parseTargetUserId(args[0]);
        const reason = args.slice(1).join(' ');
        if (!targetId || !reason) {
          await textCh.send(`${actorMention} Usage: \`.warn @user <reason>\``).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '⚠️ Recording Staff Warning...',
          loadingSubtitle: `Logging warning case for <@${targetId}> and notifying user...`,
          run: async () => {
            const targetMember = await guild.members.fetch(targetId).catch(() => null);
            const targetUser = targetMember?.user ?? (await message.client.users.fetch(targetId));
            return performWarn({
              guild,
              actor: message.author,
              actorMember,
              targetUser,
              targetMember,
              reason,
            });
          },
        });
        return true;
      }

      case 'warnings': {
        const targetId = parseTargetUserId(args[0]);
        if (!targetId) {
          await textCh.send(`${actorMention} Usage: \`.warnings @user\``).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '📋 Fetching Warning History...',
          loadingSubtitle: `Querying moderation ledger for <@${targetId}>...`,
          run: async () => {
            const targetUser = await message.client.users.fetch(targetId);
            return performWarningsLookup(guild, targetUser);
          },
        });
        return true;
      }

      case 'clearwarns': {
        const targetId = parseTargetUserId(args[0]);
        if (!targetId) {
          await textCh.send(`${actorMention} Usage: \`.clearwarns @user\``).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🧹 Clearing Member Warnings...',
          loadingSubtitle: `Resetting warning ledger for <@${targetId}>...`,
          run: async () => {
            const targetUser = await message.client.users.fetch(targetId);
            return performClearWarnings(guild, message.author, targetUser);
          },
        });
        return true;
      }

      case 'timeout':
      case 'mute': {
        const targetId = parseTargetUserId(args[0]);
        const durationMs = parseDurationToMs(args[1]);
        const reason = args.slice(2).join(' ') || 'Staff timeout';
        if (!targetId || !durationMs) {
          await textCh
            .send(`${actorMention} Usage: \`.${command} @user <10m|1h|1d> [reason]\``)
            .catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '⏳ Applying Communication Timeout...',
          loadingSubtitle: `Enforcing timeout on <@${targetId}> and logging mod case...`,
          run: async () => {
            const targetMember = await guild.members.fetch(targetId);
            return performTimeout({
              guild,
              actor: message.author,
              actorMember,
              targetMember,
              durationMs,
              reason,
            });
          },
        });
        return true;
      }

      case 'kick': {
        const targetId = parseTargetUserId(args[0]);
        if (!targetId) {
          await textCh.send(`${actorMention} Usage: \`.kick @user [reason]\``).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '👢 Executing Member Kick...',
          loadingSubtitle: `Removing <@${targetId}> and recording moderation audit...`,
          run: async () => {
            const targetMember = await guild.members.fetch(targetId);
            return performKick({
              guild,
              actor: message.author,
              actorMember,
              targetMember,
              reason: args.slice(1).join(' ') || 'Staff kick',
            });
          },
        });
        return true;
      }

      case 'ban': {
        const targetId = parseTargetUserId(args[0]);
        if (!targetId) {
          await textCh.send(`${actorMention} Usage: \`.ban @user [reason]\``).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🔨 Executing Server Ban...',
          loadingSubtitle: `Banning <@${targetId}> and recording security case...`,
          run: async () => {
            const targetMember = await guild.members.fetch(targetId).catch(() => null);
            const targetUser = targetMember?.user ?? (await message.client.users.fetch(targetId));
            return performBan({
              guild,
              actor: message.author,
              actorMember,
              targetUser,
              targetMember,
              reason: args.slice(1).join(' ') || 'Staff ban',
            });
          },
        });
        return true;
      }

      case 'unban': {
        const targetId = parseTargetUserId(args[0]);
        if (!targetId) {
          await textCh.send(`${actorMention} Usage: \`.unban <userId> [reason]\``).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🔓 Lifting Server Ban...',
          loadingSubtitle: `Restoring access for <@${targetId}>...`,
          run: async () =>
            performUnban({
              guild,
              actor: message.author,
              targetUserId: targetId,
              reason: args.slice(1).join(' ') || 'Unbanned by staff',
            }),
        });
        return true;
      }

      case 'purge':
      case 'clear': {
        const count = Number.parseInt(args[0] || '', 10);
        if (!Number.isFinite(count) || count < 1 || count > 100) {
          await textCh.send(`${actorMention} Usage: \`.${command} <1-100>\``).catch(() => undefined);
          return true;
        }
        const deleted = await performPurge({
          guild,
          channel: textCh,
          actor: message.author,
          count,
          excludeMessageId: message.id,
        });
        const notice = await textCh
          .send({
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.PURPLE)
                .setTitle('🧹 Channel Purged')
                .setDescription(`Purged **${deleted}** message(s) by ${actorMention}.`)
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => null);
        if (notice) {
          setTimeout(() => void notice.delete().catch(() => undefined), 5_000);
        }
        return true;
      }

      case 'lock': {
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🔒 Locking Channel...',
          loadingSubtitle: `Updating permissions for <#${textCh.id}>...`,
          run: async () =>
            performChannelLock({
              guild,
              channel: textCh,
              actor: message.author,
              locked: true,
              reason: rawArgs,
            }),
        });
        return true;
      }

      case 'unlock': {
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🔓 Unlocking Channel...',
          loadingSubtitle: `Restoring chat permissions for <#${textCh.id}>...`,
          run: async () =>
            performChannelLock({
              guild,
              channel: textCh,
              actor: message.author,
              locked: false,
              reason: rawArgs,
            }),
        });
        return true;
      }

      case 'statuspost': {
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '📡 Refreshing Live Status Board...',
          loadingSubtitle: 'Polling ZeroAuth Gateway telemetry and updating uptime panel...',
          run: async () => {
            const res = await refreshLiveStatusBoardForGuild(guild, textCh);
            return new EmbedBuilder()
              .setColor(res.ok ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
              .setTitle(res.ok ? '✅ Status Board Updated' : '⚠️ Status Board Notice')
              .setDescription(`${res.message} (Triggered by ${actorMention})`)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'scriptspanel': {
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '📜 Refreshing #script-catalog...',
          loadingSubtitle: 'Syncing active ZeroAuth scripts & role-sync button...',
          run: async () => {
            const res = await refreshScriptsCatalogForGuild(guild, textCh);
            return new EmbedBuilder()
              .setColor(res.ok ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
              .setTitle(res.ok ? '✅ Script Catalog Updated' : '⚠️ Script Catalog Notice')
              .setDescription(`${res.message} (Triggered by ${actorMention})`)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'announce': {
        const [rawTitle, ...rest] = rawArgs.split('|');
        const title = rawTitle?.trim();
        const body = rest.join('|').trim();
        if (!title || !body) {
          await textCh
            .send(`${actorMention} Usage: \`.announce <headline> | <message body>\``)
            .catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '📢 Publishing Official Announcement...',
          loadingSubtitle: 'Formatting neon-violet announcement card and dispatching alerts...',
          run: async () => {
            const res = await publishAnnouncement({
              guild,
              actor: message.author,
              title,
              body,
              pingAlerts: true,
              fallbackChannel: textCh,
            });
            return new EmbedBuilder()
              .setColor(EMBED_COLORS.EMERALD)
              .setTitle('📢 Announcement Published')
              .setDescription(`Broadcast posted in <#${res.channelId}> by ${actorMention}.`)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'changelog': {
        const [rawVer, ...rest] = rawArgs.split('|');
        const version = rawVer?.trim();
        const notes = rest.join('|').trim();
        if (!version || !notes) {
          await textCh
            .send(`${actorMention} Usage: \`.changelog <v1.0.0> | <change 1 | change 2>\``)
            .catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🚀 Publishing Release Changelog...',
          loadingSubtitle: `Formatting changelog for **${version}** and pinging subscribers...`,
          run: async () => {
            const res = await publishChangelog({
              guild,
              actor: message.author,
              version,
              rawNotes: notes,
              pingChangelog: true,
              fallbackChannel: textCh,
            });
            return new EmbedBuilder()
              .setColor(EMBED_COLORS.EMERALD)
              .setTitle('🚀 Changelog Published')
              .setDescription(`Posted **${version}** notes in <#${res.channelId}> by ${actorMention}.`)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'drop': {
        const rawDays = args[0] ? Number.parseInt(args[0], 10) : 30;
        const durationDays = Number.isFinite(rawDays) && rawDays >= 1 && rawDays <= 365 ? rawDays : 30;
        const rawType = args[1]?.toLowerCase();
        const keyType: ZeroAuthKeyType =
          rawType === 'permanent' || rawType === 'subscription' ? rawType : 'timed';
        const targetChannel = await resolveGiveawayTargetChannel(guild, textCh);
        await createKeyDrop({
          guild,
          channel: targetChannel,
          actor: message.author,
          durationDays,
          keyType,
        });
        if (targetChannel.id !== textCh.id) {
          await textCh
            .send(`${actorMention} 🎁 Flash key drop posted in <#${targetChannel.id}>.`)
            .catch(() => undefined);
        }
        return true;
      }

      case 'giveaway': {
        const durationMs = parseDurationToMs(args[0]);
        if (!durationMs) {
          await textCh
            .send(`${actorMention} Usage: \`.giveaway <10m|2h|1d> [winners=1] [days=30] [prize label]\``)
            .catch(() => undefined);
          return true;
        }
        const winners = args[1] ? Math.max(1, Math.min(10, Number.parseInt(args[1], 10) || 1)) : 1;
        const days = args[2] ? Math.max(1, Math.min(365, Number.parseInt(args[2], 10) || 30)) : 30;
        const prizeLabel = args.slice(3).join(' ').trim() || undefined;
        const targetChannel = await resolveGiveawayTargetChannel(guild, textCh);
        await createTimedGiveaway({
          guild,
          channel: targetChannel,
          actor: message.author,
          durationMs,
          winnerCount: winners,
          durationDays: days,
          keyType: 'timed',
          prizeLabel,
        });
        if (targetChannel.id !== textCh.id) {
          await textCh
            .send(`${actorMention} 🎉 Giveaway launched in <#${targetChannel.id}>.`)
            .catch(() => undefined);
        }
        return true;
      }

      case 'gend': {
        const msgId = args[0]?.trim();
        const gw = Array.from(giveawaysCache.values()).find(
          (g) => g.guildId === guild.id && !g.ended && (g.messageId === msgId || g.id === msgId),
        );
        if (!gw) {
          await textCh
            .send(`${actorMention} ❌ Could not find an active giveaway matching that ID/message ID.`)
            .catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🏁 Finalizing Giveaway...',
          loadingSubtitle: 'Drawing winner(s) and minting ZeroAuth license rewards...',
          run: async () => {
            const res = await finalizeGiveaway(message.client, gw);
            return new EmbedBuilder()
              .setColor(EMBED_COLORS.EMERALD)
              .setTitle('🏁 Giveaway Ended Early')
              .setDescription(`${res.deliverySummary} (Ended by ${actorMention})`)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'quarantine': {
        const targetId = parseTargetUserId(args[0]);
        if (!targetId) {
          await textCh.send(`${actorMention} Usage: \`.quarantine @user [reason]\``).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '🛡️ Isolating Account...',
          loadingSubtitle: `Applying quarantine lock and alerting staff for <@${targetId}>...`,
          run: async () => {
            const targetMember = await guild.members.fetch(targetId);
            const res = await applyQuarantineToMember({
              guild,
              member: targetMember,
              actorId: message.author.id,
              reason: args.slice(1).join(' ') || 'Manual staff quarantine',
              automatic: false,
            });
            return new EmbedBuilder()
              .setColor(res.applied ? EMBED_COLORS.AMBER : EMBED_COLORS.CRIMSON)
              .setTitle(res.applied ? '🛡️ Member Quarantined' : '⚠️ Quarantine Notice')
              .setDescription(
                res.applied
                  ? `Quarantined <@${targetId}> (${res.note}) by ${actorMention}.`
                  : res.note,
              )
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'unquarantine': {
        const targetId = parseTargetUserId(args[0]);
        if (!targetId) {
          await textCh.send(`${actorMention} Usage: \`.unquarantine @user\``).catch(() => undefined);
          return true;
        }
        const sysCfg = getOfficialSystemsConfig(guild.id);
        const mutedId = sysCfg?.roles.mutedRoleId;
        if (!isValidSnowflake(mutedId)) {
          await textCh.send(`${actorMention} ⚠️ No \`Muted / Quarantined\` role configured.`).catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '✅ Lifting Quarantine...',
          loadingSubtitle: `Restoring server permissions for <@${targetId}>...`,
          run: async () => {
            const targetMember = await guild.members.fetch(targetId);
            await targetMember.roles.remove(mutedId, `Unquarantined by ${message.author.tag}`);
            return new EmbedBuilder()
              .setColor(EMBED_COLORS.EMERALD)
              .setTitle('✅ Quarantine Removed')
              .setDescription(`Removed quarantine from <@${targetId}> by ${actorMention}.`)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'altshield': {
        const val = args[0]?.toLowerCase();
        const cfg = getGuildExtraConfig(guild.id);
        if (!val) {
          await textCh
            .send({
              embeds: [
                new EmbedBuilder()
                  .setColor(EMBED_COLORS.PURPLE)
                  .setTitle('🛡️ Alt Shield Configuration')
                  .setDescription(
                    `Minimum account age: ${cfg.altShieldDays > 0 ? `\`${cfg.altShieldDays} day(s)\`` : '`Disabled`'}.\nConfigure with \`.altshield <days|off>\`.`,
                  )
                  .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                  .setTimestamp(),
              ],
              files: [createAnimatedOrbAttachment()],
            })
            .catch(() => undefined);
          return true;
        }
        if (val === 'off' || val === '0') {
          cfg.altShieldDays = 0;
        } else {
          const days = Number.parseInt(val, 10);
          if (!Number.isFinite(days) || days < 1 || days > 30) {
            await textCh
              .send(`${actorMention} Specify \`off\` or a number of days from \`1\` to \`30\`.`)
              .catch(() => undefined);
            return true;
          }
          cfg.altShieldDays = days;
        }
        await persistExtraFeatures();
        await textCh
          .send({
            embeds: [
              new EmbedBuilder()
                .setColor(cfg.altShieldDays > 0 ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
                .setTitle('🛡️ Alt Shield Updated')
                .setDescription(
                  cfg.altShieldDays > 0
                    ? `Accounts younger than **${cfg.altShieldDays} day(s)** will be quarantined on join.`
                    : 'Alt Shield automatic join quarantine **disabled**.',
                )
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => undefined);
        return true;
      }

      case 'backup': {
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '💎 Capturing Clean Server Snapshot...',
          loadingSubtitle: 'Backing up roles, categories, channels, permissions & ZeroAuth links...',
          run: async () => {
            const res = await captureServerSnapshot(guild, {
              force: true,
              createdBy: message.author.id,
              label: `Manual Backup by ${message.author.tag}`,
            });
            if (!res.saved || !res.snapshot) {
              throw new Error(res.reason || 'Unable to capture server snapshot.');
            }
            return new EmbedBuilder()
              .setColor(EMBED_COLORS.EMERALD)
              .setTitle('💎 Server Backup Snapshot Saved')
              .setDescription(
                `Saved snapshot \`${res.snapshot.id}\` with **${res.snapshot.channels.length} channels** and **${res.snapshot.roles.length} roles**.`,
              )
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp();
          },
        });
        return true;
      }

      case 'restore': {
        if (message.author.id !== guild.ownerId) {
          await textCh
            .send(`${actorMention} 🛡️ Only the **Server Owner** can run \`.restore\`.`)
            .catch(() => undefined);
          return true;
        }
        await sendAnimatedPrefixAction({
          channel: textCh,
          loadingTitle: '♻️ Restoring Pre-Nuke Server Version...',
          loadingSubtitle: 'Purging rogue channels/roles and restoring backed-up roles, categories & permissions...',
          run: async () => {
            const summary = await restoreGuildFromSnapshot({
              guild,
              snapshotId: args[0],
              actorId: message.author.id,
            });
            return buildAntiNukeRestoreResultEmbed(summary);
          },
        });
        return true;
      }

      case 'antinuke':
      case 'an': {
        await loadAntiNukeState();
        const subCmd = (args[0] || 'status').toLowerCase();
        if (subCmd === 'status') {
          await textCh
            .send({
              embeds: [buildAntiNukeStatusEmbed(guild)],
              files: [createAnimatedOrbAttachment()],
            })
            .catch(() => undefined);
          return true;
        }
        if (subCmd === 'snapshot' || subCmd === 'backup') {
          await sendAnimatedPrefixAction({
            channel: textCh,
            loadingTitle: '💎 Capturing Clean Server Snapshot...',
            loadingSubtitle: 'Saving full guild structure & permissions...',
            run: async () => {
              const res = await captureServerSnapshot(guild, {
                force: true,
                createdBy: message.author.id,
                label: `Manual Backup by ${message.author.tag}`,
              });
              if (!res.saved || !res.snapshot) {
                throw new Error(res.reason || 'Snapshot capture skipped.');
              }
              return new EmbedBuilder()
                .setColor(EMBED_COLORS.EMERALD)
                .setTitle('💎 Clean Snapshot Saved')
                .setDescription(
                  `Snapshot \`${res.snapshot.id}\` saved (**${res.snapshot.channels.length} channels**, **${res.snapshot.roles.length} roles**).`,
                )
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp();
            },
          });
          return true;
        }

        if (message.author.id !== guild.ownerId) {
          await textCh
            .send(`${actorMention} 🛡️ Only the **Server Owner** can modify Anti-Nuke settings or trigger restore.`)
            .catch(() => undefined);
          return true;
        }

        if (subCmd === 'on' || subCmd === 'enable') {
          await setAntiNukeEnabled(guild.id, true);
          await textCh
            .send({
              embeds: [buildAntiNukeStatusEmbed(guild)],
              files: [createAnimatedOrbAttachment()],
            })
            .catch(() => undefined);
          return true;
        }
        if (subCmd === 'off' || subCmd === 'disable') {
          await setAntiNukeEnabled(guild.id, false);
          await textCh
            .send({
              embeds: [buildAntiNukeStatusEmbed(guild)],
              files: [createAnimatedOrbAttachment()],
            })
            .catch(() => undefined);
          return true;
        }
        if (subCmd === 'restore') {
          await sendAnimatedPrefixAction({
            channel: textCh,
            loadingTitle: '♻️ Restoring Pre-Nuke Server Version...',
            loadingSubtitle: 'Cleaning rogue artifacts and rebuilding channels, roles & overwrites...',
            run: async () => {
              const summary = await restoreGuildFromSnapshot({
                guild,
                snapshotId: args[1],
                actorId: message.author.id,
              });
              return buildAntiNukeRestoreResultEmbed(summary);
            },
          });
          return true;
        }
        if (subCmd === 'mode') {
          const modeVal = args[1]?.toLowerCase();
          if (modeVal !== 'ban' && modeVal !== 'quarantine') {
            await textCh
              .send(`${actorMention} Usage: \`.antinuke mode <ban|quarantine>\``)
              .catch(() => undefined);
            return true;
          }
          await setAntiNukePunishMode(guild.id, modeVal);
          await textCh
            .send({
              embeds: [buildAntiNukeStatusEmbed(guild)],
              files: [createAnimatedOrbAttachment()],
            })
            .catch(() => undefined);
          return true;
        }
        if (subCmd === 'whitelist' || subCmd === 'wl') {
          const op = (args[1] || 'list').toLowerCase();
          if (op === 'list') {
            await textCh
              .send({
                embeds: [buildAntiNukeStatusEmbed(guild)],
                files: [createAnimatedOrbAttachment()],
              })
              .catch(() => undefined);
            return true;
          }
          const targetId = parseTargetUserId(args[2]);
          if ((op !== 'add' && op !== 'remove') || !targetId) {
            await textCh
              .send(`${actorMention} Usage: \`.antinuke whitelist <add|remove|list> @user\``)
              .catch(() => undefined);
            return true;
          }
          await updateAntiNukeWhitelist(guild.id, targetId, op);
          await textCh
            .send({
              embeds: [buildAntiNukeStatusEmbed(guild)],
              files: [createAnimatedOrbAttachment()],
            })
            .catch(() => undefined);
          return true;
        }

        await textCh
          .send(
            `${actorMention} Usage: \`.antinuke <status|snapshot|restore|on|off|mode <ban|quarantine>|whitelist <add|remove|list> @user>\``,
          )
          .catch(() => undefined);
        return true;
      }

      default:
        return false;
    }
  } catch (error) {
    const errMsg = redactSensitiveText(
      error instanceof Error ? error.message : 'Command failed.',
    );
    await textCh.send(`${actorMention} ⚠️ ${errMsg}`).catch(() => undefined);
    return true;
  }
}

// =============================================================================
// 7. SLASH COMMAND HANDLERS (/scripts, /mod, /publish, /giveaway)
// =============================================================================

export async function executeScriptsSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply();
  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '📜 Loading Script Catalog...',
            subtitle: 'Fetching active ZeroAuth Luau scripts and status...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const status = await zeroAuthClient.getStatus(true, context);
    await interaction.editReply({
      embeds: [buildScriptsCatalogEmbed(status)],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Unable to fetch script catalog.',
    );
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Script Catalog Unavailable')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

export async function executeSyncRolesSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: 'This command must be used inside the official ZeroAuth server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await loadOfficialSystems();
  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const targetUser = interaction.options.getUser('user');
  const targetId = targetUser?.id || interaction.user.id;

  if (targetUser && targetUser.id !== interaction.user.id) {
    const member = await guild.members.fetch(interaction.user.id).catch(() => null);
    const allowed =
      (await isOfficialStaffMember(guild, interaction.user.id, member)) ||
      (await isCertifiedOrOwnerInteraction(interaction));
    if (!allowed) {
      await interaction.reply({
        content: '🛡️ Only Official Staff or the Server Owner can sync another member\'s roles.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const res = await syncMemberZeroAuthRoles({
    client: interaction.client,
    guildId: guild.id,
    userId: targetId,
  });

  const addedTxt =
    res.addedRoles.length > 0 ? res.addedRoles.map((r) => `<@&${r}>`).join(', ') : '`None`';
  const removedTxt =
    res.removedRoles.length > 0 ? res.removedRoles.map((r) => `<@&${r}>`).join(', ') : '`None`';

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(res.synced ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
        .setTitle('🎭 ZeroAuth Role Sync')
        .setDescription(`<@${targetId}>: ${res.note}`)
        .addFields(
          { name: 'Added', value: addedTxt, inline: true },
          { name: 'Removed', value: removedTxt, inline: true },
        )
        .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
        .setTimestamp(),
    ],
    files: [createAnimatedOrbAttachment()],
  });
}

async function requireStaffForSlash(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: 'This command must be used inside a Discord server.',
      flags: MessageFlags.Ephemeral,
    });
    return false;
  }

  await loadOfficialSystems();
  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  const allowed =
    (await isOfficialStaffMember(guild, interaction.user.id, member)) ||
    (await isCertifiedOrOwnerInteraction(interaction));

  if (!allowed) {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🛡️ Staff / Owner Permission Required')
          .setDescription('Only the Server Owner or Official / Certified Staff can run this command.')
          .setTimestamp(),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return false;
  }
  return true;
}

export async function executeModSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireStaffForSlash(interaction))) return;
  await loadOfficialSystems();
  await loadExtraFeatures();

  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId!));
  const actorMember = await guild.members.fetch(interaction.user.id).catch(() => null);
  const sub = interaction.options.getSubcommand(true);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: `🛡️ Executing /mod ${sub}...`,
            subtitle: 'Validating hierarchy and recording moderation ledger...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    switch (sub) {
      case 'warn': {
        const user = interaction.options.getUser('user', true);
        const reason = interaction.options.getString('reason', true);
        const targetMember = await guild.members.fetch(user.id).catch(() => null);
        const embed = await performWarn({
          guild,
          actor: interaction.user,
          actorMember,
          targetUser: user,
          targetMember,
          reason,
        });
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        return;
      }
      case 'warnings': {
        const user = interaction.options.getUser('user', true);
        const embed = await performWarningsLookup(guild, user);
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        return;
      }
      case 'clearwarns': {
        const user = interaction.options.getUser('user', true);
        const embed = await performClearWarnings(guild, interaction.user, user);
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        return;
      }
      case 'timeout': {
        const user = interaction.options.getUser('user', true);
        const durationRaw = interaction.options.getString('duration', true);
        const durationMs = parseDurationToMs(durationRaw);
        if (!durationMs) {
          throw new Error('Invalid duration format. Use `10m`, `2h`, or `1d`.');
        }
        const targetMember = await guild.members.fetch(user.id);
        const embed = await performTimeout({
          guild,
          actor: interaction.user,
          actorMember,
          targetMember,
          durationMs,
          reason: interaction.options.getString('reason') || 'Staff timeout',
        });
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        return;
      }
      case 'kick': {
        const user = interaction.options.getUser('user', true);
        const targetMember = await guild.members.fetch(user.id);
        const embed = await performKick({
          guild,
          actor: interaction.user,
          actorMember,
          targetMember,
          reason: interaction.options.getString('reason') || 'Staff kick',
        });
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        return;
      }
      case 'ban': {
        const user = interaction.options.getUser('user', true);
        const targetMember = await guild.members.fetch(user.id).catch(() => null);
        const embed = await performBan({
          guild,
          actor: interaction.user,
          actorMember,
          targetUser: user,
          targetMember,
          reason: interaction.options.getString('reason') || 'Staff ban',
        });
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        return;
      }
      case 'unban': {
        const userId = interaction.options.getString('user_id', true).trim();
        const embed = await performUnban({
          guild,
          actor: interaction.user,
          targetUserId: userId,
          reason: interaction.options.getString('reason') || 'Unbanned by staff',
        });
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        return;
      }
      case 'purge': {
        const ch = interaction.channel;
        if (!ch || (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement)) {
          throw new Error('Purge can only run in a standard text or announcement channel.');
        }
        const count = interaction.options.getInteger('count', true);
        const deleted = await performPurge({
          guild,
          channel: ch as TextChannel,
          actor: interaction.user,
          count,
        });
        await interaction.editReply({
          embeds: [
            new EmbedBuilder()
              .setColor(EMBED_COLORS.EMERALD)
              .setTitle('🧹 Channel Purged')
              .setDescription(`Removed **${deleted}** message(s) in <#${ch.id}>.`)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp(),
          ],
          files: [createAnimatedOrbAttachment()],
        });
        return;
      }
      case 'lock':
      case 'unlock': {
        const ch = interaction.channel;
        if (!ch || (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement)) {
          throw new Error('Lock/unlock can only run in a text channel.');
        }
        const embed = await performChannelLock({
          guild,
          channel: ch as TextChannel,
          actor: interaction.user,
          locked: sub === 'lock',
          reason: interaction.options.getString('reason') ?? undefined,
        });
        await interaction.editReply({ embeds: [embed], files: [createAnimatedOrbAttachment()] });
        if ((ch as TextChannel).isSendable()) {
          await (ch as TextChannel)
            .send({ embeds: [embed], files: [createAnimatedOrbAttachment()] })
            .catch(() => undefined);
        }
        return;
      }
    }
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Moderation command failed.',
    );
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Moderation Error')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

export async function executeAntiNukeSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireStaffForSlash(interaction))) return;
  await loadOfficialSystems();
  await loadAntiNukeState();

  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId!));
  const sub = interaction.options.getSubcommand(true);
  const ownerOnlySubs = new Set(['restore', 'toggle', 'mode', 'whitelist']);

  if (ownerOnlySubs.has(sub) && !(await isServerOwnerInteraction(interaction))) {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🛡️ Server Owner Only')
          .setDescription(`Only the **Server Owner** can run \`/antinuke ${sub}\`.`)
          .setTimestamp(),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: `🛡️ Running /antinuke ${sub}...`,
            subtitle: 'Synchronizing Anti-Nuke shield and clean server snapshots...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    if (sub === 'status') {
      await interaction.editReply({
        embeds: [buildAntiNukeStatusEmbed(guild)],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }

    if (sub === 'snapshot') {
      const res = await captureServerSnapshot(guild, {
        force: true,
        createdBy: interaction.user.id,
        label: `Manual Snapshot by ${interaction.user.tag}`,
      });
      if (!res.saved || !res.snapshot) {
        throw new Error(res.reason || 'Unable to save clean snapshot.');
      }
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setTitle('💎 Clean Pre-Nuke Snapshot Saved')
            .setDescription(
              `Saved \`${res.snapshot.id}\` with **${res.snapshot.channels.length} channels** and **${res.snapshot.roles.length} roles**.`,
            )
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }

    if (sub === 'restore') {
      const snapId = interaction.options.getString('snapshot_id')?.trim() || undefined;
      const summary = await restoreGuildFromSnapshot({
        guild,
        snapshotId: snapId,
        actorId: interaction.user.id,
      });
      await interaction.editReply({
        embeds: [buildAntiNukeRestoreResultEmbed(summary)],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }

    if (sub === 'toggle') {
      const enabled = interaction.options.getBoolean('enabled', true);
      await setAntiNukeEnabled(guild.id, enabled);
      await interaction.editReply({
        embeds: [buildAntiNukeStatusEmbed(guild)],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }

    if (sub === 'mode') {
      const mode = interaction.options.getString('punish_mode', true) as 'ban' | 'quarantine';
      await setAntiNukePunishMode(guild.id, mode);
      await interaction.editReply({
        embeds: [buildAntiNukeStatusEmbed(guild)],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }

    if (sub === 'whitelist') {
      const action = interaction.options.getString('action', true) as 'add' | 'remove' | 'list';
      if (action === 'list') {
        const cfg = getGuildAntiNukeConfig(guild.id);
        const listText =
          cfg.whitelistedUserIds.length > 0
            ? cfg.whitelistedUserIds.map((id) => `• <@${id}> (\`${id}\`)`).join('\n')
            : '*Only the Server Owner and ZeroAuth official bots are whitelisted.*';
        await interaction.editReply({
          embeds: [
            new EmbedBuilder()
              .setColor(EMBED_COLORS.PURPLE)
              .setTitle('✅ Anti-Nuke Whitelist')
              .setDescription(listText)
              .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
              .setTimestamp(),
          ],
          files: [createAnimatedOrbAttachment()],
        });
        return;
      }
      const user = interaction.options.getUser('user');
      if (!user) {
        throw new Error('Select a `user` to add or remove from the Anti-Nuke whitelist.');
      }
      await updateAntiNukeWhitelist(guild.id, user.id, action);
      await interaction.editReply({
        embeds: [buildAntiNukeStatusEmbed(guild)],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Anti-Nuke action failed.',
    );
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Anti-Nuke Error')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

export async function executePublishSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireStaffForSlash(interaction))) return;
  await loadOfficialSystems();
  await loadExtraFeatures();

  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId!));
  const textCh = interaction.channel as TextChannel;
  const sub = interaction.options.getSubcommand(true);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: `📡 Publishing ${sub}...`,
            subtitle: 'Dispatching formatted ZeroAuth broadcast and updating subscribers...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    if (sub === 'status') {
      const res = await refreshLiveStatusBoardForGuild(guild, textCh);
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(res.ok ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
            .setTitle(res.ok ? '✅ Status Board Updated' : '⚠️ Status Board Notice')
            .setDescription(res.message)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }
    if (sub === 'scripts') {
      const res = await refreshScriptsCatalogForGuild(guild, textCh);
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(res.ok ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
            .setTitle(res.ok ? '✅ Script Catalog Updated' : '⚠️ Script Catalog Notice')
            .setDescription(res.message)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }
    if (sub === 'announce') {
      const title = interaction.options.getString('title', true);
      const body = interaction.options.getString('message', true);
      const pingAlerts = interaction.options.getBoolean('ping_alerts') ?? false;
      const res = await publishAnnouncement({
        guild,
        actor: interaction.user,
        title,
        body,
        pingAlerts,
        fallbackChannel: textCh,
      });
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setTitle('📢 Announcement Published')
            .setDescription(`Broadcast posted in <#${res.channelId}>.`)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }
    if (sub === 'changelog') {
      const version = interaction.options.getString('version', true);
      const rawNotes = interaction.options.getString('notes', true);
      const pingChangelog = interaction.options.getBoolean('ping') ?? true;
      const res = await publishChangelog({
        guild,
        actor: interaction.user,
        version,
        rawNotes,
        pingChangelog,
        fallbackChannel: textCh,
      });
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setTitle('🚀 Changelog Published')
            .setDescription(`Release notes for **${version}** posted in <#${res.channelId}>.`)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Publish command failed.',
    );
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Publish Failed')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

export async function executeGiveawaySlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireStaffForSlash(interaction))) return;
  await loadOfficialSystems();
  await loadExtraFeatures();

  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId!));
  const textCh = interaction.channel as TextChannel;
  const sub = interaction.options.getSubcommand(true);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: `🎁 Processing /giveaway ${sub}...`,
            subtitle: 'Preparing ZeroAuth license giveaway reward and interactive card...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    if (sub === 'drop') {
      const durationDays = interaction.options.getInteger('days') ?? 30;
      const keyType = (interaction.options.getString('type') as ZeroAuthKeyType) ?? 'timed';
      const prizeLabel = interaction.options.getString('prize') ?? undefined;
      const explicitChannel = interaction.options.getChannel('channel');
      const targetChannel = await resolveGiveawayTargetChannel(
        guild,
        textCh,
        explicitChannel?.id,
      );
      await createKeyDrop({
        guild,
        channel: targetChannel,
        actor: interaction.user,
        durationDays,
        keyType,
        prizeLabel,
      });
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setTitle('🎁 Flash Key Drop Posted')
            .setDescription(`Posted an interactive key drop in <#${targetChannel.id}>.`)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }

    if (sub === 'start') {
      const durationMs = parseDurationToMs(interaction.options.getString('duration', true));
      if (!durationMs) {
        throw new Error('Invalid duration format. Use `10m`, `2h`, or `1d`.');
      }
      const winnerCount = interaction.options.getInteger('winners') ?? 1;
      const durationDays = interaction.options.getInteger('days') ?? 30;
      const prizeLabel = interaction.options.getString('prize') ?? undefined;
      const explicitChannel = interaction.options.getChannel('channel');
      const targetChannel = await resolveGiveawayTargetChannel(
        guild,
        textCh,
        explicitChannel?.id,
      );
      await createTimedGiveaway({
        guild,
        channel: targetChannel,
        actor: interaction.user,
        durationMs,
        winnerCount,
        durationDays,
        keyType: 'timed',
        prizeLabel,
      });
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setTitle('🎉 Giveaway Launched')
            .setDescription(`Giveaway card posted in <#${targetChannel.id}>.`)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }

    if (sub === 'end') {
      const msgId = interaction.options.getString('message_id', true).trim();
      const gw = Array.from(giveawaysCache.values()).find(
        (g) => g.guildId === guild.id && !g.ended && (g.messageId === msgId || g.id === msgId),
      );
      if (!gw) {
        throw new Error('No active giveaway found with that message ID.');
      }
      const res = await finalizeGiveaway(interaction.client, gw);
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setTitle('🏁 Giveaway Ended')
            .setDescription(res.deliverySummary)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
      return;
    }
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Giveaway action failed.',
    );
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Giveaway Error')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

// =============================================================================
// 8. BUTTON INTERACTIONS (DM RATINGS, KEY DROPS, GIVEAWAYS, QUARANTINE)
// =============================================================================

export type ExtraButtonScope = 'all' | 'security' | 'support' | 'community';

export async function handleExtraButtonInteraction(
  interaction: ButtonInteraction,
  scope: ExtraButtonScope = 'all',
): Promise<boolean> {
  const { customId } = interaction;
  if (!customId.startsWith('extra_')) {
    return false;
  }

  const matchesScope =
    scope === 'all' ||
    (scope === 'support' && customId.startsWith(EXTRA_BUTTON_IDS.TICKET_RATE_PREFIX)) ||
    (scope === 'security' &&
      (customId.startsWith(EXTRA_BUTTON_IDS.UNQUARANTINE_PREFIX) ||
        customId.startsWith(EXTRA_BUTTON_IDS.QUARANTINE_APPEAL_PREFIX))) ||
    (scope === 'community' &&
      (customId.startsWith(EXTRA_BUTTON_IDS.DROP_CLAIM_PREFIX) ||
        customId.startsWith(EXTRA_BUTTON_IDS.GIVEAWAY_ENTER_PREFIX) ||
        customId === EXTRA_BUTTON_IDS.SYNC_MY_ROLES));

  if (!matchesScope) {
    return false;
  }

  await Promise.all([loadOfficialSystems(), loadExtraFeatures()]);

  // 1) DM / In-guild 1-5 Star Ticket Feedback Rating
  if (customId.startsWith(EXTRA_BUTTON_IDS.TICKET_RATE_PREFIX)) {
    const parts = customId.slice(EXTRA_BUTTON_IDS.TICKET_RATE_PREFIX.length).split(':');
    const [guildId, ticketNumRaw, staffIdRaw, scoreRaw] = parts;
    const ticketNumber = Number.parseInt(ticketNumRaw || '0', 10);
    const score = Number.parseInt(scoreRaw || '0', 10);
    const staffId = staffIdRaw && staffIdRaw !== 'none' && isValidSnowflake(staffIdRaw) ? staffIdRaw : null;

    if (!isValidSnowflake(guildId) || score < 1 || score > 5) {
      await interaction.reply({ content: 'Invalid rating payload.', flags: MessageFlags.Ephemeral });
      return true;
    }

    ratingsCache.push({
      guildId,
      ticketNumber,
      userId: interaction.user.id,
      staffId,
      score,
      createdAt: new Date().toISOString(),
    });
    await persistExtraFeatures();

    const stars = '⭐'.repeat(score);
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(score >= 4 ? EMBED_COLORS.EMERALD : EMBED_COLORS.PURPLE)
          .setTitle(`✅ Feedback Recorded for Ticket #${String(ticketNumber).padStart(4, '0')}`)
          .setDescription(`Thank you for rating your support experience **${stars} (${score}/5)**!`)
          .setTimestamp(),
      ],
      components: [],
    });

    const guild = await interaction.client.guilds.fetch(guildId).catch(() => null);
    if (guild) {
      const sysCfg = getOfficialSystemsConfig(guild.id);
      const targetLog =
        sysCfg?.channels.auditLogsChannelId || sysCfg?.channels.staffChatChannelId;
      await sendToConfiguredChannel(
        guild,
        targetLog,
        new EmbedBuilder()
          .setColor(score >= 4 ? EMBED_COLORS.EMERALD : EMBED_COLORS.AMBER)
          .setAuthor({ name: 'ZEROAUTH SUPPORT • TICKET RATING' })
          .setTitle(`${stars} Ticket #${String(ticketNumber).padStart(4, '0')} Rated ${score}/5`)
          .addFields(
            { name: 'Member', value: `<@${interaction.user.id}>`, inline: true },
            {
              name: 'Handled By',
              value: staffId ? `<@${staffId}>` : '`Unclaimed`',
              inline: true,
            },
          )
          .setTimestamp(),
      );
    }
    return true;
  }

  // 2) Quarantine Appeal Ticket Button (works from DM or guild)
  if (customId.startsWith(EXTRA_BUTTON_IDS.QUARANTINE_APPEAL_PREFIX)) {
    const guildId = customId.slice(EXTRA_BUTTON_IDS.QUARANTINE_APPEAL_PREFIX.length);
    if (!isValidSnowflake(guildId)) {
      await interaction.reply({ content: 'Invalid server target.', flags: MessageFlags.Ephemeral });
      return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const guild = await interaction.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      await interaction.editReply({ content: 'Could not resolve the official server right now.' });
      return true;
    }
    try {
      const created = await createCustomSupportTicket({
        guild,
        user: interaction.user,
        category: 'bot_setup',
        subject: 'Quarantine / Account Age Verification Appeal',
        details: `<@${interaction.user.id}> requested manual review to lift account-age quarantine in **${guild.name}**.`,
      });
      await interaction.editReply({
        content: created.alreadyOpen
          ? `You already have an open ticket: <#${created.channel.id}>`
          : `🛡️ Appeal ticket opened! Head over to <#${created.channel.id}>.`,
      });
    } catch (error) {
      const msg = redactSensitiveText(error instanceof Error ? error.message : 'Unable to open appeal ticket.');
      await interaction.editReply({ content: `⚠️ ${msg}` });
    }
    return true;
  }

  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: 'This action can only be used inside a Discord server.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));

  // 3) Instant Flash Key Drop Claim
  if (customId.startsWith(EXTRA_BUTTON_IDS.DROP_CLAIM_PREFIX)) {
    const dropId = customId.slice(EXTRA_BUTTON_IDS.DROP_CLAIM_PREFIX.length);
    const drop = dropsCache.get(dropId);
    if (!drop) {
      await interaction.reply({ content: 'This key drop has expired.', flags: MessageFlags.Ephemeral });
      return true;
    }
    if (drop.claimedById || dropClaimLocks.has(dropId)) {
      await interaction.reply({
        content: drop.claimedById
          ? `Too slow! This drop was already claimed by <@${drop.claimedById}>.`
          : 'Someone else is claiming this drop right now!',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    dropClaimLocks.add(dropId);
    try {
      drop.claimedById = interaction.user.id;
      drop.claimedAt = new Date().toISOString();
      await persistExtraFeatures();

      const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${EXTRA_BUTTON_IDS.DROP_CLAIM_PREFIX}${dropId}`)
          .setLabel(`Claimed by ${interaction.user.username}`)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
      );

      await interaction.update({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setAuthor({ name: 'ZEROAUTH FLASH DROP • CLAIMED' })
            .setTitle(`🎉 ${drop.prizeLabel}`)
            .setDescription(`Claimed first by <@${interaction.user.id}>!`)
            .setTimestamp(),
        ],
        components: [disabledRow],
      });

      await interaction.followUp({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.PURPLE)
            .setTitle(`🔑 You Claimed: ${drop.prizeLabel}`)
            .setDescription(
              `\`\`\`\n${drop.mintedKey}\n\`\`\`\nRun \`/redeem <key>\` in the server to link it to your Discord account!`,
            )
            .setTimestamp(),
        ],
        flags: MessageFlags.Ephemeral,
      });

      await interaction.user
        .send({
          embeds: [
            new EmbedBuilder()
              .setColor(EMBED_COLORS.PURPLE)
              .setTitle(`🔑 ZeroAuth Key Drop Won (${guild.name})`)
              .setDescription(`\`\`\`\n${drop.mintedKey}\n\`\`\`\nRun \`/redeem <key>\` to activate.`)
              .setTimestamp(),
          ],
        })
        .catch(() => undefined);

      const sysCfg = getOfficialSystemsConfig(guild.id);
      await sendToConfiguredChannel(
        guild,
        sysCfg?.channels.auditLogsChannelId,
        new EmbedBuilder()
          .setColor(EMBED_COLORS.EMERALD)
          .setAuthor({ name: 'ZEROAUTH AUDIT • KEY DROP CLAIMED' })
          .setDescription(`<@${interaction.user.id}> claimed **${drop.prizeLabel}**.`)
          .setTimestamp(),
      );
    } finally {
      dropClaimLocks.delete(dropId);
    }
    return true;
  }

  // 4) Giveaway Entry Toggle
  if (customId.startsWith(EXTRA_BUTTON_IDS.GIVEAWAY_ENTER_PREFIX)) {
    const gwId = customId.slice(EXTRA_BUTTON_IDS.GIVEAWAY_ENTER_PREFIX.length);
    const gw = giveawaysCache.get(gwId);
    if (!gw || gw.ended) {
      await interaction.reply({ content: 'This giveaway has already ended.', flags: MessageFlags.Ephemeral });
      return true;
    }

    const alreadyIn = gw.participants.includes(interaction.user.id);
    if (alreadyIn) {
      gw.participants = gw.participants.filter((id) => id !== interaction.user.id);
    } else {
      gw.participants.push(interaction.user.id);
    }
    await persistExtraFeatures();

    const updatedRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${EXTRA_BUTTON_IDS.GIVEAWAY_ENTER_PREFIX}${gwId}`)
        .setLabel(`Enter Giveaway (${gw.participants.length})`)
        .setEmoji('🎟️')
        .setStyle(ButtonStyle.Primary),
    );

    const existingEmbed = interaction.message.embeds[0];
    if (existingEmbed) {
      const nextEmbed = EmbedBuilder.from(existingEmbed);
      const updatedFields = (existingEmbed.fields ?? []).map((f) =>
        f.name.includes('Entries')
          ? { name: f.name, value: `\`${gw.participants.length}\``, inline: true }
          : f,
      );
      nextEmbed.setFields(updatedFields);
      await interaction.update({ embeds: [nextEmbed], components: [updatedRow] });
    } else {
      await interaction.update({ components: [updatedRow] });
    }

    await interaction.followUp({
      content: alreadyIn
        ? '🚪 Removed your entry from this giveaway.'
        : '🎟️ You are entered! Good luck!',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  // 5) Staff Approve & Unquarantine Button
  if (customId.startsWith(EXTRA_BUTTON_IDS.UNQUARANTINE_PREFIX)) {
    const targetId = customId.slice(EXTRA_BUTTON_IDS.UNQUARANTINE_PREFIX.length);
    const isStaff = await isOfficialStaffMember(guild, interaction.user.id);
    if (!isStaff) {
      await interaction.reply({
        content: '🛡️ Only Official Staff can unquarantine members.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    const sysCfg = getOfficialSystemsConfig(guild.id);
    const mutedId = sysCfg?.roles.mutedRoleId;
    const member = await guild.members.fetch(targetId).catch(() => null);
    if (member && isValidSnowflake(mutedId)) {
      await member.roles
        .remove(mutedId, `Approved by ${interaction.user.tag}`)
        .catch(() => undefined);
    }

    const approvedRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(customId)
        .setLabel(`Approved by ${interaction.user.username}`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true),
    );
    await interaction.update({ components: [approvedRow] });
    return true;
  }

  // 6) Self-Service Sync My Roles Button
  if (customId === EXTRA_BUTTON_IDS.SYNC_MY_ROLES) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await syncMemberZeroAuthRoles({
      client: interaction.client,
      guildId: guild.id,
      userId: interaction.user.id,
    });
    await interaction.editReply({ content: `🎭 ${res.note}` });
    return true;
  }

  return false;
}

// =============================================================================
// 9. BACKGROUND WORKER (LIVE STATUS + GIVEAWAYS + TICKET AUTO-CLOSE)
// =============================================================================

export function startCommunityFeaturesWorker(client: Client): () => void {
  let stopped = false;
  let runningGiveaways = false;
  let runningStatus = false;

  const sweepGiveaways = async () => {
    if (stopped || runningGiveaways) return;
    runningGiveaways = true;
    try {
      await loadExtraFeatures();
      const now = Date.now();
      for (const gw of giveawaysCache.values()) {
        if (stopped) break;
        if (!gw.ended && Date.parse(gw.endsAt) <= now) {
          await finalizeGiveaway(client, gw).catch(() => undefined);
        }
      }
    } finally {
      runningGiveaways = false;
    }
  };

  const sweepStatusBoards = async () => {
    if (stopped || runningStatus) return;
    runningStatus = true;
    try {
      await loadOfficialSystems();
      for (const guild of client.guilds.cache.values()) {
        if (stopped) break;
        if (!isPersonalServerGuildId(guild.id)) continue;
        const sysCfg = getOfficialSystemsConfig(guild.id);
        if (sysCfg?.channels.statusChannelId) {
          await refreshLiveStatusBoardForGuild(guild).catch(() => undefined);
        }
        if (sysCfg?.channels.scriptsChannelId) {
          await refreshScriptsCatalogForGuild(guild).catch(() => undefined);
        }
      }
    } finally {
      runningStatus = false;
    }
  };

  const gwTimer = setInterval(() => void sweepGiveaways(), 15_000);
  const statusTimer = setInterval(() => void sweepStatusBoards(), 3 * 60_000);

  const initTimer = setTimeout(() => {
    void sweepGiveaways();
    void sweepStatusBoards();
  }, 8_000);

  return () => {
    stopped = true;
    clearTimeout(initTimer);
    clearInterval(gwTimer);
    clearInterval(statusTimer);
  };
}

export function startSupportTicketsWorker(client: Client): () => void {
  let stopped = false;
  let runningTickets = false;

  const sweepInactiveTickets = async () => {
    if (stopped || runningTickets) return;
    runningTickets = true;
    try {
      await loadOfficialSystems();
      const now = Date.now();
      for (const ticket of getOpenTicketsList()) {
        if (stopped) break;
        const lastMs = Date.parse(ticket.lastActivityAt || ticket.createdAt);
        if (!Number.isFinite(lastMs)) continue;
        const idleMs = now - lastMs;

        const guild = await client.guilds.fetch(ticket.guildId).catch(() => null);
        if (!guild) continue;
        const channel = await resolveTextChannel(guild, ticket.channelId);
        if (!channel) continue;

        if (idleMs >= TICKET_INACTIVITY_CLOSE_MS && client.user) {
          await closeTicketChannel({
            guild,
            channel,
            ticket,
            actor: client.user,
          }).catch(() => undefined);
        } else if (idleMs >= TICKET_INACTIVITY_WARN_MS && !ticket.inactivityWarnedAt) {
          await markTicketInactivityWarned(ticket.channelId);
          await channel
            .send({
              embeds: [
                new EmbedBuilder()
                  .setColor(EMBED_COLORS.AMBER)
                  .setTitle('⏳ Inactive Support Ticket Reminder')
                  .setDescription(
                    `<@${ticket.openerId}> This ticket has had no messages for **24 hours**. Reply below to keep it open, or it will automatically close and save a transcript in **12 hours**.`,
                  )
                  .setTimestamp(),
              ],
            })
            .catch(() => undefined);
        }
      }
    } finally {
      runningTickets = false;
    }
  };

  const onChannelDeleteCleanup = () => {
    // No-op listener kept clean; openTickets resolved dynamically
  };
  client.on(Events.ChannelDelete, onChannelDeleteCleanup);

  const ticketTimer = setInterval(() => void sweepInactiveTickets(), 5 * 60_000);

  return () => {
    stopped = true;
    clearInterval(ticketTimer);
    client.off(Events.ChannelDelete, onChannelDeleteCleanup);
  };
}

export function startExtraFeaturesWorker(client: Client): () => void {
  const stopCommunity = startCommunityFeaturesWorker(client);
  const stopSupport = startSupportTicketsWorker(client);
  return () => {
    stopCommunity();
    stopSupport();
  };
}
