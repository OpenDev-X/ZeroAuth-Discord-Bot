import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleTriggerType,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
  type AutoModerationActionExecution,
  type ButtonInteraction,
  type CategoryChannel,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildBan,
  type GuildBasedChannel,
  type GuildMember,
  type Message,
  type ModalSubmitInteraction,
  type OverwriteResolvable,
  type PartialGuildMember,
  type PartialMessage,
  type Role,
  type StringSelectMenuInteraction,
  type TextChannel,
  type User,
} from 'discord.js';
import {
  ANIMATED_BANNER_ATTACHMENT_URL,
  ANIMATED_ORB_ATTACHMENT_URL,
} from './animated-banner';
import {
  getBotConfig,
  isValidSnowflake,
  redactSensitiveText,
} from './config';
import {
  BUTTON_IDS,
  EMBED_COLORS,
  buildAnimatedCommandStageEmbed,
  buildBotStatusEmbed,
  createAnimatedBannerAttachment,
  createAnimatedOrbAttachment,
} from './embeds';
import { getGuildRoleConfig, updateGuildRoleConfig } from './guild-settings';
import {
  isPersonalServerGuildId,
  isServerOwnerInteraction,
} from './permissions';
import { globalRateLimiter } from './rate-limiter';
import { zeroAuthClient } from './zeroauth-client';

export const OFFICIAL_IDS = {
  TICKET_CATEGORY_SELECT: 'official_ticket_category_select',
  TICKET_MODAL_PREFIX: 'official_ticket_modal:',
  TICKET_INPUT_SUBJECT: 'official_ticket_subject',
  TICKET_INPUT_DETAILS: 'official_ticket_details',
  TICKET_CLAIM: 'official_ticket_claim',
  TICKET_CLOSE: 'official_ticket_close',
  ROLE_STATUS_ALERTS: 'official_role_toggle:status_alerts',
  ROLE_CHANGELOG_PINGS: 'official_role_toggle:changelog_pings',
  VERIFY_GUIDE: 'official_verify_guide',
  VERIFY_SYNC: 'official_verify_sync',
} as const;

export type TicketCategoryKey =
  | 'general'
  | 'script_bug'
  | 'key_hwid'
  | 'bot_setup';

interface TicketCategoryMeta {
  key: TicketCategoryKey;
  label: string;
  emoji: string;
  description: string;
  channelPrefix: string;
}

const TICKET_CATEGORIES: Record<TicketCategoryKey, TicketCategoryMeta> = {
  general: {
    key: 'general',
    label: 'Account & Platform Support',
    emoji: '⚡',
    description: '100% Free Forever access, workspace setup & general questions',
    channelPrefix: 'support',
  },
  script_bug: {
    key: 'script_bug',
    label: 'Script / ZeroLua Bug',
    emoji: '🧬',
    description: 'Luau loaders, ZeroLua obfuscation, syntax & executor issues',
    channelPrefix: 'bug',
  },
  key_hwid: {
    key: 'key_hwid',
    label: 'Key & HWID Issue',
    emoji: '🔑',
    description: 'License redemption, expiration checks & HWID reset help',
    channelPrefix: 'key',
  },
  bot_setup: {
    key: 'bot_setup',
    label: 'Discord Bot Setup',
    emoji: '🤖',
    description: '/setup, Project API Key binding & backup failover config',
    channelPrefix: 'bot',
  },
};

export interface OfficialTicketRecord {
  channelId: string;
  guildId: string;
  ticketNumber: number;
  openerId: string;
  category: TicketCategoryKey;
  subject: string;
  claimedById?: string | null;
  createdAt: string;
  lastActivityAt?: string;
  inactivityWarnedAt?: string | null;
}

export interface OfficialGuildSystemConfig {
  guildId: string;
  setupCompletedAt?: string;
  setupByUserId?: string;
  ticketCounter: number;
  channels: {
    welcomeChannelId?: string | null;
    memberWelcomeChannelId?: string | null;
    websiteLinksChannelId?: string | null;
    verifyChannelId?: string | null;
    announcementsChannelId?: string | null;
    statusChannelId?: string | null;
    changelogsChannelId?: string | null;
    quickstartChannelId?: string | null;
    scriptsChannelId?: string | null;
    giveawaysChannelId?: string | null;
    botCommandsChannelId?: string | null;
    supportCategoryId?: string | null;
    openTicketChannelId?: string | null;
    staffChatChannelId?: string | null;
    modLogsChannelId?: string | null;
    auditLogsChannelId?: string | null;
    securityAlertsChannelId?: string | null;
  };
  roles: {
    founderRoleId?: string | null;
    coreDevRoleId?: string | null;
    moderatorRoleId?: string | null;
    supportRoleId?: string | null;
    businessTierRoleId?: string | null;
    proTierRoleId?: string | null;
    scriptBuyerRoleId?: string | null;
    verifiedDevRoleId?: string | null;
    statusAlertsRoleId?: string | null;
    changelogPingsRoleId?: string | null;
    mutedRoleId?: string | null;
  };
  panels: {
    welcomeMessageId?: string | null;
    memberWelcomeMessageId?: string | null;
    websiteLinksMessageId?: string | null;
    verifyMessageId?: string | null;
    ticketMessageId?: string | null;
  };
}

interface StoredOfficialSystemsFile {
  guilds: Record<string, OfficialGuildSystemConfig>;
  openTickets: Record<string, OfficialTicketRecord>;
}

const DEFAULT_OFFICIAL_FILE = path.resolve(
  process.cwd(),
  'zeroauth-official-systems.json',
);

let systemsLoaded = false;
const guildSystemsCache = new Map<string, OfficialGuildSystemConfig>();
const openTicketsCache = new Map<string, OfficialTicketRecord>();

function getOfficialSystemsFilePath(): string {
  return process.env.OFFICIAL_SYSTEMS_FILE?.trim() || DEFAULT_OFFICIAL_FILE;
}

function emptyGuildConfig(guildId: string): OfficialGuildSystemConfig {
  return {
    guildId,
    ticketCounter: 0,
    channels: {},
    roles: {},
    panels: {},
  };
}

function sanitizeSnowflakeMap<T extends Record<string, unknown>>(
  raw: unknown,
  keys: readonly (keyof T)[],
): Partial<Record<keyof T, string | null>> {
  const out: Partial<Record<keyof T, string | null>> = {};
  if (!raw || typeof raw !== 'object') {
    return out;
  }
  const source = raw as Record<string, unknown>;
  for (const key of keys) {
    const val = source[String(key)];
    if (val === null) {
      out[key] = null;
    } else if (typeof val === 'string' && isValidSnowflake(val)) {
      out[key] = val.trim();
    }
  }
  return out;
}

const CHANNEL_KEYS = [
  'welcomeChannelId',
  'memberWelcomeChannelId',
  'websiteLinksChannelId',
  'verifyChannelId',
  'announcementsChannelId',
  'statusChannelId',
  'changelogsChannelId',
  'quickstartChannelId',
  'scriptsChannelId',
  'giveawaysChannelId',
  'botCommandsChannelId',
  'supportCategoryId',
  'openTicketChannelId',
  'staffChatChannelId',
  'modLogsChannelId',
  'auditLogsChannelId',
  'securityAlertsChannelId',
] as const;

const ROLE_KEYS = [
  'founderRoleId',
  'coreDevRoleId',
  'moderatorRoleId',
  'supportRoleId',
  'businessTierRoleId',
  'proTierRoleId',
  'scriptBuyerRoleId',
  'verifiedDevRoleId',
  'statusAlertsRoleId',
  'changelogPingsRoleId',
  'mutedRoleId',
] as const;

const PANEL_KEYS = [
  'welcomeMessageId',
  'memberWelcomeMessageId',
  'websiteLinksMessageId',
  'verifyMessageId',
  'ticketMessageId',
] as const;

function sanitizeOfficialGuildConfig(
  guildId: string,
  raw: Partial<OfficialGuildSystemConfig> | null | undefined,
): OfficialGuildSystemConfig {
  const counter =
    typeof raw?.ticketCounter === 'number' &&
    Number.isFinite(raw.ticketCounter) &&
    raw.ticketCounter >= 0
      ? Math.floor(raw.ticketCounter)
      : 0;

  return {
    guildId,
    ...(typeof raw?.setupCompletedAt === 'string'
      ? { setupCompletedAt: raw.setupCompletedAt }
      : {}),
    ...(isValidSnowflake(raw?.setupByUserId)
      ? { setupByUserId: raw.setupByUserId }
      : {}),
    ticketCounter: counter,
    channels: sanitizeSnowflakeMap<OfficialGuildSystemConfig['channels']>(
      raw?.channels,
      CHANNEL_KEYS,
    ),
    roles: sanitizeSnowflakeMap<OfficialGuildSystemConfig['roles']>(
      raw?.roles,
      ROLE_KEYS,
    ),
    panels: sanitizeSnowflakeMap<OfficialGuildSystemConfig['panels']>(
      raw?.panels,
      PANEL_KEYS,
    ),
  };
}

const suppressedDeleteLogIds = new Map<string, number>();

export function suppressModDeleteLog(messageId: string): void {
  const now = Date.now();
  for (const [id, expiresAt] of suppressedDeleteLogIds.entries()) {
    if (expiresAt <= now) {
      suppressedDeleteLogIds.delete(id);
    }
  }
  suppressedDeleteLogIds.set(messageId, now + 15_000);
}

export async function deletePrefixTriggerMessage(message: Message): Promise<void> {
  suppressModDeleteLog(message.id);
  if (message.deletable) {
    await message.delete().catch(() => undefined);
  }
}

let lastSystemsMtimeMs = -1;

export async function loadOfficialSystems(): Promise<void> {
  const filePath = getOfficialSystemsFilePath();
  let fileMtimeMs = 0;
  try {
    const stat = await fs.stat(filePath);
    fileMtimeMs = stat.mtimeMs;
  } catch {
    if (systemsLoaded) {
      return;
    }
    systemsLoaded = true;
    lastSystemsMtimeMs = 0;
    return;
  }

  if (systemsLoaded && fileMtimeMs === lastSystemsMtimeMs) {
    return;
  }

  systemsLoaded = true;
  lastSystemsMtimeMs = fileMtimeMs;

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredOfficialSystemsFile>;
    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    guildSystemsCache.clear();
    if (parsed.guilds && typeof parsed.guilds === 'object') {
      for (const [guildId, entry] of Object.entries(parsed.guilds)) {
        if (isValidSnowflake(guildId) && entry && typeof entry === 'object') {
          guildSystemsCache.set(
            guildId,
            sanitizeOfficialGuildConfig(guildId, entry),
          );
        }
      }
    }

    openTicketsCache.clear();
    if (parsed.openTickets && typeof parsed.openTickets === 'object') {
      for (const [channelId, t] of Object.entries(parsed.openTickets)) {
        if (
          isValidSnowflake(channelId) &&
          t &&
          typeof t === 'object' &&
          isValidSnowflake(t.guildId) &&
          isValidSnowflake(t.openerId) &&
          typeof t.subject === 'string'
        ) {
          const category = resolveTicketCategoryKey(t.category) ?? 'bot_setup';
          openTicketsCache.set(channelId, {
            channelId,
            guildId: t.guildId,
            ticketNumber:
              typeof t.ticketNumber === 'number' && t.ticketNumber > 0
                ? t.ticketNumber
                : 1,
            openerId: t.openerId,
            category,
            subject: t.subject.slice(0, 100),
            claimedById: isValidSnowflake(t.claimedById) ? t.claimedById : null,
            createdAt:
              typeof t.createdAt === 'string'
                ? t.createdAt
                : new Date().toISOString(),
            lastActivityAt:
              typeof t.lastActivityAt === 'string'
                ? t.lastActivityAt
                : typeof t.createdAt === 'string'
                  ? t.createdAt
                  : new Date().toISOString(),
            inactivityWarnedAt:
              typeof t.inactivityWarnedAt === 'string' ? t.inactivityWarnedAt : null,
          });
        }
      }
    }
  } catch {
    // Missing file on initial boot is expected.
  }
}

async function persistOfficialSystems(): Promise<void> {
  const payload: StoredOfficialSystemsFile = {
    guilds: Object.fromEntries(guildSystemsCache.entries()),
    openTickets: Object.fromEntries(openTicketsCache.entries()),
  };

  try {
    const filePath = getOfficialSystemsFilePath();
    await fs.writeFile(
      filePath,
      JSON.stringify(payload, null, 2),
      'utf8',
    );
    const stat = await fs.stat(filePath).catch(() => null);
    if (stat) {
      lastSystemsMtimeMs = stat.mtimeMs;
    }
  } catch {
    // Continue operating in-memory if filesystem is read-only.
  }
}

export function getOfficialSystemsConfig(
  guildId: string | null | undefined,
): OfficialGuildSystemConfig | null {
  if (!guildId) {
    return null;
  }
  return guildSystemsCache.get(guildId) ?? null;
}

export function resetOfficialSystemsForTests(): void {
  guildSystemsCache.clear();
  openTicketsCache.clear();
  systemsLoaded = false;
  lastSystemsMtimeMs = -1;
}

export function resolveTicketCategoryKey(
  value: unknown,
): TicketCategoryKey | null {
  if (value === 'billing' || value === 'general') {
    return 'general';
  }
  if (value === 'script_bug' || value === 'key_hwid' || value === 'bot_setup') {
    return value;
  }
  return null;
}

export function isValidTicketCategory(
  value: unknown,
): value is TicketCategoryKey {
  return (
    value === 'general' ||
    value === 'script_bug' ||
    value === 'key_hwid' ||
    value === 'bot_setup'
  );
}

export function isStrictOfficialGuild(guildId: string | null | undefined): boolean {
  return isPersonalServerGuildId(guildId);
}

export interface OfficialPrefixCommand {
  command: string;
  args: string[];
  rawArgs: string;
}

const KNOWN_PREFIX_COMMANDS = new Set([
  'buildserver',
  'build',
  'setup',
  'setupofficial',
  'official',
  'audit',
  'systemaudit',
  'botstatus',
  'status',
  'ticketpanel',
  'welcomepanel',
  'close',
  'claim',
  'add',
  'remove',
  'help',
  'officialhelp',
]);

export function parseOfficialPrefixCommand(
  content: string,
): OfficialPrefixCommand | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith('.')) {
    return null;
  }
  const match = trimmed.match(/^\.([a-zA-Z]{2,24})(?:\s+([\s\S]*))?$/);
  if (!match) {
    return null;
  }
  const command = match[1].toLowerCase();
  if (!KNOWN_PREFIX_COMMANDS.has(command)) {
    return null;
  }
  const rawArgs = (match[2] ?? '').trim();
  const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
  return { command, args, rawArgs };
}

export function getOfficialStaffRoleIds(guildId: string): string[] {
  const sys = guildSystemsCache.get(guildId);
  const roleCfg = getGuildRoleConfig(guildId);
  return Array.from(
    new Set(
      [
        sys?.roles.founderRoleId,
        sys?.roles.coreDevRoleId,
        sys?.roles.moderatorRoleId,
        sys?.roles.supportRoleId,
        ...roleCfg.allowedKeyGenRoleIds,
      ].filter((id): id is string => isValidSnowflake(id)),
    ),
  );
}

export async function isOfficialStaffMember(
  guild: Guild,
  userId: string,
  member?: GuildMember | null,
): Promise<boolean> {
  if (userId === guild.ownerId) {
    return true;
  }
  const resolved =
    member ?? (await guild.members.fetch(userId).catch(() => null));
  if (!resolved) {
    return false;
  }
  if (resolved.permissions.has(PermissionFlagsBits.Administrator)) {
    return true;
  }
  const staffIds = getOfficialStaffRoleIds(guild.id);
  return staffIds.some((id) => resolved.roles.cache.has(id));
}

export async function resolveTextChannel(
  guild: Guild,
  channelId: string | null | undefined,
): Promise<TextChannel | null> {
  if (!isValidSnowflake(channelId)) {
    return null;
  }
  const fetched =
    guild.channels.cache.get(channelId) ??
    (await guild.channels.fetch(channelId).catch(() => null));
  if (!fetched || !fetched.isTextBased() || fetched.isVoiceBased() || fetched.isThread()) {
    return null;
  }
  return fetched as TextChannel;
}

export async function sendToConfiguredChannel(
  guild: Guild,
  channelId: string | null | undefined,
  embed: EmbedBuilder,
  files?: AttachmentBuilder[],
): Promise<void> {
  const ch = await resolveTextChannel(guild, channelId);
  if (!ch) {
    return;
  }
  await ch.send({ embeds: [embed], ...(files ? { files } : {}) }).catch(() => undefined);
}

interface RoleSpec {
  key: keyof OfficialGuildSystemConfig['roles'];
  name: string;
  color: number;
  hoist: boolean;
  permissions: bigint[];
}

const OFFICIAL_ROLES: RoleSpec[] = [
  {
    key: 'founderRoleId',
    name: 'Founder',
    color: 0xa855f7,
    hoist: true,
    permissions: [PermissionFlagsBits.Administrator],
  },
  {
    key: 'coreDevRoleId',
    name: 'Core Dev',
    color: 0x8b5cf6,
    hoist: true,
    permissions: [PermissionFlagsBits.Administrator],
  },
  {
    key: 'moderatorRoleId',
    name: 'Moderator',
    color: 0x38bdf8,
    hoist: true,
    permissions: [
      PermissionFlagsBits.ManageMessages,
      PermissionFlagsBits.ModerateMembers,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.ViewAuditLog,
    ],
  },
  {
    key: 'supportRoleId',
    name: 'Support',
    color: 0x34d399,
    hoist: true,
    permissions: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ManageThreads,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.AttachFiles,
    ],
  },
  {
    key: 'scriptBuyerRoleId',
    name: 'Script User',
    color: 0x10b981,
    hoist: true,
    permissions: [],
  },
  {
    key: 'verifiedDevRoleId',
    name: 'Verified Dev',
    color: 0xe4e4eb,
    hoist: false,
    permissions: [],
  },
  {
    key: 'statusAlertsRoleId',
    name: 'Status Alerts',
    color: 0xfbbf24,
    hoist: false,
    permissions: [],
  },
  {
    key: 'changelogPingsRoleId',
    name: 'Changelog Pings',
    color: 0x94a3b8,
    hoist: false,
    permissions: [],
  },
  {
    key: 'mutedRoleId',
    name: 'Muted / Quarantined',
    color: 0xef4444,
    hoist: false,
    permissions: [],
  },
];

async function findOrCreateRole(
  guild: Guild,
  spec: RoleSpec,
  botCeilPos: number,
  counters: { rolesCreated: number; rolesLinked: number },
): Promise<Role> {
  const aliases =
    spec.key === 'scriptBuyerRoleId'
      ? [spec.name.toLowerCase(), 'script buyer']
      : [spec.name.toLowerCase()];
  const existing = guild.roles.cache.find(
    (r) => aliases.includes(r.name.toLowerCase()) && !r.managed,
  );
  if (existing) {
    counters.rolesLinked += 1;
    return existing;
  }

  const created = await guild.roles.create({
    name: spec.name,
    colors: { primaryColor: spec.color },
    hoist: spec.hoist,
    permissions: spec.permissions,
    position: Math.max(1, botCeilPos - 1),
    reason: 'ZeroAuth Official .setup role provisioning',
  });
  counters.rolesCreated += 1;
  return created;
}

async function findOrCreateCategory(
  guild: Guild,
  name: string,
  matchAliases: string[],
  overwrites: OverwriteResolvable[],
  counters: { channelsCreated: number; channelsLinked: number },
): Promise<CategoryChannel> {
  const normalizedTargets = [name, ...matchAliases].map((s) => s.toLowerCase());
  const existing = guild.channels.cache.find(
    (c): c is CategoryChannel =>
      c.type === ChannelType.GuildCategory &&
      normalizedTargets.some(
        (t) =>
          c.name.toLowerCase() === t ||
          c.name.toLowerCase().includes(t.replace(/^[^\w]+/, '').trim()),
      ),
  );
  if (existing) {
    counters.channelsLinked += 1;
    return existing;
  }

  const created = await guild.channels.create({
    name,
    type: ChannelType.GuildCategory,
    permissionOverwrites: overwrites,
    reason: 'ZeroAuth Official .setup category provisioning',
  });
  counters.channelsCreated += 1;
  return created;
}

async function findOrCreateTextChannel(params: {
  guild: Guild;
  name: string;
  aliases?: string[];
  parent: CategoryChannel;
  topic: string;
  overwrites: OverwriteResolvable[];
  counters: { channelsCreated: number; channelsLinked: number };
  preferAnnouncement?: boolean;
}): Promise<TextChannel> {
  const { guild, name, aliases, parent, topic, overwrites, counters, preferAnnouncement } =
    params;

  const candidateNames = [name, ...(aliases ?? [])].map((n) => n.toLowerCase());

  // Check exact match first, then legacy aliases so existing channels migrate cleanly
  const existing =
    guild.channels.cache.find(
      (c) =>
        !c.isThread() &&
        c.isTextBased() &&
        !c.isVoiceBased() &&
        c.name.toLowerCase() === name.toLowerCase(),
    ) ??
    guild.channels.cache.find(
      (c) =>
        !c.isThread() &&
        c.isTextBased() &&
        !c.isVoiceBased() &&
        candidateNames.includes(c.name.toLowerCase()),
    );

  if (existing && !existing.isThread()) {
    const textExisting = existing as TextChannel;
    if (textExisting.name.toLowerCase() !== name.toLowerCase()) {
      await textExisting
        .setName(name, 'ZeroAuth Official /buildserver channel standardization')
        .catch(() => undefined);
    }
    if (textExisting.topic !== topic) {
      await textExisting.setTopic(topic).catch(() => undefined);
    }
    await existing.permissionOverwrites.set(overwrites).catch(() => undefined);
    counters.channelsLinked += 1;
    return textExisting;
  }

  const communityEnabled = guild.features.includes('COMMUNITY');
  if (preferAnnouncement && communityEnabled) {
    try {
      const ch = await guild.channels.create({
        name,
        type: ChannelType.GuildAnnouncement,
        parent: parent.id,
        topic,
        permissionOverwrites: overwrites,
        reason: 'ZeroAuth Official /buildserver channel provisioning',
      });
      counters.channelsCreated += 1;
      return ch as unknown as TextChannel;
    } catch {
      // Fallback to standard text channel below
    }
  }

  const created = await guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: parent.id,
    topic,
    permissionOverwrites: overwrites,
    reason: 'ZeroAuth Official /buildserver channel provisioning',
  });
  counters.channelsCreated += 1;
  return created;
}

function buildPublicReadOnlyOverwrites(
  guild: Guild,
  botId: string,
  staffIds: string[],
  mutedId?: string,
): OverwriteResolvable[] {
  const list: OverwriteResolvable[] = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
      ],
      deny: [
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
        PermissionFlagsBits.AddReactions,
      ],
    },
    {
      id: botId,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    },
  ];
  if (mutedId) {
    list.push({
      id: mutedId,
      type: OverwriteType.Role,
      deny: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.AddReactions],
    });
  }
  for (const id of staffIds) {
    list.push({
      id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }
  return list;
}

function buildVerifyChannelOverwrites(
  guild: Guild,
  botId: string,
  staffIds: string[],
  mutedId?: string,
): OverwriteResolvable[] {
  const list: OverwriteResolvable[] = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.UseApplicationCommands,
      ],
      deny: [
        PermissionFlagsBits.MentionEveryone,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
      ],
    },
    {
      id: botId,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    },
  ];
  if (mutedId) {
    list.push({
      id: mutedId,
      type: OverwriteType.Role,
      deny: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.AddReactions],
    });
  }
  for (const id of staffIds) {
    list.push({
      id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }
  return list;
}

function buildVerifiedOnlyOverwrites(
  guild: Guild,
  botId: string,
  staffIds: string[],
  verifiedAccessIds: string[],
  mutedId?: string,
  readOnlyForVerified = false,
): OverwriteResolvable[] {
  const list: OverwriteResolvable[] = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.MentionEveryone],
    },
    {
      id: botId,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    },
  ];
  for (const id of verifiedAccessIds) {
    list.push({
      id,
      type: OverwriteType.Role,
      allow: readOnlyForVerified
        ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]
        : [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.UseApplicationCommands,
            PermissionFlagsBits.EmbedLinks,
            PermissionFlagsBits.AttachFiles,
          ],
      ...(readOnlyForVerified ? { deny: [PermissionFlagsBits.SendMessages] } : {}),
    });
  }
  if (mutedId) {
    list.push({
      id: mutedId,
      type: OverwriteType.Role,
      deny: [
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.AddReactions,
      ],
    });
  }
  for (const id of staffIds) {
    list.push({
      id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }
  return list;
}

function buildPublicChatOverwrites(
  guild: Guild,
  botId: string,
  staffIds: string[],
  mutedId?: string,
): OverwriteResolvable[] {
  const list: OverwriteResolvable[] = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.UseApplicationCommands,
      ],
      deny: [PermissionFlagsBits.MentionEveryone],
    },
    {
      id: botId,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    },
  ];
  if (mutedId) {
    list.push({
      id: mutedId,
      type: OverwriteType.Role,
      deny: [
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.AddReactions,
      ],
    });
  }
  for (const id of staffIds) {
    list.push({
      id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }
  return list;
}

function buildStaffOnlyOverwrites(
  guild: Guild,
  botId: string,
  staffIds: string[],
): OverwriteResolvable[] {
  const list: OverwriteResolvable[] = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: botId,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ManageChannels,
      ],
    },
  ];
  for (const id of staffIds) {
    list.push({
      id,
      type: OverwriteType.Role,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }
  return list;
}

async function upsertPanelMessage(params: {
  channel: TextChannel;
  previousMessageId?: string | null;
  embed: EmbedBuilder;
  components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>>;
  withBanner?: boolean;
  withOrb?: boolean;
}): Promise<string | null> {
  const { channel, previousMessageId, embed, components, withBanner, withOrb } = params;
  const files = withBanner
    ? [createAnimatedBannerAttachment()]
    : withOrb
      ? [createAnimatedOrbAttachment()]
      : [];

  if (isValidSnowflake(previousMessageId)) {
    const existing = await channel.messages.fetch(previousMessageId).catch(() => null);
    if (existing && existing.editable) {
      await existing
        .edit({
          embeds: [embed],
          components,
          ...(files.length > 0 ? { attachments: [], files } : {}),
        })
        .catch(() => undefined);
      return existing.id;
    }
  }

  const sent = await channel
    .send({
      embeds: [embed],
      components,
      ...(files.length > 0 ? { files } : {}),
    })
    .catch(() => null);

  return sent?.id ?? null;
}

export function buildOfficialMemberWelcomeBannerPanel(
  guild: Guild,
  cfg: OfficialGuildSystemConfig,
): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const rulesMention = cfg.channels.welcomeChannelId
    ? `<#${cfg.channels.welcomeChannelId}>`
    : '**#rules-and-roles**';
  const linksMention = cfg.channels.websiteLinksChannelId
    ? `<#${cfg.channels.websiteLinksChannelId}>`
    : '**#website-and-links**';
  const verifyMention = cfg.channels.verifyChannelId
    ? `<#${cfg.channels.verifyChannelId}>`
    : '**#verify**';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH COMMUNITY • MEMBER ARRIVALS' })
    .setTitle(`👋 Welcome to ${guild.name}`)
    .setDescription(
      [
        'This channel is dedicated solely to **new member welcomes** as developers and script users join the official ZeroAuth community.',
        '### 🧭 Where to Go Next',
        `• **Server Rules & Ping Roles:** ${rulesMention}`,
        `• **Official Website, Docs & Portals:** ${linksMention}`,
        `• **Verify Discord & Redeem Keys:** ${verifyMention}`,
      ].join('\n\n'),
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Community Arrivals • Live join cards appear below' })
    .setTimestamp();

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Open ZeroAuth Console')
      .setEmoji('🌐')
      .setStyle(ButtonStyle.Link)
      .setURL('https://zeroauth.dpdns.org'),
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.VERIFY_GUIDE)
      .setLabel('How to Verify')
      .setEmoji('🔐')
      .setStyle(ButtonStyle.Success),
  );

  return { embed, components: [row] };
}

export function buildOfficialWebsiteLinksPanel(
  cfg: OfficialGuildSystemConfig,
): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const verifyMention = cfg.channels.verifyChannelId
    ? `<#${cfg.channels.verifyChannelId}>`
    : '**#verify**';
  const ticketMention = cfg.channels.openTicketChannelId
    ? `<#${cfg.channels.openTicketChannelId}>`
    : '**#open-ticket**';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.ROYAL_PURPLE)
    .setAuthor({ name: 'ZEROAUTH OFFICIAL • WEBSITE & PORTAL DIRECTORY' })
    .setTitle('🌐 Official ZeroAuth Websites & Documentation')
    .setDescription(
      [
        'Bookmark our **verified official domains** below. ZeroAuth is **100% Free Forever** — never trust lookalike domains or third-party download mirrors.',
        '### 🚀 Core ZeroAuth Domains',
        '• **Developer Console & Dashboard:** https://zeroauth.dpdns.org',
        '• **Documentation & API Reference:** https://docs.zeroauth.dpdns.org/',
        '• **Checkpoint Get-Key Portal:** https://key.zeroauth.dpdns.org',
        '• **API Gateway & Roblox Loaders:** https://api.zeroauth.dpdns.org',
        '• **Live Platform Status:** https://status.zeroauth.dpdns.org',
        '### 📜 Policies & Onboarding',
        '• **Privacy Policy:** https://zeroauth.dpdns.org/privacy',
        '• **Terms of Service:** https://zeroauth.dpdns.org/terms',
        `• Need to link your Console account or redeem a key? Head to ${verifyMention} or open a ticket in ${ticketMention}.`,
      ].join('\n\n'),
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Official Domains • Always verify *.zeroauth.dpdns.org' })
    .setTimestamp();

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Developer Console')
      .setEmoji('⚡')
      .setStyle(ButtonStyle.Link)
      .setURL('https://zeroauth.dpdns.org'),
    new ButtonBuilder()
      .setLabel('Documentation')
      .setEmoji('📘')
      .setStyle(ButtonStyle.Link)
      .setURL('https://docs.zeroauth.dpdns.org/'),
    new ButtonBuilder()
      .setLabel('Get-Key Portal')
      .setEmoji('🔑')
      .setStyle(ButtonStyle.Link)
      .setURL('https://key.zeroauth.dpdns.org'),
    new ButtonBuilder()
      .setLabel('Live Status')
      .setEmoji('📡')
      .setStyle(ButtonStyle.Link)
      .setURL('https://status.zeroauth.dpdns.org'),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Privacy Policy')
      .setEmoji('🛡️')
      .setStyle(ButtonStyle.Link)
      .setURL('https://zeroauth.dpdns.org/privacy'),
    new ButtonBuilder()
      .setLabel('Terms of Service')
      .setEmoji('📄')
      .setStyle(ButtonStyle.Link)
      .setURL('https://zeroauth.dpdns.org/terms'),
  );

  return { embed, components: [row1, row2] };
}

export function buildOfficialWelcomePanel(
  guild: Guild,
  cfg: OfficialGuildSystemConfig,
): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const verifiedMention = cfg.roles.verifiedDevRoleId
    ? `<@&${cfg.roles.verifiedDevRoleId}>`
    : '**@Verified Dev**';
  const buyerMention = cfg.roles.scriptBuyerRoleId
    ? `<@&${cfg.roles.scriptBuyerRoleId}>`
    : '**@Script User**';
  const memberWelcomeMention = cfg.channels.memberWelcomeChannelId
    ? `<#${cfg.channels.memberWelcomeChannelId}>`
    : '**#welcome**';
  const websiteLinksMention = cfg.channels.websiteLinksChannelId
    ? `<#${cfg.channels.websiteLinksChannelId}>`
    : '**#website-and-links**';
  const verifyChannelMention = cfg.channels.verifyChannelId
    ? `<#${cfg.channels.verifyChannelId}>`
    : '**#verify**';
  const scriptsMention = cfg.channels.scriptsChannelId
    ? `<#${cfg.channels.scriptsChannelId}>`
    : '**#script-catalog**';
  const giveawaysMention = cfg.channels.giveawaysChannelId
    ? `<#${cfg.channels.giveawaysChannelId}>`
    : '**#giveaways-and-drops**';
  const ticketChannelMention = cfg.channels.openTicketChannelId
    ? `<#${cfg.channels.openTicketChannelId}>`
    : '**#open-ticket**';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH OFFICIAL • RULES & SELF-ROLES' })
    .setTitle(`📜 ${guild.name} — Server Rules & Ping Roles`)
    .setDescription(
      [
        'Official **ZeroAuth** community — **100% Free Forever** Roblox Luau licensing, checkpoint key systems, ZeroLua obfuscation, and protected script delivery with zero paywalls.',
        '### 📜 Community Rules',
        '• Keep discussions respectful, technical, and free of spam or unsolicited ads.',
        '• Zero tolerance for bypass attempts, token grabbers, malware, or unauthorized invites.',
        '• Keep Luau, ZeroLua, and Key System questions in their dedicated channels.',
        '### 🛡️ Anti-Scam Notice',
        '> **ZeroAuth Staff & Bot will NEVER ask for your API keys, Firebase tokens, DM executables, or charge fees for ZeroAuth access — ZeroAuth is 100% Free Forever.**',
        '### 🚀 Dedicated Server Channels',
        `• **New Member Arrivals:** ${memberWelcomeMention}`,
        `• **Official Website, Docs & Portals:** ${websiteLinksMention}`,
        `• **Verify & Redeem:** ${verifyChannelMention} — run \`/verify ZA-XXXXXX\` for ${verifiedMention} or \`/redeem\` for ${buyerMention}.`,
        `• **Scripts & Giveaways:** Browse ${scriptsMention} and join drops in ${giveawaysMention}.`,
        `• **Private Support:** Open a ticket anytime in ${ticketChannelMention}.`,
        '• Toggle optional notification ping roles below:',
      ].join('\n\n'),
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Official Systems • 100% Free Forever • Void Black & Electric Violet' })
    .setTimestamp();

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.ROLE_STATUS_ALERTS)
      .setLabel('Toggle Status Alerts')
      .setEmoji('🔔')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.ROLE_CHANGELOG_PINGS)
      .setLabel('Toggle Changelog Pings')
      .setEmoji('📝')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.VERIFY_GUIDE)
      .setLabel('How to Verify')
      .setEmoji('🔐')
      .setStyle(ButtonStyle.Success),
  );

  return { embed, components: [row] };
}

export function buildOfficialVerifyPanel(
  clientId: string,
  cfg: OfficialGuildSystemConfig,
): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const userInstallUrl = `https://discord.com/oauth2/authorize?client_id=${clientId}`;
  const verifiedMention = cfg.roles.verifiedDevRoleId
    ? `<@&${cfg.roles.verifiedDevRoleId}>`
    : '**@Verified Dev**';
  const buyerMention = cfg.roles.scriptBuyerRoleId
    ? `<@&${cfg.roles.scriptBuyerRoleId}>`
    : '**@Script User**';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.ROYAL_PURPLE)
    .setAuthor({ name: 'ZEROAUTH SUPPORT • VERIFICATION PORTAL' })
    .setTitle('🔐 Verify Your Discord & Unlock Channels')
    .setDescription(
      [
        '**Step 1 · Install ZeroAuth Bot ("Add to My Apps")**',
        'Click **Install ZeroAuth Bot** below and select **Add to My Apps** on your personal Discord profile.',
        '**Step 2 · Receive Your 6-Digit DM OTP**',
        `Run \`/verify ZA-XXXXXX\` (with the one-time code shown on ZeroAuth) in DMs or any chat. Your OTP arrives privately via DM, then click **Check & Sync Verified** below to claim ${verifiedMention}.`,
        '**Step 3 · Redeem a Free License Key**',
        `Already hold a ZeroAuth key? Click **Redeem Key** below or run \`/redeem <key>\` to claim ${buyerMention}.`,
      ].join('\n\n'),
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Support Bot • 100% Free Forever • OTP codes stay private' })
    .setTimestamp();

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Install ZeroAuth Bot (My Apps)')
      .setEmoji('🔗')
      .setStyle(ButtonStyle.Link)
      .setURL(userInstallUrl),
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.VERIFY_GUIDE)
      .setLabel('Pairing Guide')
      .setEmoji('📘')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.VERIFY_SYNC)
      .setLabel('Check & Sync Verified')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(BUTTON_IDS.REDEEM)
      .setLabel('Redeem Key')
      .setEmoji('🔑')
      .setStyle(ButtonStyle.Primary),
  );

  return { embed, components: [row] };
}

export function buildOfficialTicketLauncherPanel(
  cfg: OfficialGuildSystemConfig,
): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<StringSelectMenuBuilder>[];
} {
  const supportMention = cfg.roles.supportRoleId
    ? `<@&${cfg.roles.supportRoleId}>`
    : '**@Support**';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.EMERALD)
    .setAuthor({ name: 'ZEROAUTH OFFICIAL SUPPORT CENTER' })
    .setTitle('🎫 Open a Private Support Ticket')
    .setDescription(
      [
        `Select a support category from the dropdown below to open a private ticket channel with ${supportMention} & Staff.`,
        '**Available Ticket Categories:**',
        '• ⚡ **Account & Platform Support** — Free Forever access, account & general help',
        '• 🧬 **Script / ZeroLua Bug** — Lua 5.1 / Luau transforms & loader issues',
        '• 🔑 **Key & HWID Issue** — License redemption, expiration & HWID resets',
        '• 🤖 **Discord Bot Setup** — `/setup`, Project API Key binding & failover help',
      ].join('\n\n'),
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Tickets • Transcripts are archived on close' })
    .setTimestamp();

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId(OFFICIAL_IDS.TICKET_CATEGORY_SELECT)
    .setPlaceholder('Choose a ticket category to get started...')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      Object.values(TICKET_CATEGORIES).map((cat) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(cat.label)
          .setValue(cat.key)
          .setEmoji(cat.emoji)
          .setDescription(cat.description),
      ),
    );

  return {
    embed,
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu)],
  };
}

async function ensureOfficialAutoMod(
  guild: Guild,
  staffRoleIds: string[],
  exemptChannelIds: string[],
): Promise<number> {
  try {
    const existing = await guild.autoModerationRules.fetch();
    let created = 0;

    const addRule = async (
      name: string,
      triggerType: AutoModerationRuleTriggerType,
      triggerMetadata: Record<string, unknown>,
    ) => {
      if (existing.some((r) => r.name === name)) return;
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
                'Blocked by ZeroAuth Security: unauthorized invite links, phishing, or mass mentions are disallowed.',
            },
          },
        ],
        exemptRoles: staffRoleIds,
        exemptChannels: exemptChannelIds,
        enabled: true,
        reason: 'ZeroAuth Official .setup AutoMod protection',
      });
      created += 1;
    };

    await addRule('ZeroAuth Anti-Phishing & Token Grabber', AutoModerationRuleTriggerType.Keyword, {
      keywordFilter: ['*token grabber*', '*token logger*', '*free nitro*', '*steamgift*', '*webhook.site/*'],
    });

    await addRule('ZeroAuth Anti-Invite Links', AutoModerationRuleTriggerType.Keyword, {
      regexPatterns: ['(?:https?://)?(?:www\\.)?(?:discord\\.gg|discord(?:app)?\\.com/invite)/[A-Za-z0-9-]+'],
    });

    await addRule('ZeroAuth Anti-Mention Spam', AutoModerationRuleTriggerType.MentionSpam, {
      mentionTotalLimit: 5,
      mentionRaidProtectionEnabled: true,
    });

    return created;
  } catch {
    return 0;
  }
}

export interface OfficialSetupResult {
  config: OfficialGuildSystemConfig;
  rolesCreated: number;
  rolesLinked: number;
  channelsCreated: number;
  channelsLinked: number;
  autoModCreated: number;
  notes: string[];
}

export async function runOfficialServerSetup(
  guild: Guild,
  actorUserId: string,
): Promise<OfficialSetupResult> {
  await loadOfficialSystems();

  const me = guild.members.me ?? (await guild.members.fetchMe());
  const missingPerms: string[] = [];
  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    missingPerms.push('Manage Roles');
  }
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    missingPerms.push('Manage Channels');
  }
  if (missingPerms.length > 0 && !me.permissions.has(PermissionFlagsBits.Administrator)) {
    throw new Error(
      `Missing bot permission(s): ${missingPerms.join(', ')}. Grant them to ZeroAuth Bot before running official setup.`,
    );
  }

  const counters = {
    rolesCreated: 0,
    rolesLinked: 0,
    channelsCreated: 0,
    channelsLinked: 0,
  };

  await guild.roles.fetch();
  await guild.channels.fetch();

  const existingCfg = guildSystemsCache.get(guild.id) ?? emptyGuildConfig(guild.id);
  const nextCfg: OfficialGuildSystemConfig = {
    ...existingCfg,
    guildId: guild.id,
    setupCompletedAt: new Date().toISOString(),
    setupByUserId: actorUserId,
    channels: { ...existingCfg.channels },
    roles: { ...existingCfg.roles },
    panels: { ...existingCfg.panels },
  };

  // 1. Discover or create all required official roles
  const botCeilPos = me.roles.highest.position;
  for (const spec of OFFICIAL_ROLES) {
    const role = await findOrCreateRole(guild, spec, botCeilPos, counters);
    nextCfg.roles[spec.key] = role.id;
  }

  const staffIds = [
    nextCfg.roles.founderRoleId,
    nextCfg.roles.coreDevRoleId,
    nextCfg.roles.moderatorRoleId,
    nextCfg.roles.supportRoleId,
  ].filter((id): id is string => isValidSnowflake(id));
  const mutedId = nextCfg.roles.mutedRoleId ?? undefined;

  // Give Server Owner Founder role best-effort
  if (nextCfg.roles.founderRoleId) {
    const ownerMember = await guild.members.fetch(guild.ownerId).catch(() => null);
    if (ownerMember && !ownerMember.roles.cache.has(nextCfg.roles.founderRoleId)) {
      await ownerMember.roles
        .add(nextCfg.roles.founderRoleId, 'ZeroAuth Official .setup')
        .catch(() => undefined);
    }
  }

  // Sync roles into zeroauth-guild-settings.json
  const certifiedStaffIds = [
    nextCfg.roles.founderRoleId,
    nextCfg.roles.coreDevRoleId,
    nextCfg.roles.moderatorRoleId,
  ].filter((id): id is string => isValidSnowflake(id));

  await updateGuildRoleConfig(
    guild.id,
    {
      verifiedRoleId: nextCfg.roles.verifiedDevRoleId ?? null,
      buyerRoleId: nextCfg.roles.scriptBuyerRoleId ?? null,
      allowedKeyGenRoleIds: certifiedStaffIds,
    },
    actorUserId,
  );

  const botId = me.id;
  const verifiedAccessIds = [
    nextCfg.roles.verifiedDevRoleId,
    nextCfg.roles.scriptBuyerRoleId,
  ].filter((id): id is string => isValidSnowflake(id));

  const readOnlyOverwrites = buildPublicReadOnlyOverwrites(guild, botId, staffIds, mutedId);
  const verifyChannelOverwrites = buildVerifyChannelOverwrites(guild, botId, staffIds, mutedId);
  const verifiedChatOverwrites = buildVerifiedOnlyOverwrites(
    guild,
    botId,
    staffIds,
    verifiedAccessIds,
    mutedId,
    false,
  );
  const verifiedReadOnlyOverwrites = buildVerifiedOnlyOverwrites(
    guild,
    botId,
    staffIds,
    verifiedAccessIds,
    mutedId,
    true,
  );
  const publicChatOverwrites = buildPublicChatOverwrites(guild, botId, staffIds, mutedId);
  const staffOnlyOverwrites = buildStaffOnlyOverwrites(guild, botId, staffIds);
  void publicChatOverwrites;

  // 2. Discover or create required Categories & Channels
  const startHereCat = await findOrCreateCategory(
    guild,
    '📌 01 · START HERE',
    ['start here'],
    readOnlyOverwrites,
    counters,
  );
  const platformCat = await findOrCreateCategory(
    guild,
    '⚡ 02 · ZEROAUTH PLATFORM',
    ['zeroauth platform', 'platform'],
    verifiedChatOverwrites,
    counters,
  );
  const communityEventsCat = await findOrCreateCategory(
    guild,
    '🎉 03 · COMMUNITY & EVENTS',
    ['community & events', 'community', 'events'],
    verifiedReadOnlyOverwrites,
    counters,
  );
  const supportCat = await findOrCreateCategory(
    guild,
    '🎫 05 · SUPPORT',
    ['support'],
    readOnlyOverwrites,
    counters,
  );
  const telemetryCat = await findOrCreateCategory(
    guild,
    '🛡️ 07 · STAFF & TELEMETRY',
    ['staff & telemetry', 'staff', 'logs'],
    staffOnlyOverwrites,
    counters,
  );

  nextCfg.channels.supportCategoryId = supportCat.id;

  const memberWelcomeCh = await findOrCreateTextChannel({
    guild,
    name: 'welcome',
    parent: startHereCat,
    topic: 'Dedicated new member welcome arrivals & onboarding lounge.',
    overwrites: readOnlyOverwrites,
    counters,
  });
  const welcomeCh = await findOrCreateTextChannel({
    guild,
    name: 'rules-and-roles',
    aliases: ['welcome-and-rules', 'rules'],
    parent: startHereCat,
    topic: 'Official community rules, anti-scam notice, channel guide, and notification ping roles.',
    overwrites: readOnlyOverwrites,
    counters,
  });
  const websiteLinksCh = await findOrCreateTextChannel({
    guild,
    name: 'website-and-links',
    aliases: ['website-links', 'official-links', 'links'],
    parent: startHereCat,
    topic: 'Official ZeroAuth websites: Console (zeroauth.dpdns.org), Docs, Checkpoint Portal, Status, Privacy & Terms.',
    overwrites: readOnlyOverwrites,
    counters,
  });
  const verifyCh = await findOrCreateTextChannel({
    guild,
    name: 'verify',
    parent: startHereCat,
    topic: 'Install ZeroAuth Bot (Add to My Apps) and run /verify ZA-XXXXXX or /redeem. User messages are auto-purged.',
    overwrites: verifyChannelOverwrites,
    counters,
  });
  const announcementsCh = await findOrCreateTextChannel({
    guild,
    name: 'announcements',
    parent: startHereCat,
    topic: 'Major ZeroAuth releases, loader hardening updates, and platform notices.',
    overwrites: readOnlyOverwrites,
    counters,
    preferAnnouncement: true,
  });
  const statusCh = await findOrCreateTextChannel({
    guild,
    name: 'status-and-uptime',
    parent: startHereCat,
    topic: 'Live status notices for API Gateway, Script Loaders, Checkpoints, and ZeroLua.',
    overwrites: readOnlyOverwrites,
    counters,
  });
  const changelogsCh = await findOrCreateTextChannel({
    guild,
    name: 'changelogs',
    parent: startHereCat,
    topic: 'Versioned changelogs for loaders, dashboard UI, and Discord bot commands.',
    overwrites: readOnlyOverwrites,
    counters,
  });

  const quickstartCh = await findOrCreateTextChannel({
    guild,
    name: 'quickstart-and-docs',
    parent: platformCat,
    topic: 'Quickstart guides for ZeroLua VM Studio, Loaders, Checkpoints, and Bot Setup.',
    overwrites: verifiedReadOnlyOverwrites,
    counters,
  });
  const botCommandsCh = await findOrCreateTextChannel({
    guild,
    name: 'bot-commands',
    parent: platformCat,
    topic: 'Run /verify, /redeem, /getscript, /resethwid, /mykey, /scripts, /syncroles, and /help here.',
    overwrites: verifiedChatOverwrites,
    counters,
  });

  const scriptsCh = await findOrCreateTextChannel({
    guild,
    name: 'script-catalog',
    parent: communityEventsCat,
    topic: 'Live showcase of supported ZeroAuth Roblox Luau scripts and role sync.',
    overwrites: verifiedReadOnlyOverwrites,
    counters,
  });
  const giveawaysCh = await findOrCreateTextChannel({
    guild,
    name: 'giveaways-and-drops',
    parent: communityEventsCat,
    topic: 'Official ZeroAuth Community Bot license key flash drops and timed giveaways.',
    overwrites: verifiedReadOnlyOverwrites,
    counters,
  });

  // Gate common community chat channels behind @Verified Dev so newcomers only see verification channels first
  for (const ch of guild.channels.cache.values()) {
    if (
      !ch.isThread() &&
      ch.isTextBased() &&
      !ch.isVoiceBased() &&
      /^(general|chat|luau-and-loaders|zerolua-obfuscation|key-systems)$/i.test(
        ch.name.trim(),
      )
    ) {
      await ch.permissionOverwrites.set(verifiedChatOverwrites).catch(() => undefined);
    }
  }

  const openTicketCh = await findOrCreateTextChannel({
    guild,
    name: 'open-ticket',
    parent: supportCat,
    topic: 'Open a private support ticket with ZeroAuth Staff.',
    overwrites: readOnlyOverwrites,
    counters,
  });

  const staffChatCh = await findOrCreateTextChannel({
    guild,
    name: 'staff-chat',
    parent: telemetryCat,
    topic: 'Internal coordination channel for ZeroAuth Staff.',
    overwrites: staffOnlyOverwrites,
    counters,
  });
  const modLogsCh = await findOrCreateTextChannel({
    guild,
    name: 'mod-logs',
    parent: telemetryCat,
    topic: 'Member joins, leaves, deleted messages, and moderation actions.',
    overwrites: staffOnlyOverwrites,
    counters,
  });
  const auditLogsCh = await findOrCreateTextChannel({
    guild,
    name: 'zeroauth-audit-logs',
    parent: telemetryCat,
    topic: 'Audit feed for official system setup, /verify pairings, tickets, and transcripts.',
    overwrites: staffOnlyOverwrites,
    counters,
  });
  const securityAlertsCh = await findOrCreateTextChannel({
    guild,
    name: 'security-alerts',
    parent: telemetryCat,
    topic: 'AutoMod triggers, bans, and security alerts.',
    overwrites: staffOnlyOverwrites,
    counters,
  });

  nextCfg.channels.memberWelcomeChannelId = memberWelcomeCh.id;
  nextCfg.channels.welcomeChannelId = welcomeCh.id;
  nextCfg.channels.websiteLinksChannelId = websiteLinksCh.id;
  nextCfg.channels.verifyChannelId = verifyCh.id;
  nextCfg.channels.announcementsChannelId = announcementsCh.id;
  nextCfg.channels.statusChannelId = statusCh.id;
  nextCfg.channels.changelogsChannelId = changelogsCh.id;
  nextCfg.channels.quickstartChannelId = quickstartCh.id;
  nextCfg.channels.scriptsChannelId = scriptsCh.id;
  nextCfg.channels.giveawaysChannelId = giveawaysCh.id;
  nextCfg.channels.botCommandsChannelId = botCommandsCh.id;
  nextCfg.channels.openTicketChannelId = openTicketCh.id;
  nextCfg.channels.staffChatChannelId = staffChatCh.id;
  nextCfg.channels.modLogsChannelId = modLogsCh.id;
  nextCfg.channels.auditLogsChannelId = auditLogsCh.id;
  nextCfg.channels.securityAlertsChannelId = securityAlertsCh.id;

  // 3. Post / Refresh Official Interactive Panels
  const clientId = getBotConfig().discordClientId || botId;
  const memberWelcomePanel = buildOfficialMemberWelcomeBannerPanel(guild, nextCfg);
  nextCfg.panels.memberWelcomeMessageId = await upsertPanelMessage({
    channel: memberWelcomeCh,
    previousMessageId: nextCfg.panels.memberWelcomeMessageId,
    embed: memberWelcomePanel.embed,
    components: memberWelcomePanel.components,
    withBanner: true,
  });

  const welcomePanel = buildOfficialWelcomePanel(guild, nextCfg);
  nextCfg.panels.welcomeMessageId = await upsertPanelMessage({
    channel: welcomeCh,
    previousMessageId: nextCfg.panels.welcomeMessageId,
    embed: welcomePanel.embed,
    components: welcomePanel.components,
    withBanner: true,
  });

  const websiteLinksPanel = buildOfficialWebsiteLinksPanel(nextCfg);
  nextCfg.panels.websiteLinksMessageId = await upsertPanelMessage({
    channel: websiteLinksCh,
    previousMessageId: nextCfg.panels.websiteLinksMessageId,
    embed: websiteLinksPanel.embed,
    components: websiteLinksPanel.components,
    withOrb: true,
  });

  const verifyPanel = buildOfficialVerifyPanel(clientId, nextCfg);
  nextCfg.panels.verifyMessageId = await upsertPanelMessage({
    channel: verifyCh,
    previousMessageId: nextCfg.panels.verifyMessageId,
    embed: verifyPanel.embed,
    components: verifyPanel.components,
  });
  await purgeVerifyChannelMessages(verifyCh, guild.client.user?.id);

  const ticketPanel = buildOfficialTicketLauncherPanel(nextCfg);
  nextCfg.panels.ticketMessageId = await upsertPanelMessage({
    channel: openTicketCh,
    previousMessageId: nextCfg.panels.ticketMessageId,
    embed: ticketPanel.embed,
    components: ticketPanel.components,
    withBanner: true,
  });

  // 4. Configure AutoMod Rules
  const autoModCreated = await ensureOfficialAutoMod(guild, staffIds, [
    websiteLinksCh.id,
    staffChatCh.id,
    modLogsCh.id,
    auditLogsCh.id,
    securityAlertsCh.id,
  ]);

  guildSystemsCache.set(guild.id, nextCfg);
  await persistOfficialSystems();

  // 5. Log completion to #zeroauth-audit-logs
  const auditEmbed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH AUDIT • OFFICIAL SERVER BUILT' })
    .setTitle('⚡ Official ZeroAuth Systems Activated')
    .setDescription(
      `Provisioned & synced by <@${actorUserId}>. Dedicated channels for Member Welcome, Rules & Ping Roles, Official Website Links, Verify Portal, Script Catalog, Giveaways, Support Tickets, and Security Logs are live.`,
    )
    .addFields(
      { name: '👋 Welcome Lounge', value: `<#${memberWelcomeCh.id}>`, inline: true },
      { name: '📜 Rules & Ping Roles', value: `<#${welcomeCh.id}>`, inline: true },
      { name: '🌐 Website & Links', value: `<#${websiteLinksCh.id}>`, inline: true },
      { name: '🔐 Verify Portal', value: `<#${verifyCh.id}>`, inline: true },
      { name: '📦 Script Catalog', value: `<#${scriptsCh.id}>`, inline: true },
      { name: '🎁 Giveaways & Drops', value: `<#${giveawaysCh.id}>`, inline: true },
      { name: '🎫 Ticket Launcher', value: `<#${openTicketCh.id}>`, inline: true },
      { name: '📋 Mod Logs', value: `<#${modLogsCh.id}>`, inline: true },
      { name: '🚨 Security Alerts', value: `<#${securityAlertsCh.id}>`, inline: true },
      { name: '🤖 Commands Channel', value: `<#${botCommandsCh.id}>`, inline: true },
    )
    .setTimestamp();

  await sendToConfiguredChannel(guild, auditLogsCh.id, auditEmbed);

  const notes: string[] = [];
  if (!me.permissions.has(PermissionFlagsBits.ManageGuild)) {
    notes.push('Grant `Manage Server` if you also want the bot to create AutoMod rules automatically.');
  }

  return {
    config: nextCfg,
    ...counters,
    autoModCreated,
    notes,
  };
}

export function buildOfficialSetupSummaryEmbed(
  guild: Guild,
  result: OfficialSetupResult,
): EmbedBuilder {
  const ch = result.config.channels;
  return new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH OFFICIAL • SERVER BUILD COMPLETE' })
    .setTitle(`⚡ ${guild.name} Official Systems Ready`)
    .setDescription(
      'All official ZeroAuth systems have been built with dedicated channels for Member Welcome, Rules & Ping Roles, Official Website Links, Support Bot, and Community Bot.',
    )
    .addFields(
      {
        name: '🎭 Roles',
        value: `Created: **${result.rolesCreated}** · Linked: **${result.rolesLinked}**`,
        inline: true,
      },
      {
        name: '💬 Channels & Categories',
        value: `Created: **${result.channelsCreated}** · Linked: **${result.channelsLinked}**`,
        inline: true,
      },
      {
        name: '🛡️ AutoMod Rules Added',
        value: `**${result.autoModCreated}**`,
        inline: true,
      },
      {
        name: '📡 Dedicated Channels',
        value: [
          `• **Member Join Welcomes:** ${ch.memberWelcomeChannelId ? `<#${ch.memberWelcomeChannelId}>` : '`N/A`'}`,
          `• **Rules & Ping Roles Panel:** ${ch.welcomeChannelId ? `<#${ch.welcomeChannelId}>` : '`N/A`'}`,
          `• **Official Website & Links:** ${ch.websiteLinksChannelId ? `<#${ch.websiteLinksChannelId}>` : '`N/A`'}`,
          `• **Verify & Redeem Portal (Support):** ${ch.verifyChannelId ? `<#${ch.verifyChannelId}>` : '`N/A`'}`,
          `• **Script Catalog & Giveaways (Community):** ${ch.scriptsChannelId ? `<#${ch.scriptsChannelId}>` : '`N/A`'} · ${ch.giveawaysChannelId ? `<#${ch.giveawaysChannelId}>` : '`N/A`'}`,
          `• **Support Ticket Launcher:** ${ch.openTicketChannelId ? `<#${ch.openTicketChannelId}>` : '`N/A`'}`,
          `• **Audit / Mod / Security Logs:** ${ch.auditLogsChannelId ? `<#${ch.auditLogsChannelId}>` : '`N/A`'} · ${ch.modLogsChannelId ? `<#${ch.modLogsChannelId}>` : '`N/A`'} · ${ch.securityAlertsChannelId ? `<#${ch.securityAlertsChannelId}>` : '`N/A`'}`,
        ].join('\n'),
        inline: false,
      },
      {
        name: '⌨️ Official `.` Prefix Commands',
        value:
          '`.buildserver` · `.setup` · `.audit` · `.botstatus` · `.ticketpanel` · `.welcomepanel` · `.claim` · `.close` · `.add` · `.remove` · `.warn` · `.timeout` · `.kick` · `.ban` · `.purge` · `.lock` · `.announce` · `.changelog` · `.statuspost` · `.scriptspanel` · `.drop` · `.giveaway` · `.scripts` · `.syncroles` · `.quarantine` · `.help`',
        inline: false,
      },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Official Server Systems • Permanent' })
    .setTimestamp();
}

export async function executeOfficialSetupSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const usedCommand = interaction.commandName === 'buildserver' ? '/buildserver' : '/officialsetup';
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('❌ Official Server Required')
          .setDescription(`Run \`${usedCommand}\` inside the official ZeroAuth Discord server.`)
          .setTimestamp(),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!isStrictOfficialGuild(interaction.guildId)) {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🌐 Official Server Only')
          .setDescription(
            'Official server build/setup commands (`/buildserver`, `/officialsetup`, `.buildserver`, `.setup`) only run inside the configured official ZeroAuth server.',
          )
          .setTimestamp(),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!(await isServerOwnerInteraction(interaction))) {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('👑 Server Owner Only')
          .setDescription(`Only the **Discord Server Owner** can run \`${usedCommand}\`.`)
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
            title: '⚙️ Building ZeroAuth Official Server...',
            subtitle:
              'Provisioning roles, security logs, welcome lounge, rules & roles, website links, verify portal, ticket launcher, and AutoMod...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const guild =
      interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
    const result = await runOfficialServerSetup(guild, interaction.user.id);
    await interaction.editReply({
      embeds: [buildOfficialSetupSummaryEmbed(guild, result)],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Official server build failed.',
    );
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Official Server Build Failed')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

export async function executeBuildServerSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await executeOfficialSetupSlashCommand(interaction);
}

export async function buildOfficialSystemAuditEmbed(
  guild: Guild,
  limit = 5,
): Promise<EmbedBuilder> {
  await loadOfficialSystems();
  const sysCfg = guildSystemsCache.get(guild.id);
  const ch = sysCfg?.channels;
  const roles = sysCfg?.roles;

  const channelSummary = ch
    ? [
        `• **Welcome:** ${ch.memberWelcomeChannelId ? `<#${ch.memberWelcomeChannelId}>` : '`Not Set`'}`,
        `• **Rules & Roles:** ${ch.welcomeChannelId ? `<#${ch.welcomeChannelId}>` : '`Not Set`'}`,
        `• **Website & Links:** ${ch.websiteLinksChannelId ? `<#${ch.websiteLinksChannelId}>` : '`Not Set`'}`,
        `• **Verify Portal:** ${ch.verifyChannelId ? `<#${ch.verifyChannelId}>` : '`Not Set`'}`,
        `• **Script Catalog:** ${ch.scriptsChannelId ? `<#${ch.scriptsChannelId}>` : '`Not Set`'}`,
        `• **Giveaways:** ${ch.giveawaysChannelId ? `<#${ch.giveawaysChannelId}>` : '`Not Set`'}`,
        `• **Tickets:** ${ch.openTicketChannelId ? `<#${ch.openTicketChannelId}>` : '`Not Set`'}`,
        `• **Audit Logs:** ${ch.auditLogsChannelId ? `<#${ch.auditLogsChannelId}>` : '`Not Set`'}`,
        `• **Mod Logs:** ${ch.modLogsChannelId ? `<#${ch.modLogsChannelId}>` : '`Not Set`'}`,
        `• **Security Alerts:** ${ch.securityAlertsChannelId ? `<#${ch.securityAlertsChannelId}>` : '`Not Set`'}`,
      ].join('\n')
    : 'No channels configured. Run `/buildserver`, `.buildserver`, or `.setup`.';

  const roleSummary = roles
    ? [
        `• **Verified:** ${roles.verifiedDevRoleId ? `<@&${roles.verifiedDevRoleId}>` : '`Not Set`'}`,
        `• **Script User:** ${roles.scriptBuyerRoleId ? `<@&${roles.scriptBuyerRoleId}>` : '`Not Set`'}`,
        `• **Support Staff:** ${roles.supportRoleId ? `<@&${roles.supportRoleId}>` : '`Not Set`'}`,
        `• **Moderator:** ${roles.moderatorRoleId ? `<@&${roles.moderatorRoleId}>` : '`Not Set`'}`,
        `• **Core Dev:** ${roles.coreDevRoleId ? `<@&${roles.coreDevRoleId}>` : '`Not Set`'}`,
        `• **Founder:** ${roles.founderRoleId ? `<@&${roles.founderRoleId}>` : '`Not Set`'}`,
      ].join('\n')
    : 'No roles mapped.';

  const activeTickets = Array.from(openTicketsCache.values()).filter((t) => t.guildId === guild.id).length;
  const lifetimeTickets = sysCfg?.ticketCounter ?? 0;

  let recentAuditLines = 'No audit log channel available.';
  if (ch?.auditLogsChannelId) {
    const auditCh = await resolveTextChannel(guild, ch.auditLogsChannelId);
    if (auditCh) {
      const msgs = await auditCh.messages.fetch({ limit: Math.min(10, Math.max(1, limit)) }).catch(() => null);
      if (msgs && msgs.size > 0) {
        recentAuditLines = msgs
          .map((m) => {
            const timeUnix = Math.floor(m.createdTimestamp / 1000);
            const title = m.embeds[0]?.title || m.embeds[0]?.author?.name || 'Audit Action';
            const author = m.author.bot ? `[${m.author.username}]` : `<@${m.author.id}>`;
            return `• <t:${timeUnix}:R> **${title}** by ${author}`;
          })
          .join('\n');
      } else {
        recentAuditLines = 'No audit logs recorded yet.';
      }
    }
  }

  const setupInfo = sysCfg?.setupCompletedAt
    ? `Configured <t:${Math.floor(new Date(sysCfg.setupCompletedAt).getTime() / 1000)}:R>${sysCfg.setupByUserId ? ` by <@${sysCfg.setupByUserId}>` : ''}`
    : 'Initial setup pending';

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH OFFICIAL • SYSTEM AUDIT' })
    .setTitle(`🛡️ ${guild.name} Official Architecture Audit`)
    .setDescription(`Live audit of all configured channels, role bindings, support ticket workflows, and recent system updates.\n_${setupInfo}_`)
    .addFields(
      { name: '📡 Dedicated Channels', value: channelSummary, inline: true },
      { name: '🎭 Role Bindings', value: roleSummary, inline: true },
      {
        name: '🎫 Support Tickets',
        value: `• Active Open: **${activeTickets}**\n• Lifetime Counter: **#${lifetimeTickets}**`,
        inline: false,
      },
      {
        name: '📜 Recent Audit Log Activity',
        value: recentAuditLines.slice(0, 1024),
        inline: false,
      },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Support Bot • Live Architecture Audit' })
    .setTimestamp();
}

export async function executeOfficialAuditSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: 'This command can only be used inside the official ZeroAuth server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await loadOfficialSystems();
  const guild = interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  const isStaff = await isOfficialStaffMember(guild, interaction.user.id, member);
  const isOwner = interaction.user.id === guild.ownerId;
  if (!isStaff && !isOwner) {
    await interaction.reply({
      content: '🛡️ Only Official Staff or the Server Owner can view the ZeroAuth system audit.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const embed = await buildOfficialSystemAuditEmbed(
    guild,
    interaction.options.getInteger('limit') ?? 5,
  );
  await interaction.editReply({
    embeds: [embed],
    files: [createAnimatedOrbAttachment()],
  });
}

export async function executeOfficialBotStatusSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: 'This command can only be used inside the official ZeroAuth server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const guild = interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  const isStaff = await isOfficialStaffMember(guild, interaction.user.id, member);
  const isOwner = interaction.user.id === guild.ownerId;
  if (!isStaff && !isOwner) {
    await interaction.reply({
      content: '🛡️ Only Official Staff or the Server Owner can inspect bot telemetry.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const t0 = Date.now();
    const status = await zeroAuthClient.getStatus(true, {
      actorDiscordId: interaction.user.id,
      callerDiscordId: interaction.user.id,
      guildId: guild.id,
      guildOwnerId: guild.ownerId,
      ownerDiscordUserId: guild.ownerId,
    });
    const apiLatencyMs = Date.now() - t0;
    const wsPing = interaction.client.ws.ping;
    const embed = buildBotStatusEmbed(status, {
      apiLatencyMs,
      gatewayPingMs: wsPing >= 0 ? wsPing : undefined,
      uptimeMs: Math.round(process.uptime() * 1000),
    });
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedBannerAttachment()],
    });
  } catch (error) {
    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Unable to query bot status.',
    );
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Status Telemetry Error')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

export async function executeOfficialTicketSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: 'This command can only be used inside the official ZeroAuth server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const sub = interaction.options.getSubcommand(true);
  const guild = interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  const isStaff = await isOfficialStaffMember(guild, interaction.user.id, member);

  if (sub === 'panel') {
    if (!isStaff && interaction.user.id !== guild.ownerId) {
      await interaction.reply({
        content: '🛡️ Only Official Staff or the Server Owner can deploy the ticket panel.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const targetChannel =
      (interaction.options.getChannel('channel') as TextChannel | null) ??
      (interaction.channel as TextChannel);
    const sysCfg = guildSystemsCache.get(guild.id);
    if (!sysCfg) {
      await interaction.editReply({
        content: 'Run `/officialsetup` (or `.setup`) first to initialize official systems.',
      });
      return;
    }
    const panel = buildOfficialTicketLauncherPanel(sysCfg);
    sysCfg.panels.ticketMessageId = await upsertPanelMessage({
      channel: targetChannel,
      previousMessageId: null,
      embed: panel.embed,
      components: panel.components,
      withBanner: true,
    });
    await persistOfficialSystems();
    await interaction.editReply({
      content: `✅ Ticket launcher panel deployed in <#${targetChannel.id}>.`,
    });
    return;
  }

  const textCh = interaction.channel as TextChannel;
  const ticket = openTicketsCache.get(interaction.channelId);

  if (!ticket) {
    await interaction.reply({
      content: '❌ This command can only be used inside an active support ticket channel.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (sub === 'claim') {
    if (!isStaff) {
      await interaction.reply({
        content: '🛡️ Only Official Staff can claim support tickets.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await claimOfficialTicket(interaction.channelId, interaction.user.id);
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.PURPLE)
          .setTitle('🙋 Ticket Claimed')
          .setDescription(`<@${interaction.user.id}> has claimed this support ticket.`)
          .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
          .setTimestamp(),
      ],
      files: [createAnimatedOrbAttachment()],
    });
    return;
  }

  if (sub === 'close') {
    if (!isStaff && ticket.openerId !== interaction.user.id) {
      await interaction.reply({
        content: '🛡️ Only the ticket opener or Staff can close this ticket.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content: '🔒 Closing ticket and generating transcript...',
      flags: MessageFlags.Ephemeral,
    });
    await closeTicketChannel({
      guild,
      channel: textCh,
      ticket,
      actor: interaction.user,
    });
    return;
  }

  if (sub === 'add' || sub === 'remove') {
    if (!isStaff && ticket.openerId !== interaction.user.id) {
      await interaction.reply({
        content: '🛡️ Only the ticket opener or Staff can manage participants.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const targetUser = interaction.options.getUser('user', true);
    if (sub === 'remove' && targetUser.id === ticket.openerId) {
      await interaction.reply({
        content: '❌ You cannot remove the ticket opener from their own ticket.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember) {
      await interaction.reply({
        content: '❌ User not found in this server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'add') {
      await textCh.permissionOverwrites.edit(targetMember.id, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
        AttachFiles: true,
        EmbedLinks: true,
      });
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.EMERALD)
            .setTitle('✅ Participant Added')
            .setDescription(`<@${targetMember.id}> was added to this ticket by <@${interaction.user.id}>.`)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
    } else {
      await textCh.permissionOverwrites.delete(targetMember.id).catch(() => undefined);
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.AMBER)
            .setTitle('🧹 Participant Removed')
            .setDescription(`<@${targetMember.id}> was removed from this ticket by <@${interaction.user.id}>.`)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      });
    }
    return;
  }
}

export async function executeOfficialWelcomePanelSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: 'This command can only be used inside the official ZeroAuth server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const guild = interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  const isStaff = await isOfficialStaffMember(guild, interaction.user.id, member);
  const isOwner = interaction.user.id === guild.ownerId;
  if (!isStaff && !isOwner) {
    await interaction.reply({
      content: '🛡️ Only Official Staff or the Server Owner can refresh official panels.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const sysCfg = guildSystemsCache.get(guild.id);
  if (!sysCfg) {
    await interaction.editReply({
      content: 'Run `/buildserver` (or `/officialsetup` / `.setup`) first to initialize official systems.',
    });
    return;
  }

  const memberWelcomeCh = await resolveTextChannel(guild, sysCfg.channels.memberWelcomeChannelId);
  const welcomeCh = await resolveTextChannel(guild, sysCfg.channels.welcomeChannelId);
  const websiteLinksCh = await resolveTextChannel(guild, sysCfg.channels.websiteLinksChannelId);
  const verifyCh = await resolveTextChannel(guild, sysCfg.channels.verifyChannelId);
  const clientId = getBotConfig().discordClientId || guild.client.user?.id || '';

  if (memberWelcomeCh) {
    const mwPanel = buildOfficialMemberWelcomeBannerPanel(guild, sysCfg);
    sysCfg.panels.memberWelcomeMessageId = await upsertPanelMessage({
      channel: memberWelcomeCh,
      previousMessageId: sysCfg.panels.memberWelcomeMessageId,
      embed: mwPanel.embed,
      components: mwPanel.components,
      withBanner: true,
    });
  }
  if (welcomeCh) {
    const wPanel = buildOfficialWelcomePanel(guild, sysCfg);
    sysCfg.panels.welcomeMessageId = await upsertPanelMessage({
      channel: welcomeCh,
      previousMessageId: sysCfg.panels.welcomeMessageId,
      embed: wPanel.embed,
      components: wPanel.components,
      withBanner: true,
    });
  }
  if (websiteLinksCh) {
    const lPanel = buildOfficialWebsiteLinksPanel(sysCfg);
    sysCfg.panels.websiteLinksMessageId = await upsertPanelMessage({
      channel: websiteLinksCh,
      previousMessageId: sysCfg.panels.websiteLinksMessageId,
      embed: lPanel.embed,
      components: lPanel.components,
      withOrb: true,
    });
  }
  if (verifyCh && clientId) {
    const vPanel = buildOfficialVerifyPanel(clientId, sysCfg);
    sysCfg.panels.verifyMessageId = await upsertPanelMessage({
      channel: verifyCh,
      previousMessageId: sysCfg.panels.verifyMessageId,
      embed: vPanel.embed,
      components: vPanel.components,
      withOrb: true,
    });
  }
  await persistOfficialSystems();

  await interaction.editReply({
    content: '✅ Welcome Banner, Rules & Ping-Roles, Website Links, and Verify portals refreshed.',
  });
}

export function buildTicketTranscriptText(params: {
  guildName: string;
  ticket: OfficialTicketRecord;
  closedByTag: string;
  messages: Array<{
    authorTag: string;
    authorId: string;
    createdAt: Date;
    content: string;
    attachments: string[];
  }>;
}): string {
  const { guildName, ticket, closedByTag, messages } = params;
  const catMeta = TICKET_CATEGORIES[ticket.category] ?? TICKET_CATEGORIES.general;
  const header = [
    '============================================================',
    `ZEROAUTH OFFICIAL SUPPORT TRANSCRIPT — #${String(ticket.ticketNumber).padStart(4, '0')}`,
    '============================================================',
    `Server      : ${guildName}`,
    `Category    : ${catMeta.label}`,
    `Subject     : ${redactSensitiveText(ticket.subject)}`,
    `Opened By   : ${ticket.openerId}`,
    `Claimed By  : ${ticket.claimedById || 'Unclaimed'}`,
    `Closed By   : ${closedByTag}`,
    `Created At  : ${ticket.createdAt}`,
    `Closed At   : ${new Date().toISOString()}`,
    '------------------------------------------------------------',
    '',
  ];

  const lines = messages.map((m) => {
    const stamp = m.createdAt.toISOString();
    const body = redactSensitiveText(m.content || '(embed / no text)').replace(/\r?\n/g, '\n  ');
    const att =
      m.attachments.length > 0 ? `\n  [Attachments: ${m.attachments.join(', ')}]` : '';
    return `[${stamp}] ${m.authorTag} (${m.authorId}):\n  ${body}${att}`;
  });

  return [...header, ...(lines.length > 0 ? lines : ['(No messages recorded)'])].join('\n');
}

export async function closeTicketChannel(params: {
  guild: Guild;
  channel: TextChannel;
  ticket: OfficialTicketRecord;
  actor: User;
}): Promise<void> {
  const { guild, channel, ticket, actor } = params;

  const fetchedMessages = await channel.messages
    .fetch({ limit: 100 })
    .catch(() => null);
  const chronological = fetchedMessages
    ? Array.from(fetchedMessages.values())
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map((m) => ({
          authorTag: m.author.tag,
          authorId: m.author.id,
          createdAt: m.createdAt,
          content: m.content,
          attachments: Array.from(m.attachments.values()).map((a) => a.url),
        }))
    : [];

  const transcript = buildTicketTranscriptText({
    guildName: guild.name,
    ticket,
    closedByTag: `${actor.tag} (${actor.id})`,
    messages: chronological,
  });

  const filename = `ticket-${String(ticket.ticketNumber).padStart(4, '0')}-transcript.txt`;
  const transcriptAttachment = new AttachmentBuilder(
    Buffer.from(transcript, 'utf8'),
    { name: filename },
  );

  const sysCfg = guildSystemsCache.get(guild.id);
  const logChannelId =
    sysCfg?.channels.auditLogsChannelId || sysCfg?.channels.modLogsChannelId;
  const logChannel = await resolveTextChannel(guild, logChannelId);

  const catMeta = TICKET_CATEGORIES[ticket.category] ?? TICKET_CATEGORIES.general;
  const logEmbed = new EmbedBuilder()
    .setColor(EMBED_COLORS.AMBER)
    .setAuthor({ name: 'ZEROAUTH SUPPORT • TICKET CLOSED' })
    .setTitle(`🔒 Ticket #${String(ticket.ticketNumber).padStart(4, '0')} Archived`)
    .addFields(
      { name: 'Category', value: `${catMeta.emoji} ${catMeta.label}`, inline: true },
      { name: 'Opened By', value: `<@${ticket.openerId}>`, inline: true },
      { name: 'Closed By', value: `<@${actor.id}>`, inline: true },
      { name: 'Subject', value: redactSensitiveText(ticket.subject), inline: false },
    )
    .setTimestamp();

  if (logChannel) {
    await logChannel
      .send({ embeds: [logEmbed], files: [transcriptAttachment] })
      .catch(() => undefined);
  }

  // Best-effort DM transcript + 1-5 star rating prompt to ticket opener
  const openerUser = await guild.client.users
    .fetch(ticket.openerId)
    .catch(() => null);
  if (openerUser) {
    const dmAttachment = new AttachmentBuilder(Buffer.from(transcript, 'utf8'), {
      name: filename,
    });
    const staffRef = ticket.claimedById || 'none';
    const ratingRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      [1, 2, 3, 4, 5].map((score) =>
        new ButtonBuilder()
          .setCustomId(
            `extra_ticket_rate:${guild.id}:${ticket.ticketNumber}:${staffRef}:${score}`,
          )
          .setLabel(`${score} ⭐`)
          .setStyle(score >= 4 ? ButtonStyle.Success : ButtonStyle.Secondary),
      ),
    );

    await openerUser
      .send({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.PURPLE)
            .setTitle(`🎫 Your Ticket #${String(ticket.ticketNumber).padStart(4, '0')} Was Closed`)
            .setDescription(
              `Your support ticket in **${guild.name}** (**${catMeta.label}**) has been closed by <@${actor.id}>. Your chat transcript is attached below.\n\n**How was your support experience?** Tap a rating below:`,
            )
            .setTimestamp(),
        ],
        components: [ratingRow],
        files: [dmAttachment],
      })
      .catch(() => undefined);
  }

  openTicketsCache.delete(channel.id);
  await persistOfficialSystems();

  await channel
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🔒 Closing Ticket...')
          .setDescription(
            `Transcript saved by <@${actor.id}>. This channel will be deleted in **4 seconds**.`,
          )
          .setTimestamp(),
      ],
    })
    .catch(() => undefined);

  setTimeout(() => {
    void channel.delete(`ZeroAuth ticket closed by ${actor.tag}`).catch(() => undefined);
  }, 4000);
}

export function parseTargetUserId(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^<@!?(\d{17,20})>$/, '$1').trim();
  return isValidSnowflake(cleaned) ? cleaned : null;
}

export async function handleOfficialPrefixMessage(
  message: Message,
): Promise<boolean> {
  if (message.author.bot || message.webhookId || !message.inGuild() || !message.guildId) {
    return false;
  }
  if (!isStrictOfficialGuild(message.guildId)) {
    return false;
  }

  const parsed = parseOfficialPrefixCommand(message.content);
  if (!parsed) {
    return false;
  }

  // Always auto-delete valid `.` prefix command triggers and suppress mod-log noise
  await deletePrefixTriggerMessage(message);

  const textCh = message.channel as TextChannel;
  const actorMention = `<@${message.author.id}>`;

  try {
    globalRateLimiter.assertUserInteraction(message.author.id);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Rate limit active.';
    await textCh.send({ content: `${actorMention} 🚦 ${msg}` }).catch(() => undefined);
    return true;
  }

  await loadOfficialSystems();
  const guild = message.guild;
  const member =
    message.member ?? (await guild.members.fetch(message.author.id).catch(() => null));
  const isOwner = message.author.id === guild.ownerId;
  const isStaff = await isOfficialStaffMember(guild, message.author.id, member);

  switch (parsed.command) {
    case 'buildserver':
    case 'build':
    case 'setup':
    case 'setupofficial':
    case 'official': {
      if (!isOwner) {
        await textCh
          .send({
            content: actorMention,
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.CRIMSON)
                .setTitle('👑 Server Owner Only')
                .setDescription(
                  'Only the **Official Server Owner** can run `.buildserver` or `.setup`.',
                )
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => undefined);
        return true;
      }

      const working = await textCh
        .send({
          embeds: [
            buildAnimatedCommandStageEmbed({
              title: '⚙️ Initializing ZeroAuth Official Auto-Setup...',
              subtitle:
                'Provisioning official roles, Welcome & Verify portals, Ticket launcher, and Security Logs...',
              step: 1,
            }),
          ],
          files: [createAnimatedOrbAttachment()],
        })
        .catch(() => null);

      try {
        const result = await runOfficialServerSetup(guild, message.author.id);
        if (working && working.editable) {
          await working
            .edit({
              embeds: [
                buildAnimatedCommandStageEmbed({
                  title: '✨ Finalizing Official Panels & AutoMod...',
                  subtitle:
                    'Syncing portal permissions, autonomous protection rules, and role matrices...',
                  step: 2,
                }),
              ],
            })
            .catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 450));
          await working
            .edit({
              embeds: [buildOfficialSetupSummaryEmbed(guild, result)],
            })
            .catch(() => undefined);
        } else {
          await textCh
            .send({
              embeds: [buildOfficialSetupSummaryEmbed(guild, result)],
              files: [createAnimatedOrbAttachment()],
            })
            .catch(() => undefined);
        }
      } catch (error) {
        const errMsg = redactSensitiveText(
          error instanceof Error ? error.message : 'Official setup failed.',
        );
        const errEmbed = new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Official Setup Error')
          .setDescription(errMsg)
          .setTimestamp();
        if (working && working.editable) {
          await working.edit({ embeds: [errEmbed], attachments: [], files: [] }).catch(() => undefined);
        } else {
          await textCh.send({ embeds: [errEmbed] }).catch(() => undefined);
        }
      }
      return true;
    }

    case 'ticketpanel': {
      if (!isStaff) {
        await textCh
          .send({
            content: actorMention,
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.CRIMSON)
                .setTitle('🛡️ Staff Only')
                .setDescription('Only Official Server Staff or the Owner can run `.ticketpanel`.')
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => undefined);
        return true;
      }
      const sysCfg = guildSystemsCache.get(guild.id);
      if (!sysCfg) {
        await textCh
          .send(`${actorMention} Run \`.setup\` first to initialize official server systems.`)
          .catch(() => undefined);
        return true;
      }
      const useHere = parsed.args[0]?.toLowerCase() === 'here';
      const targetChannel = useHere
        ? textCh
        : (await resolveTextChannel(guild, sysCfg.channels.openTicketChannelId)) ?? textCh;

      const working = await textCh
        .send({
          embeds: [
            buildAnimatedCommandStageEmbed({
              title: '🎫 Deploying Ticket Launcher Panel...',
              subtitle: `Rendering animated launcher inside <#${targetChannel.id}>...`,
              step: 1,
            }),
          ],
          files: [createAnimatedOrbAttachment()],
        })
        .catch(() => null);

      const panel = buildOfficialTicketLauncherPanel(sysCfg);
      sysCfg.panels.ticketMessageId = await upsertPanelMessage({
        channel: targetChannel,
        previousMessageId: useHere ? null : sysCfg.panels.ticketMessageId,
        embed: panel.embed,
        components: panel.components,
        withBanner: true,
      });
      await persistOfficialSystems();

      const doneEmbed = new EmbedBuilder()
        .setColor(EMBED_COLORS.EMERALD)
        .setTitle('✅ Ticket Launcher Panel Live')
        .setDescription(`Ticket launcher panel posted/refreshed in <#${targetChannel.id}> by ${actorMention}.`)
        .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
        .setTimestamp();
      if (working && working.editable) {
        await working.edit({ embeds: [doneEmbed] }).catch(() => undefined);
      } else {
        await textCh.send({ embeds: [doneEmbed], files: [createAnimatedOrbAttachment()] }).catch(() => undefined);
      }
      return true;
    }

    case 'welcomepanel': {
      if (!isStaff) {
        await textCh
          .send({
            content: actorMention,
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.CRIMSON)
                .setTitle('🛡️ Staff Only')
                .setDescription('Only Official Server Staff or the Owner can run `.welcomepanel`.')
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => undefined);
        return true;
      }
      const sysCfg = guildSystemsCache.get(guild.id);
      if (!sysCfg) {
        await textCh
          .send(`${actorMention} Run \`.setup\` first to initialize official server systems.`)
          .catch(() => undefined);
        return true;
      }

      const working = await textCh
        .send({
          embeds: [
            buildAnimatedCommandStageEmbed({
              title: '⚡ Refreshing Welcome & Verify Portals...',
              subtitle: 'Updating animated banners, notification toggles, and verification cards...',
              step: 1,
            }),
          ],
          files: [createAnimatedOrbAttachment()],
        })
        .catch(() => null);

      const memberWelcomeCh = await resolveTextChannel(guild, sysCfg.channels.memberWelcomeChannelId);
      const welcomeCh = await resolveTextChannel(guild, sysCfg.channels.welcomeChannelId);
      const websiteLinksCh = await resolveTextChannel(guild, sysCfg.channels.websiteLinksChannelId);
      const verifyCh = await resolveTextChannel(guild, sysCfg.channels.verifyChannelId);
      const clientId =
        getBotConfig().discordClientId || guild.client.user?.id || '';

      if (memberWelcomeCh) {
        const mwPanel = buildOfficialMemberWelcomeBannerPanel(guild, sysCfg);
        sysCfg.panels.memberWelcomeMessageId = await upsertPanelMessage({
          channel: memberWelcomeCh,
          previousMessageId: sysCfg.panels.memberWelcomeMessageId,
          embed: mwPanel.embed,
          components: mwPanel.components,
          withBanner: true,
        });
      }
      if (welcomeCh) {
        const wPanel = buildOfficialWelcomePanel(guild, sysCfg);
        sysCfg.panels.welcomeMessageId = await upsertPanelMessage({
          channel: welcomeCh,
          previousMessageId: sysCfg.panels.welcomeMessageId,
          embed: wPanel.embed,
          components: wPanel.components,
          withBanner: true,
        });
      }
      if (websiteLinksCh) {
        const lPanel = buildOfficialWebsiteLinksPanel(sysCfg);
        sysCfg.panels.websiteLinksMessageId = await upsertPanelMessage({
          channel: websiteLinksCh,
          previousMessageId: sysCfg.panels.websiteLinksMessageId,
          embed: lPanel.embed,
          components: lPanel.components,
          withOrb: true,
        });
      }
      if (verifyCh && clientId) {
        const vPanel = buildOfficialVerifyPanel(clientId, sysCfg);
        sysCfg.panels.verifyMessageId = await upsertPanelMessage({
          channel: verifyCh,
          previousMessageId: sysCfg.panels.verifyMessageId,
          embed: vPanel.embed,
          components: vPanel.components,
          withOrb: true,
        });
      }
      await persistOfficialSystems();

      const doneEmbed = new EmbedBuilder()
        .setColor(EMBED_COLORS.EMERALD)
        .setTitle('✅ Welcome, Rules, Website Links & Verify Refreshed')
        .setDescription(`Welcome Lounge, Rules & Ping-Roles, Website Links, and Verify portals have been refreshed by ${actorMention}.`)
        .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
        .setTimestamp();
      if (working && working.editable) {
        await working.edit({ embeds: [doneEmbed] }).catch(() => undefined);
      } else {
        await textCh.send({ embeds: [doneEmbed], files: [createAnimatedOrbAttachment()] }).catch(() => undefined);
      }
      return true;
    }

    case 'claim': {
      if (!isStaff) {
        await textCh.send(`${actorMention} 🛡️ Only Staff can claim support tickets.`).catch(() => undefined);
        return true;
      }
      const ticket = openTicketsCache.get(message.channel.id);
      if (!ticket) {
        await textCh.send(`${actorMention} ❌ \`.claim\` can only be used inside an active support ticket.`).catch(() => undefined);
        return true;
      }
      await claimOfficialTicket(message.channel.id, message.author.id);
      await textCh.send({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.PURPLE)
            .setTitle('🙋 Ticket Claimed')
            .setDescription(`${actorMention} has claimed this support ticket.`)
            .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
            .setTimestamp(),
        ],
        files: [createAnimatedOrbAttachment()],
      }).catch(() => undefined);
      return true;
    }

    case 'audit':
    case 'systemaudit': {
      if (!isStaff && !isOwner) {
        await textCh.send(`${actorMention} 🛡️ Only Staff or Server Owner can run \`.audit\`.`).catch(() => undefined);
        return true;
      }
      const working = await textCh.send({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🔍 Compiling System Audit...',
            subtitle: 'Checking dedicated channels, role bindings, and audit ledger...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      }).catch(() => null);

      const embed = await buildOfficialSystemAuditEmbed(guild, 5);
      if (working && working.editable) {
        await working.edit({ embeds: [embed] }).catch(() => undefined);
      } else {
        await textCh.send({ embeds: [embed], files: [createAnimatedOrbAttachment()] }).catch(() => undefined);
      }
      return true;
    }

    case 'botstatus':
    case 'status': {
      if (!isStaff && !isOwner) {
        await textCh.send(`${actorMention} 🛡️ Only Staff or Server Owner can inspect bot telemetry.`).catch(() => undefined);
        return true;
      }
      const working = await textCh.send({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '📡 Querying Bot Diagnostics...',
            subtitle: 'Polling gateway health, latency, uptime, and active licenses...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      }).catch(() => null);

      try {
        const t0 = Date.now();
        const status = await zeroAuthClient.getStatus(true, {
          actorDiscordId: message.author.id,
          guildId: guild.id,
          guildOwnerId: guild.ownerId,
        });
        const embed = buildBotStatusEmbed(status, {
          apiLatencyMs: Date.now() - t0,
          gatewayPingMs: message.client.ws.ping >= 0 ? message.client.ws.ping : undefined,
          uptimeMs: Math.round(process.uptime() * 1000),
        });
        if (working && working.editable) {
          await working.edit({ embeds: [embed], files: [createAnimatedBannerAttachment()] }).catch(() => undefined);
        } else {
          await textCh.send({ embeds: [embed], files: [createAnimatedBannerAttachment()] }).catch(() => undefined);
        }
      } catch (err) {
        const msg = redactSensitiveText(err instanceof Error ? err.message : 'Telemetry failed.');
        if (working && working.editable) {
          await working.edit({ embeds: [new EmbedBuilder().setColor(EMBED_COLORS.CRIMSON).setTitle('⚠️ Status Error').setDescription(msg).setTimestamp()], files: [] }).catch(() => undefined);
        } else {
          await textCh.send(`${actorMention} ⚠️ ${msg}`).catch(() => undefined);
        }
      }
      return true;
    }

    case 'close': {
      const ticket = openTicketsCache.get(message.channel.id);
      if (!ticket) {
        await textCh
          .send(`${actorMention} ❌ \`.close\` can only be used inside an active support ticket channel.`)
          .catch(() => undefined);
        return true;
      }
      if (!isStaff && ticket.openerId !== message.author.id) {
        await textCh
          .send(`${actorMention} 🛡️ Only the ticket opener or Staff can close this ticket.`)
          .catch(() => undefined);
        return true;
      }
      await closeTicketChannel({
        guild,
        channel: textCh,
        ticket,
        actor: message.author,
      });
      return true;
    }

    case 'add':
    case 'remove': {
      const ticket = openTicketsCache.get(message.channel.id);
      if (!ticket) {
        await textCh
          .send(`${actorMention} ❌ \`.${parsed.command}\` can only be used inside an active support ticket channel.`)
          .catch(() => undefined);
        return true;
      }
      if (!isStaff && ticket.openerId !== message.author.id) {
        await textCh
          .send(`${actorMention} 🛡️ Only the ticket opener or Staff can manage ticket participants.`)
          .catch(() => undefined);
        return true;
      }
      const targetUserId = parseTargetUserId(parsed.args[0]);
      if (!targetUserId) {
        await textCh
          .send(`${actorMention} Usage: \`.${parsed.command} @user\` (or user ID)`)
          .catch(() => undefined);
        return true;
      }
      if (parsed.command === 'remove' && targetUserId === ticket.openerId) {
        await textCh
          .send(`${actorMention} ❌ You cannot remove the ticket opener from their own ticket.`)
          .catch(() => undefined);
        return true;
      }
      const targetMember = await guild.members.fetch(targetUserId).catch(() => null);
      if (!targetMember) {
        await textCh
          .send(`${actorMention} ❌ Could not find that user inside this server.`)
          .catch(() => undefined);
        return true;
      }

      if (parsed.command === 'add') {
        await textCh.permissionOverwrites.edit(targetMember.id, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true,
          EmbedLinks: true,
        });
        await textCh
          .send({
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.EMERALD)
                .setTitle('✅ Participant Added')
                .setDescription(`<@${targetMember.id}> was added to this ticket by ${actorMention}.`)
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => undefined);
      } else {
        await textCh.permissionOverwrites.delete(targetMember.id).catch(() => undefined);
        await textCh
          .send({
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.AMBER)
                .setTitle('🧹 Participant Removed')
                .setDescription(`<@${targetMember.id}> was removed from this ticket by ${actorMention}.`)
                .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
                .setTimestamp(),
            ],
            files: [createAnimatedOrbAttachment()],
          })
          .catch(() => undefined);
      }
      return true;
    }

    case 'help':
    case 'officialhelp': {
      const working = await textCh
        .send({
          embeds: [
            buildAnimatedCommandStageEmbed({
              title: '⚡ Loading Official Prefix Matrix...',
              subtitle: 'Compiling `.` prefix command index for ZeroAuth Official Server...',
              step: 1,
            }),
          ],
          files: [createAnimatedOrbAttachment()],
        })
        .catch(() => null);

      const embed = new EmbedBuilder()
        .setColor(EMBED_COLORS.PURPLE)
        .setAuthor({ name: 'ZEROAUTH OFFICIAL • PREFIX COMMANDS' })
        .setTitle('⚡ Official ZeroAuth Server Commands (`.` Prefix)')
        .setDescription(
          'Permanent prefix commands restricted strictly to the official ZeroAuth server. All `.` command triggers auto-clean cleanly.',
        )
        .addFields(
          {
            name: '👑 Server Owner Setup & Audits',
            value:
              '• `.buildserver` / `.setup` (or `/buildserver` / `/officialsetup`) — Build or refresh all roles, separated Welcome & Rules-Roles, Official Website Links, Verify portal, Support Tickets, and Mod/Security Logs.\n• `.audit` (or `/audit`) — View system audit ledger & bindings.\n• `.botstatus` (or `/botstatus`) — Inspect live gateway latency, uptime & active license telemetry.',
            inline: false,
          },
          {
            name: '🛡️ Staff Moderation & Lockdown',
            value:
              '• `.warn @user <reason>` · `.warnings @user` · `.clearwarns @user`\n• `.timeout @user <10m|1h> <reason>` · `.kick @user <reason>` · `.ban @user <reason>` · `.unban <id>`\n• `.purge <1-100>` · `.lock [reason]` · `.unlock`\n• `.quarantine @user [reason]` · `.unquarantine @user` · `.altshield <days|off>`',
            inline: false,
          },
          {
            name: '📡 Publishing, Drops & Catalog',
            value:
              '• `.announce <title> | <message>` · `.changelog <version> | <notes>` · `.statuspost` · `.scriptspanel`\n• `.drop [days] [type]` · `.giveaway <duration> <winners> [days] [prize]` · `.gend <messageId>`\n• `.scripts` · `.syncroles [@user]` · `.ticketpanel [here]` · `.welcomepanel`',
            inline: false,
          },
          {
            name: '🎫 Inside Support Tickets',
            value:
              '• `.claim` (or `/ticket claim`) — Claim the ticket.\n• `.close` (or `/ticket close`) — Archive transcript & close ticket.\n• `.add @user` / `.remove @user` — Manage ticket participants.',
            inline: false,
          },
        )
        .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
        .setFooter({ text: `Requested by ${message.author.tag} • ZeroAuth Official` })
        .setTimestamp();

      if (working && working.editable) {
        await working.edit({ embeds: [embed] }).catch(() => undefined);
      } else {
        await textCh
          .send({ embeds: [embed], files: [createAnimatedOrbAttachment()] })
          .catch(() => undefined);
      }
      return true;
    }

    default:
      return false;
  }
}

export async function handleOfficialSelectMenu(
  interaction: StringSelectMenuInteraction,
): Promise<boolean> {
  if (interaction.customId !== OFFICIAL_IDS.TICKET_CATEGORY_SELECT) {
    return false;
  }
  await loadOfficialSystems();

  if (!interaction.inGuild() || !isStrictOfficialGuild(interaction.guildId)) {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🌐 Official Server Only')
          .setDescription('Support tickets can only be opened inside the official ZeroAuth server.')
          .setTimestamp(),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const chosen = resolveTicketCategoryKey(interaction.values[0]);
  if (!chosen) {
    await interaction.reply({
      content: 'Invalid ticket category selected.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const catMeta = TICKET_CATEGORIES[chosen];
  const modal = new ModalBuilder()
    .setCustomId(`${OFFICIAL_IDS.TICKET_MODAL_PREFIX}${chosen}`)
    .setTitle(`${catMeta.label}`.slice(0, 45));

  const subjectInput = new TextInputBuilder()
    .setCustomId(OFFICIAL_IDS.TICKET_INPUT_SUBJECT)
    .setLabel('Short Subject / Title')
    .setPlaceholder('e.g. Need HWID reset or ZeroLua setup help')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(3)
    .setMaxLength(100);

  const detailsInput = new TextInputBuilder()
    .setCustomId(OFFICIAL_IDS.TICKET_INPUT_DETAILS)
    .setLabel('Describe Your Issue (Do NOT paste API keys!)')
    .setPlaceholder('Include your Roblox executor / error details or masked license key...')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMinLength(10)
    .setMaxLength(1000);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(subjectInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(detailsInput),
  );

  await interaction.showModal(modal);
  return true;
}

export async function handleOfficialModalSubmit(
  interaction: ModalSubmitInteraction,
): Promise<boolean> {
  if (!interaction.customId.startsWith(OFFICIAL_IDS.TICKET_MODAL_PREFIX)) {
    return false;
  }
  await loadOfficialSystems();

  if (!interaction.inGuild() || !interaction.guildId || !isStrictOfficialGuild(interaction.guildId)) {
    await interaction.reply({
      content: 'Support tickets can only be created inside the official ZeroAuth server.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const categoryRaw = resolveTicketCategoryKey(
    interaction.customId.slice(OFFICIAL_IDS.TICKET_MODAL_PREFIX.length),
  );
  if (!categoryRaw) {
    await interaction.reply({
      content: 'Unknown ticket category.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const sysCfg =
    guildSystemsCache.get(guild.id) ?? emptyGuildConfig(guild.id);

  // Enforce max 2 active tickets per member
  const userOpenTickets = Array.from(openTicketsCache.values()).filter(
    (t) => t.guildId === guild.id && t.openerId === interaction.user.id,
  );
  if (userOpenTickets.length >= 2) {
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle('⏳ Maximum Open Tickets Reached')
          .setDescription(
            `You already have ${userOpenTickets.map((t) => `<#${t.channelId}>`).join(' & ')} open. Please close an existing ticket first.`,
          )
          .setTimestamp(),
      ],
    });
    return true;
  }

  const subject = redactSensitiveText(
    interaction.fields.getTextInputValue(OFFICIAL_IDS.TICKET_INPUT_SUBJECT).trim(),
  );
  const details = redactSensitiveText(
    interaction.fields.getTextInputValue(OFFICIAL_IDS.TICKET_INPUT_DETAILS).trim(),
  );

  sysCfg.ticketCounter += 1;
  const ticketNum = sysCfg.ticketCounter;
  const padded = String(ticketNum).padStart(4, '0');
  const catMeta = TICKET_CATEGORIES[categoryRaw];
  const safeUser = interaction.user.username
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12) || 'user';
  const channelName = `ticket-${catMeta.channelPrefix}-${safeUser}-${padded}`.slice(0, 95);

  const me = guild.members.me ?? (await guild.members.fetchMe());
  const staffIds = getOfficialStaffRoleIds(guild.id);

  const overwrites: OverwriteResolvable[] = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: interaction.user.id,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
    {
      id: me.id,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
    ...staffIds.map(
      (roleId): OverwriteResolvable => ({
        id: roleId,
        type: OverwriteType.Role,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.ManageMessages,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
        ],
      }),
    ),
  ];

  // Validate support category still exists if configured
  let parentId: string | undefined;
  if (isValidSnowflake(sysCfg.channels.supportCategoryId)) {
    const cat = await guild.channels
      .fetch(sysCfg.channels.supportCategoryId)
      .catch(() => null);
    if (cat && cat.type === ChannelType.GuildCategory) {
      parentId = cat.id;
    }
  }

  const ticketChannel = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    ...(parentId ? { parent: parentId } : {}),
    topic: `ZeroAuth Ticket #${padded} | Opener: ${interaction.user.tag} | Category: ${catMeta.label}`,
    permissionOverwrites: overwrites,
    reason: `ZeroAuth Support Ticket #${padded} opened by ${interaction.user.tag}`,
  });

  const nowIso = new Date().toISOString();
  const record: OfficialTicketRecord = {
    channelId: ticketChannel.id,
    guildId: guild.id,
    ticketNumber: ticketNum,
    openerId: interaction.user.id,
    category: categoryRaw,
    subject,
    claimedById: null,
    createdAt: nowIso,
    lastActivityAt: nowIso,
    inactivityWarnedAt: null,
  };

  guildSystemsCache.set(guild.id, sysCfg);
  openTicketsCache.set(ticketChannel.id, record);
  await persistOfficialSystems();

  const cardEmbed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: `ZEROAUTH SUPPORT • TICKET #${padded}` })
    .setTitle(`${catMeta.emoji} ${catMeta.label}`)
    .setDescription(
      `Welcome <@${interaction.user.id}>! Support staff will be with you shortly. Never share raw API keys or tokens.`,
    )
    .addFields(
      { name: '📌 Subject', value: subject, inline: false },
      { name: '📝 Details', value: details.slice(0, 1020), inline: false },
      { name: '👤 Opener', value: `<@${interaction.user.id}>`, inline: true },
      { name: '🛡️ Claimed By', value: '`Unclaimed`', inline: true },
    )
    .setFooter({ text: 'Use .add @user to invite someone or click Close when resolved.' })
    .setTimestamp();

  const cardButtons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.TICKET_CLAIM)
      .setLabel('Claim Ticket')
      .setEmoji('🙋')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(OFFICIAL_IDS.TICKET_CLOSE)
      .setLabel('Close & Save Transcript')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger),
  );

  const pingSupport = sysCfg.roles.supportRoleId
    ? `<@&${sysCfg.roles.supportRoleId}> <@${interaction.user.id}>`
    : `<@${interaction.user.id}>`;

  await ticketChannel.send({
    content: pingSupport,
    embeds: [cardEmbed],
    components: [cardButtons],
  });

  await sendToConfiguredChannel(
    guild,
    sysCfg.channels.auditLogsChannelId,
    new EmbedBuilder()
      .setColor(EMBED_COLORS.EMERALD)
      .setAuthor({ name: 'ZEROAUTH SUPPORT • TICKET OPENED' })
      .setTitle(`🎫 Ticket #${padded} Created`)
      .addFields(
        { name: 'Channel', value: `<#${ticketChannel.id}>`, inline: true },
        { name: 'Category', value: `${catMeta.emoji} ${catMeta.label}`, inline: true },
        { name: 'Opener', value: `<@${interaction.user.id}>`, inline: true },
        { name: 'Subject', value: subject, inline: false },
      )
      .setTimestamp(),
  );

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(EMBED_COLORS.EMERALD)
        .setTitle(`🎫 Ticket #${padded} Created`)
        .setDescription(`Your private ticket is ready: <#${ticketChannel.id}>`)
        .setTimestamp(),
    ],
  });

  return true;
}

export async function handleOfficialButton(
  interaction: ButtonInteraction,
): Promise<boolean> {
  const { customId } = interaction;
  if (!customId.startsWith('official_')) {
    return false;
  }

  await loadOfficialSystems();

  if (!interaction.inGuild() || !interaction.guildId || !isStrictOfficialGuild(interaction.guildId)) {
    await interaction.reply({
      content: 'This interactive control is only available inside the official ZeroAuth server.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const guild =
    interaction.guild ?? (await interaction.client.guilds.fetch(interaction.guildId));
  const sysCfg = guildSystemsCache.get(guild.id);

  if (customId === OFFICIAL_IDS.VERIFY_GUIDE) {
    const clientId =
      (isValidSnowflake(process.env.DISCORD_CLIENT_ID?.trim())
        ? process.env.DISCORD_CLIENT_ID!.trim()
        : null) || interaction.client.user.id;
    const installUrl = `https://discord.com/oauth2/authorize?client_id=${clientId}`;
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.PURPLE)
          .setTitle('🔐 How to Pair Your Discord Account')
          .setDescription(
            [
              `1. Install ZeroAuth Bot to your profile using [**Add to My Apps**](${installUrl}).`,
              '2. Copy your one-time `/verify ZA-XXXXXX` command shown on ZeroAuth.',
              '3. Run `/verify ZA-XXXXXX` in DMs with ZeroAuth Bot (or in any channel) — your 6-digit OTP arrives privately.',
              '4. Enter the 6 digits on the ZeroAuth website to unlock **@Verified Dev**!',
            ].join('\n\n'),
          )
          .setTimestamp(),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (
    customId === OFFICIAL_IDS.ROLE_STATUS_ALERTS ||
    customId === OFFICIAL_IDS.ROLE_CHANGELOG_PINGS
  ) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const roleId =
      customId === OFFICIAL_IDS.ROLE_STATUS_ALERTS
        ? sysCfg?.roles.statusAlertsRoleId
        : sysCfg?.roles.changelogPingsRoleId;
    const label =
      customId === OFFICIAL_IDS.ROLE_STATUS_ALERTS
        ? 'Status Alerts'
        : 'Changelog Pings';

    if (!isValidSnowflake(roleId)) {
      await interaction.editReply({
        content: `The **${label}** role is not configured yet. Ask the Server Owner to run \`.setup\`.`,
      });
      return true;
    }

    const member = await guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member) {
      await interaction.editReply({ content: 'Could not resolve your server membership.' });
      return true;
    }

    const hasRole = member.roles.cache.has(roleId);
    if (hasRole) {
      await member.roles.remove(roleId, 'Self-service ping role toggle');
      await interaction.editReply({
        content: `🔕 Removed <@&${roleId}> (**${label}**).`,
      });
    } else {
      await member.roles.add(roleId, 'Self-service ping role toggle');
      await interaction.editReply({
        content: `🔔 Added <@&${roleId}> (**${label}**).`,
      });
    }
    return true;
  }

  if (customId === OFFICIAL_IDS.TICKET_CLAIM) {
    const ticket = openTicketsCache.get(interaction.channelId);
    if (!ticket) {
      await interaction.reply({
        content: 'This channel is no longer tracked as an active ticket.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    const isStaff = await isOfficialStaffMember(guild, interaction.user.id);
    if (!isStaff) {
      await interaction.reply({
        content: '🛡️ Only Official Support / Staff can claim tickets.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    ticket.claimedById = interaction.user.id;
    openTicketsCache.set(ticket.channelId, ticket);
    await persistOfficialSystems();

    const originalEmbed = interaction.message.embeds[0];
    if (originalEmbed) {
      const updatedEmbed = EmbedBuilder.from(originalEmbed);
      const fields = (originalEmbed.fields ?? []).map((f) =>
        f.name.includes('Claimed By')
          ? { name: f.name, value: `<@${interaction.user.id}>`, inline: true }
          : f,
      );
      updatedEmbed.setFields(fields);
      await interaction.update({ embeds: [updatedEmbed] });
    } else {
      await interaction.deferUpdate();
    }

    if (interaction.channel && interaction.channel.isTextBased()) {
      await interaction.channel
        .send({
          embeds: [
            new EmbedBuilder()
              .setColor(EMBED_COLORS.EMERALD)
              .setDescription(`🙋 This ticket has been claimed by <@${interaction.user.id}>.`),
          ],
        })
        .catch(() => undefined);
    }
    return true;
  }

  if (customId === OFFICIAL_IDS.TICKET_CLOSE) {
    const ticket = openTicketsCache.get(interaction.channelId);
    if (!ticket) {
      await interaction.reply({
        content: 'This channel is no longer tracked as an active ticket.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    const isStaff = await isOfficialStaffMember(guild, interaction.user.id);
    if (!isStaff && ticket.openerId !== interaction.user.id) {
      await interaction.reply({
        content: '🛡️ Only the ticket opener or Official Staff can close this ticket.',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
      content: '🔒 Generating transcript and closing ticket...',
    });

    await closeTicketChannel({
      guild,
      channel: interaction.channel as TextChannel,
      ticket,
      actor: interaction.user,
    });
    return true;
  }

  return false;
}

export async function handleOfficialMemberJoin(member: GuildMember): Promise<void> {
  if (member.user.bot || !isStrictOfficialGuild(member.guild.id)) {
    return;
  }
  await loadOfficialSystems();
  const sysCfg = guildSystemsCache.get(member.guild.id);
  if (!sysCfg) {
    return;
  }

  const rulesRef = sysCfg.channels.welcomeChannelId
    ? `<#${sysCfg.channels.welcomeChannelId}>`
    : '**#rules-and-roles**';
  const websiteLinksRef = sysCfg.channels.websiteLinksChannelId
    ? `<#${sysCfg.channels.websiteLinksChannelId}>`
    : '**#website-and-links**';
  const verifyRef = sysCfg.channels.verifyChannelId
    ? `<#${sysCfg.channels.verifyChannelId}>`
    : '**#verify**';
  const scriptsRef = sysCfg.channels.scriptsChannelId
    ? `<#${sysCfg.channels.scriptsChannelId}>`
    : '**#script-catalog**';
  const giveawaysRef = sysCfg.channels.giveawaysChannelId
    ? `<#${sysCfg.channels.giveawaysChannelId}>`
    : '**#giveaways-and-drops**';
  const ticketRef = sysCfg.channels.openTicketChannelId
    ? `<#${sysCfg.channels.openTicketChannelId}>`
    : '**#open-ticket**';

  const welcomeTargetId =
    sysCfg.channels.memberWelcomeChannelId || sysCfg.channels.welcomeChannelId;

  const welcomeEmbed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH COMMUNITY • NEW MEMBER' })
    .setTitle(`👋 Welcome to ${member.guild.name}, ${member.user.username}!`)
    .setDescription(
      [
        `Glad to have you in **${member.guild.name}**, <@${member.id}>!`,
        `• Read rules & toggle pings in ${rulesRef}.`,
        `• Visit our official sites & docs in ${websiteLinksRef}.`,
        `• Verify & link your account in ${verifyRef} (\`/verify\` or \`/redeem\`).`,
        `• Browse ${scriptsRef} or enter drops in ${giveawaysRef}.`,
        `• Need private help? Open a support ticket in ${ticketRef}.`,
      ].join('\n'),
    )
    .setThumbnail(member.user.displayAvatarURL())
    .addFields({
      name: 'Member Count',
      value: `\`#${member.guild.memberCount}\``,
      inline: true,
    })
    .setTimestamp();

  await sendToConfiguredChannel(member.guild, welcomeTargetId, welcomeEmbed);

  const dmEmbed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH COMMUNITY • GETTING STARTED' })
    .setTitle(`⚡ Welcome to ${member.guild.name}`)
    .setDescription(
      `Thanks for joining **${member.guild.name}**! Follow these quick steps inside the server to verify and access your scripts (100% Free Forever):`,
    )
    .addFields(
      {
        name: '1️⃣ Pair Discord & Unlock Channels',
        value:
          'Head to `#verify` and run **`/verify ZA-XXXXXX`** (from the ZeroAuth website) or click **Check & Sync Verified**.',
        inline: false,
      },
      {
        name: '2️⃣ Redeem License & Grab Loaders',
        value:
          'Run **`/redeem <key>`** (or click **Redeem Key** in `#verify`), then use **`/getscript`**, **`/mykey`**, **`/resethwid`**, or **`/syncroles`** anytime.',
        inline: false,
      },
      {
        name: '3️⃣ Community & Support',
        value:
          'Watch `#announcements`, `#changelogs`, and `#giveaways-and-drops` for releases and key drops, or open a private ticket in `#open-ticket` if you need help.',
        inline: false,
      },
    )
    .setFooter({ text: 'ZeroAuth Community Bot • Keep your keys & loaders private' })
    .setTimestamp();

  await member.send({ embeds: [dmEmbed] }).catch(() => undefined);

  const createdUnix = Math.floor(member.user.createdTimestamp / 1000);
  const ageDays = Math.floor((Date.now() - member.user.createdTimestamp) / 86_400_000);
  const logEmbed = new EmbedBuilder()
    .setColor(ageDays < 7 ? EMBED_COLORS.AMBER : EMBED_COLORS.EMERALD)
    .setAuthor({ name: 'MOD LOG • MEMBER JOINED' })
    .setDescription(
      `<@${member.id}> (**${member.user.tag}**) joined **${member.guild.name}**.`,
    )
    .addFields(
      { name: 'User ID', value: `\`${member.id}\``, inline: true },
      {
        name: 'Account Created',
        value: `<t:${createdUnix}:R>${ageDays < 7 ? ' ⚠️ *New account (<7d)*' : ''}`,
        inline: true,
      },
    )
    .setTimestamp();

  await sendToConfiguredChannel(member.guild, sysCfg.channels.modLogsChannelId, logEmbed);
}

export async function handleOfficialMemberLeave(
  member: GuildMember | PartialGuildMember,
): Promise<void> {
  if (member.user?.bot || !isStrictOfficialGuild(member.guild.id)) {
    return;
  }
  await loadOfficialSystems();
  const sysCfg = guildSystemsCache.get(member.guild.id);
  if (!sysCfg?.channels.modLogsChannelId) {
    return;
  }

  const tag = member.user?.tag || member.id;
  await sendToConfiguredChannel(
    member.guild,
    sysCfg.channels.modLogsChannelId,
    new EmbedBuilder()
      .setColor(EMBED_COLORS.SLATE)
      .setAuthor({ name: 'MOD LOG • MEMBER LEFT' })
      .setDescription(`<@${member.id}> (**${tag}**) left **${member.guild.name}**.`)
      .addFields({ name: 'User ID', value: `\`${member.id}\``, inline: true })
      .setTimestamp(),
  );
}

export async function handleOfficialMessageDelete(
  message: Message | PartialMessage,
): Promise<void> {
  if (!message.guildId || !message.guild || !isStrictOfficialGuild(message.guildId)) {
    return;
  }
  if (message.author?.bot) {
    return;
  }
  const suppressedUntil = suppressedDeleteLogIds.get(message.id);
  if (suppressedUntil && suppressedUntil > Date.now()) {
    suppressedDeleteLogIds.delete(message.id);
    return;
  }
  await loadOfficialSystems();
  const sysCfg = guildSystemsCache.get(message.guildId);
  if (!sysCfg?.channels.modLogsChannelId) {
    return;
  }

  // Avoid infinite noise if deleted inside mod/audit channels
  const protectedLogChannels = [
    sysCfg.channels.modLogsChannelId,
    sysCfg.channels.auditLogsChannelId,
    sysCfg.channels.securityAlertsChannelId,
  ];
  if (protectedLogChannels.includes(message.channelId)) {
    return;
  }

  const rawContent = message.content?.trim() || '';
  const safeContent = rawContent
    ? redactSensitiveText(rawContent).slice(0, 900)
    : '*No text cached or attachment-only message*';

  await sendToConfiguredChannel(
    message.guild,
    sysCfg.channels.modLogsChannelId,
    new EmbedBuilder()
      .setColor(EMBED_COLORS.AMBER)
      .setAuthor({ name: 'MOD LOG • MESSAGE DELETED' })
      .addFields(
        {
          name: 'Author',
          value: message.author ? `<@${message.author.id}>` : '`Unknown`',
          inline: true,
        },
        { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
        { name: 'Content (Redacted)', value: safeContent, inline: false },
      )
      .setTimestamp(),
  );
}

export async function handleOfficialBanEvent(
  ban: GuildBan,
  isBan: boolean,
): Promise<void> {
  if (!isStrictOfficialGuild(ban.guild.id)) {
    return;
  }
  await loadOfficialSystems();
  const sysCfg = guildSystemsCache.get(ban.guild.id);
  if (!sysCfg) {
    return;
  }

  const targetChannelId = isBan
    ? sysCfg.channels.securityAlertsChannelId || sysCfg.channels.modLogsChannelId
    : sysCfg.channels.modLogsChannelId;

  await sendToConfiguredChannel(
    ban.guild,
    targetChannelId,
    new EmbedBuilder()
      .setColor(isBan ? EMBED_COLORS.CRIMSON : EMBED_COLORS.EMERALD)
      .setAuthor({ name: isBan ? 'SECURITY • MEMBER BANNED' : 'MOD LOG • MEMBER UNBANNED' })
      .setDescription(
        `<@${ban.user.id}> (**${ban.user.tag}**) was ${isBan ? 'banned from' : 'unbanned in'} **${ban.guild.name}**.`,
      )
      .addFields({
        name: 'Reason',
        value: redactSensitiveText(ban.reason || 'No reason provided'),
        inline: false,
      })
      .setTimestamp(),
  );
}

export async function handleOfficialAutoModExecution(
  execution: AutoModerationActionExecution,
): Promise<void> {
  if (!isStrictOfficialGuild(execution.guild.id)) {
    return;
  }
  await loadOfficialSystems();
  const sysCfg = guildSystemsCache.get(execution.guild.id);
  if (!sysCfg?.channels.securityAlertsChannelId) {
    return;
  }

  const safeContent = execution.content
    ? redactSensitiveText(execution.content).slice(0, 600)
    : 'N/A';

  await sendToConfiguredChannel(
    execution.guild,
    sysCfg.channels.securityAlertsChannelId,
    new EmbedBuilder()
      .setColor(EMBED_COLORS.CRIMSON)
      .setAuthor({ name: 'SECURITY ALERT • AUTOMOD TRIGGERED' })
      .addFields(
        { name: 'User', value: `<@${execution.userId}>`, inline: true },
        {
          name: 'Channel',
          value: execution.channelId ? `<#${execution.channelId}>` : '`N/A`',
          inline: true,
        },
        {
          name: 'Matched Keyword',
          value: `\`${redactSensitiveText(execution.matchedKeyword || 'Policy match')}\``,
          inline: true,
        },
        { name: 'Blocked Content (Redacted)', value: safeContent, inline: false },
      )
      .setTimestamp(),
  );
}

const verifyHintCooldown = new Map<string, number>();

export function isVerifyChannel(
  channel: { id: string; guildId?: string; name?: string | null } | null | undefined,
): boolean {
  if (!channel || !channel.id) {
    return false;
  }
  const sysCfg = channel.guildId ? guildSystemsCache.get(channel.guildId) : undefined;
  if (sysCfg?.channels.verifyChannelId && channel.id === sysCfg.channels.verifyChannelId) {
    return true;
  }
  const name = channel.name?.trim().toLowerCase() || '';
  return name === 'verify' || name === 'verification';
}

export async function purgeVerifyChannelMessages(
  channel: TextChannel,
  botUserId?: string | null,
): Promise<void> {
  try {
    const recent = await channel.messages.fetch({ limit: 50 });
    const botId = botUserId || channel.client.user?.id;
    const toDelete = recent.filter(
      (msg) => !msg.pinned && msg.author.id !== botId,
    );
    if (toDelete.size > 0) {
      await channel.bulkDelete(toDelete, true).catch(async () => {
        for (const msg of toDelete.values()) {
          await msg.delete().catch(() => undefined);
        }
      });
    }
  } catch {
    // Ignore cleanup errors if bot lacks ReadMessageHistory/ManageMessages
  }
}

export async function syncVerifyChannelsOnStartup(
  client: Guild['client'],
): Promise<void> {
  await loadOfficialSystems();
  for (const guild of client.guilds.cache.values()) {
    const sysCfg = guildSystemsCache.get(guild.id);
    let verifyCh = await resolveTextChannel(guild, sysCfg?.channels.verifyChannelId);
    if (!verifyCh) {
      const byName = guild.channels.cache.find(
        (c) =>
          !c.isThread() &&
          c.isTextBased() &&
          !c.isVoiceBased() &&
          /^(verify|verification)$/i.test(c.name.trim()),
      );
      verifyCh = byName ? (byName as TextChannel) : null;
    }
    if (!verifyCh) continue;

    // Ensure @everyone can always see the verification channel when joining
    await verifyCh.permissionOverwrites
      .edit(guild.roles.everyone.id, {
        ViewChannel: true,
        ReadMessageHistory: true,
        UseApplicationCommands: true,
      })
      .catch(() => undefined);

    await purgeVerifyChannelMessages(verifyCh, client.user?.id);
  }
}

export async function handleVerifyChannelMessageAutoPurge(
  message: Message,
): Promise<boolean> {
  if (!message.inGuild() || !message.guildId) {
    return false;
  }
  await loadOfficialSystems();
  const botId = message.client.user?.id;
  if ((botId && message.author.id === botId) || (message.author.bot && !message.webhookId)) {
    return false;
  }

  const chName = 'name' in message.channel ? message.channel.name : null;
  if (!isVerifyChannel({ id: message.channelId, guildId: message.guildId, name: chName })) {
    return false;
  }

  // Purge every non-bot message inside #verify (verified or unverified)
  await message.delete().catch(() => undefined);

  const now = Date.now();
  const key = `${message.guildId}:${message.author.id}`;
  const lastHint = verifyHintCooldown.get(key) ?? 0;
  if (now - lastHint > 10_000 && message.channel.isSendable()) {
    verifyHintCooldown.set(key, now);
    const hint = await message.channel
      .send({
        content: `🔐 <@${message.author.id}> Use \`/verify <code>\` or the Verify / Redeem buttons above. Messages sent in <#${message.channelId}> are automatically purged.`,
      })
      .catch(() => null);
    if (hint) {
      setTimeout(() => {
        void hint.delete().catch(() => undefined);
      }, 5_000);
    }
  }

  return true;
}

export async function grantOfficialVerifiedRoleAndAudit(params: {
  client: Guild['client'];
  user: User;
  source: 'verify' | 'redeem';
  details: string;
  guildId?: string | null;
}): Promise<void> {
  await loadOfficialSystems();
  const { mainGuildId, backupGuildId } = getBotConfig();
  const targetGuildIds = Array.from(
    new Set(
      [mainGuildId, backupGuildId, params.guildId, ...guildSystemsCache.keys()].filter(
        (id): id is string => isValidSnowflake(id),
      ),
    ),
  );

  for (const guildId of targetGuildIds) {
    const guild = await params.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) continue;

    const sysCfg = guildSystemsCache.get(guild.id);
    const roleCfg = getGuildRoleConfig(guild.id);
    const verifiedRoleId = sysCfg?.roles.verifiedDevRoleId ?? roleCfg.verifiedRoleId;

    let assignedRole = false;
    if (isValidSnowflake(verifiedRoleId)) {
      const member = await guild.members.fetch(params.user.id).catch(() => null);
      if (member && !member.roles.cache.has(verifiedRoleId)) {
        assignedRole = await member.roles
          .add(verifiedRoleId, `ZeroAuth /${params.source} completed`)
          .then(() => true)
          .catch(() => false);
      }
    }

    if (sysCfg?.channels.auditLogsChannelId) {
      await sendToConfiguredChannel(
        guild,
        sysCfg.channels.auditLogsChannelId,
        new EmbedBuilder()
          .setColor(EMBED_COLORS.ROYAL_PURPLE)
          .setAuthor({
            name:
              params.source === 'verify'
                ? 'ZEROAUTH AUDIT • DISCORD VERIFIED'
                : 'ZEROAUTH AUDIT • LICENSE REDEEMED',
          })
          .setDescription(`<@${params.user.id}> (${params.user.tag}) ${params.details}`)
          .addFields({
            name: 'Verified Role Granted',
            value: assignedRole && verifiedRoleId ? `<@&${verifiedRoleId}>` : '`Synced / Existing`',
            inline: true,
          })
          .setTimestamp(),
      );
    }
  }
}

export function getOpenTicketsList(): OfficialTicketRecord[] {
  return Array.from(openTicketsCache.values());
}

export async function touchTicketActivity(channelId: string): Promise<void> {
  const existing = openTicketsCache.get(channelId);
  if (!existing) {
    return;
  }
  const now = Date.now();
  const prevMs = existing.lastActivityAt ? Date.parse(existing.lastActivityAt) : 0;
  existing.lastActivityAt = new Date(now).toISOString();
  const clearedWarning = Boolean(existing.inactivityWarnedAt);
  existing.inactivityWarnedAt = null;
  // Throttle disk writes to at most once every 30s unless clearing an inactivity warning
  if (clearedWarning || !prevMs || now - prevMs > 30_000) {
    await persistOfficialSystems();
  }
}

export async function claimOfficialTicket(
  channelId: string,
  staffUserId: string,
): Promise<boolean> {
  const existing = openTicketsCache.get(channelId);
  if (!existing) {
    return false;
  }
  existing.claimedById = staffUserId;
  existing.lastActivityAt = new Date().toISOString();
  existing.inactivityWarnedAt = null;
  await persistOfficialSystems();
  return true;
}

export async function markTicketInactivityWarned(channelId: string): Promise<void> {
  const existing = openTicketsCache.get(channelId);
  if (!existing) {
    return;
  }
  existing.inactivityWarnedAt = new Date().toISOString();
  await persistOfficialSystems();
}

export async function createCustomSupportTicket(params: {
  guild: Guild;
  user: User;
  category: TicketCategoryKey;
  subject: string;
  details: string;
}): Promise<{ channel: TextChannel; alreadyOpen: boolean }> {
  await loadOfficialSystems();
  const { guild, user, category, subject, details } = params;
  const existing = Array.from(openTicketsCache.values()).find(
    (t) => t.guildId === guild.id && t.openerId === user.id,
  );
  if (existing) {
    const existingCh = await resolveTextChannel(guild, existing.channelId);
    if (existingCh) {
      return { channel: existingCh, alreadyOpen: true };
    }
    openTicketsCache.delete(existing.channelId);
  }

  const sysCfg = guildSystemsCache.get(guild.id) ?? emptyGuildConfig(guild.id);
  sysCfg.ticketCounter += 1;
  const ticketNum = sysCfg.ticketCounter;
  const padded = String(ticketNum).padStart(4, '0');
  const catMeta = TICKET_CATEGORIES[category];
  const safeUser =
    user.username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'user';
  const channelName = `ticket-appeal-${safeUser}-${padded}`.slice(0, 95);

  const me = guild.members.me ?? (await guild.members.fetchMe());
  const staffIds = getOfficialStaffRoleIds(guild.id);
  const overwrites: OverwriteResolvable[] = [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: user.id,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
    {
      id: me.id,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
    ...staffIds.map(
      (roleId): OverwriteResolvable => ({
        id: roleId,
        type: OverwriteType.Role,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.ManageMessages,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
        ],
      }),
    ),
  ];

  let parentId: string | undefined;
  if (isValidSnowflake(sysCfg.channels.supportCategoryId)) {
    const cat = await guild.channels
      .fetch(sysCfg.channels.supportCategoryId)
      .catch(() => null);
    if (cat && cat.type === ChannelType.GuildCategory) {
      parentId = cat.id;
    }
  }

  const ticketChannel = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    ...(parentId ? { parent: parentId } : {}),
    topic: `ZeroAuth Appeal Ticket #${padded} | Opener: ${user.tag}`,
    permissionOverwrites: overwrites,
    reason: `ZeroAuth Quarantine Appeal #${padded} opened by ${user.tag}`,
  });

  const nowIso = new Date().toISOString();
  const record: OfficialTicketRecord = {
    channelId: ticketChannel.id,
    guildId: guild.id,
    ticketNumber: ticketNum,
    openerId: user.id,
    category,
    subject: redactSensitiveText(subject).slice(0, 100),
    claimedById: null,
    createdAt: nowIso,
    lastActivityAt: nowIso,
    inactivityWarnedAt: null,
  };
  guildSystemsCache.set(guild.id, sysCfg);
  openTicketsCache.set(ticketChannel.id, record);
  await persistOfficialSystems();

  await ticketChannel.send({
    content: sysCfg.roles.supportRoleId
      ? `<@&${sysCfg.roles.supportRoleId}> <@${user.id}>`
      : `<@${user.id}>`,
    embeds: [
      new EmbedBuilder()
        .setColor(EMBED_COLORS.AMBER)
        .setAuthor({ name: `ZEROAUTH APPEAL • TICKET #${padded}` })
        .setTitle(`${catMeta.emoji} Quarantine / Verification Appeal`)
        .setDescription(redactSensitiveText(details).slice(0, 1000))
        .addFields(
          { name: '📌 Subject', value: redactSensitiveText(subject), inline: false },
          { name: '👤 Opener', value: `<@${user.id}>`, inline: true },
          { name: '🛡️ Claimed By', value: '`Unclaimed`', inline: true },
        )
        .setTimestamp(),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(OFFICIAL_IDS.TICKET_CLAIM)
          .setLabel('Claim Ticket')
          .setEmoji('🙋')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(OFFICIAL_IDS.TICKET_CLOSE)
          .setLabel('Close & Save Transcript')
          .setEmoji('🔒')
          .setStyle(ButtonStyle.Danger),
      ),
    ],
  });

  return { channel: ticketChannel, alreadyOpen: false };
}

export async function remapOfficialSystemIds(params: {
  guild: Guild;
  channelIdMap: Map<string, string>;
  roleIdMap: Map<string, string>;
}): Promise<{ remappedChannels: number; remappedRoles: number; panelsRestored: number }> {
  await loadOfficialSystems();
  const cfg = guildSystemsCache.get(params.guild.id);
  if (!cfg) {
    return { remappedChannels: 0, remappedRoles: 0, panelsRestored: 0 };
  }

  let remappedChannels = 0;
  let remappedRoles = 0;
  let panelsRestored = 0;

  for (const key of CHANNEL_KEYS) {
    const oldId = cfg.channels[key];
    if (oldId) {
      const nextId = params.channelIdMap.get(oldId);
      if (nextId && nextId !== oldId) {
        cfg.channels[key] = nextId;
        remappedChannels += 1;
      }
    }
  }

  for (const key of ROLE_KEYS) {
    const oldId = cfg.roles[key];
    if (oldId) {
      const nextId = params.roleIdMap.get(oldId);
      if (nextId && nextId !== oldId) {
        cfg.roles[key] = nextId;
        remappedRoles += 1;
      }
    }
  }

  // Re-post core interactive panels if their channels were wiped & recreated
  const mainClientId =
    process.env.DISCORD_CLIENT_ID?.trim() ||
    params.guild.client.user?.id ||
    '';

  const maybeRepostPanel = async (
    channelId: string | null | undefined,
    prevMsgId: string | null | undefined,
    build: () => { embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] | ActionRowBuilder<StringSelectMenuBuilder>[] },
    withBanner = false,
  ): Promise<string | null | undefined> => {
    if (!isValidSnowflake(channelId)) return prevMsgId;
    const ch = await resolveTextChannel(params.guild, channelId);
    if (!ch || !ch.isSendable()) return prevMsgId;
    if (isValidSnowflake(prevMsgId)) {
      const existing = await ch.messages.fetch(prevMsgId).catch(() => null);
      if (existing) return prevMsgId;
    }
    const { embed, components } = build();
    const files = withBanner ? [createAnimatedBannerAttachment()] : [];
    const sent = await ch
      .send({ embeds: [embed], components, files })
      .catch(() => null);
    if (sent) {
      panelsRestored += 1;
      return sent.id;
    }
    return prevMsgId;
  };

  cfg.panels.memberWelcomeMessageId = await maybeRepostPanel(
    cfg.channels.memberWelcomeChannelId,
    cfg.panels.memberWelcomeMessageId,
    () => buildOfficialMemberWelcomeBannerPanel(params.guild, cfg),
    true,
  );
  cfg.panels.welcomeMessageId = await maybeRepostPanel(
    cfg.channels.welcomeChannelId,
    cfg.panels.welcomeMessageId,
    () => buildOfficialWelcomePanel(params.guild, cfg),
    true,
  );
  cfg.panels.websiteLinksMessageId = await maybeRepostPanel(
    cfg.channels.websiteLinksChannelId,
    cfg.panels.websiteLinksMessageId,
    () => buildOfficialWebsiteLinksPanel(cfg),
    false,
  );
  cfg.panels.verifyMessageId = await maybeRepostPanel(
    cfg.channels.verifyChannelId,
    cfg.panels.verifyMessageId,
    () => buildOfficialVerifyPanel(mainClientId, cfg),
    false,
  );
  cfg.panels.ticketMessageId = await maybeRepostPanel(
    cfg.channels.openTicketChannelId,
    cfg.panels.ticketMessageId,
    () => buildOfficialTicketLauncherPanel(cfg),
    true,
  );

  guildSystemsCache.set(params.guild.id, cfg);
  await persistOfficialSystems();
  return { remappedChannels, remappedRoles, panelsRestored };
}

