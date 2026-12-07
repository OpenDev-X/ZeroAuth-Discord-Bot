import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AuditLogEvent,
  ChannelType,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildAuditLogsEntry,
  type GuildMember,
  type OverwriteResolvable,
  type Role,
  type TextChannel,
} from 'discord.js';
import { ANIMATED_ORB_ATTACHMENT_URL } from './animated-banner';
import { isValidSnowflake, redactSensitiveText } from './config';
import { EMBED_COLORS, createAnimatedOrbAttachment } from './embeds';
import {
  getGuildRoleConfig,
  loadGuildSettings,
  updateGuildRoleConfig,
} from './guild-settings';
import {
  getOfficialSystemsConfig,
  isStrictOfficialGuild,
  loadOfficialSystems,
  remapOfficialSystemIds,
  resolveTextChannel,
} from './official-systems';

export type AntiNukePunishMode = 'ban' | 'quarantine';

export type AntiNukeTriggerCategory =
  | 'channelDelete'
  | 'channelCreate'
  | 'channelUpdate'
  | 'roleDelete'
  | 'roleCreate'
  | 'memberBanOrKick'
  | 'webhookCreate'
  | 'dangerousPermGrant'
  | 'guildUpdate';

export interface SnapshotOverwrite {
  id: string;
  type: OverwriteType;
  allow: string;
  deny: string;
}

export interface SnapshotRole {
  id: string;
  name: string;
  color: number;
  hoist: boolean;
  mentionable: boolean;
  permissions: string;
  position: number;
  managed: boolean;
  isEveryone: boolean;
}

export interface SnapshotChannel {
  id: string;
  name: string;
  type: number;
  position: number;
  parentId: string | null;
  topic: string | null;
  nsfw: boolean;
  rateLimitPerUser: number;
  bitrate: number | null;
  userLimit: number | null;
  permissionOverwrites: SnapshotOverwrite[];
}

export interface ServerSnapshot {
  id: string;
  guildId: string;
  createdAt: string;
  createdBy: string;
  label: string;
  guildMeta: {
    name: string;
    verificationLevel: number;
    explicitContentFilter: number;
    defaultMessageNotifications: number;
    afkTimeout: number;
    systemChannelId: string | null;
    rulesChannelId: string | null;
    publicUpdatesChannelId: string | null;
  };
  roles: SnapshotRole[];
  channels: SnapshotChannel[];
}

export interface AntiNukeRestoreSummary {
  snapshotId: string;
  snapshotCreatedAt: string;
  spamChannelsDeleted: number;
  spamRolesDeleted: number;
  rogueWebhooksDeleted: number;
  victimsUnbanned: number;
  rolesRestored: number;
  rolesUpdated: number;
  categoriesRestored: number;
  channelsRestored: number;
  channelsUpdated: number;
  guildSettingsRestored: boolean;
  zeroAuthRemapped: boolean;
  notes: string[];
}

export interface AntiNukeIncident {
  id: string;
  guildId: string;
  detectedAt: string;
  executorId: string;
  executorTag: string;
  triggerCategory: AntiNukeTriggerCategory;
  triggerReason: string;
  neutralizationAction: string;
  restored: boolean;
  restoreSummary?: AntiNukeRestoreSummary;
}

export interface GuildAntiNukeConfig {
  enabled: boolean;
  autoRestore: boolean;
  punishMode: AntiNukePunishMode;
  burstWindowMs: number;
  thresholds: Record<AntiNukeTriggerCategory, number>;
  whitelistedUserIds: string[];
  snapshots: ServerSnapshot[];
  incidents: AntiNukeIncident[];
  lastIncidentAt?: string | null;
}

interface StoredAntiNukeFile {
  guilds: Record<string, GuildAntiNukeConfig>;
}

const DEFAULT_ANTINUKE_FILE = path.resolve(
  process.cwd(),
  'zeroauth-antinuke-state.json',
);

const MAX_SNAPSHOTS_PER_GUILD = 6;
const MAX_INCIDENTS_PER_GUILD = 20;
const AUTO_SNAPSHOT_INTERVAL_MS = 10 * 60 * 1000;
const POST_NUKE_FREEZE_MS = 15 * 60 * 1000;

export const DEFAULT_ANTINUKE_THRESHOLDS: Record<AntiNukeTriggerCategory, number> = {
  channelDelete: 2,
  channelCreate: 3,
  channelUpdate: 5,
  roleDelete: 2,
  roleCreate: 3,
  memberBanOrKick: 3,
  webhookCreate: 2,
  dangerousPermGrant: 1,
  guildUpdate: 2,
};

const DANGEROUS_PERMISSION_FLAGS: Array<{ bit: bigint; label: string }> = [
  { bit: PermissionFlagsBits.Administrator, label: 'Administrator' },
  { bit: PermissionFlagsBits.ManageGuild, label: 'Manage Server' },
  { bit: PermissionFlagsBits.BanMembers, label: 'Ban Members' },
  { bit: PermissionFlagsBits.KickMembers, label: 'Kick Members' },
  { bit: PermissionFlagsBits.ManageRoles, label: 'Manage Roles' },
  { bit: PermissionFlagsBits.ManageChannels, label: 'Manage Channels' },
  { bit: PermissionFlagsBits.ManageWebhooks, label: 'Manage Webhooks' },
  { bit: PermissionFlagsBits.MentionEveryone, label: 'Mention Everyone' },
];

const SUPPORTED_RESTORE_CHANNEL_TYPES = new Set<number>([
  ChannelType.GuildCategory,
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
  ChannelType.GuildForum,
]);

interface ActorBurstWindow {
  timestamps: Record<AntiNukeTriggerCategory, number[]>;
  createdChannelIds: Set<string>;
  deletedChannelIds: Set<string>;
  createdRoleIds: Set<string>;
  deletedRoleIds: Set<string>;
  bannedUserIds: Set<string>;
  webhookChannelIds: Set<string>;
}

let antiNukeLoaded = false;
let antiNukeMtimeMs = -1;
const guildAntiNukeCache = new Map<string, GuildAntiNukeConfig>();
const actorWindows = new Map<string, ActorBurstWindow>();
const processedAuditIds = new Set<string>();
const activeRestoreGuilds = new Set<string>();
const lastSnapshotAttemptByGuild = new Map<string, number>();

function getAntiNukeFilePath(): string {
  return process.env.ANTINUKE_STATE_FILE?.trim() || DEFAULT_ANTINUKE_FILE;
}

function emptyGuildAntiNukeConfig(): GuildAntiNukeConfig {
  return {
    enabled: true,
    autoRestore: true,
    punishMode: 'ban',
    burstWindowMs: 12_000,
    thresholds: { ...DEFAULT_ANTINUKE_THRESHOLDS },
    whitelistedUserIds: [],
    snapshots: [],
    incidents: [],
    lastIncidentAt: null,
  };
}

function sanitizeGuildAntiNukeConfig(
  raw: Partial<GuildAntiNukeConfig> | null | undefined,
): GuildAntiNukeConfig {
  const base = emptyGuildAntiNukeConfig();
  if (!raw || typeof raw !== 'object') {
    return base;
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    autoRestore:
      typeof raw.autoRestore === 'boolean' ? raw.autoRestore : base.autoRestore,
    punishMode: raw.punishMode === 'quarantine' ? 'quarantine' : 'ban',
    burstWindowMs:
      typeof raw.burstWindowMs === 'number' &&
      raw.burstWindowMs >= 4_000 &&
      raw.burstWindowMs <= 60_000
        ? Math.floor(raw.burstWindowMs)
        : base.burstWindowMs,
    thresholds: {
      channelDelete: raw.thresholds?.channelDelete ?? base.thresholds.channelDelete,
      channelCreate: raw.thresholds?.channelCreate ?? base.thresholds.channelCreate,
      channelUpdate: raw.thresholds?.channelUpdate ?? base.thresholds.channelUpdate,
      roleDelete: raw.thresholds?.roleDelete ?? base.thresholds.roleDelete,
      roleCreate: raw.thresholds?.roleCreate ?? base.thresholds.roleCreate,
      memberBanOrKick: raw.thresholds?.memberBanOrKick ?? base.thresholds.memberBanOrKick,
      webhookCreate: raw.thresholds?.webhookCreate ?? base.thresholds.webhookCreate,
      dangerousPermGrant:
        raw.thresholds?.dangerousPermGrant ?? base.thresholds.dangerousPermGrant,
      guildUpdate: raw.thresholds?.guildUpdate ?? base.thresholds.guildUpdate,
    },
    whitelistedUserIds: Array.isArray(raw.whitelistedUserIds)
      ? Array.from(
          new Set(raw.whitelistedUserIds.filter((id): id is string => isValidSnowflake(id))),
        )
      : [],
    snapshots: Array.isArray(raw.snapshots) ? raw.snapshots.slice(0, MAX_SNAPSHOTS_PER_GUILD) : [],
    incidents: Array.isArray(raw.incidents) ? raw.incidents.slice(0, MAX_INCIDENTS_PER_GUILD) : [],
    lastIncidentAt: typeof raw.lastIncidentAt === 'string' ? raw.lastIncidentAt : null,
  };
}

export async function loadAntiNukeState(): Promise<void> {
  const filePath = getAntiNukeFilePath();
  let fileMtimeMs = 0;
  try {
    const stat = await fs.stat(filePath);
    fileMtimeMs = stat.mtimeMs;
  } catch {
    if (antiNukeLoaded) return;
    antiNukeLoaded = true;
    antiNukeMtimeMs = 0;
    return;
  }

  if (antiNukeLoaded && fileMtimeMs === antiNukeMtimeMs) {
    return;
  }
  antiNukeLoaded = true;
  antiNukeMtimeMs = fileMtimeMs;

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredAntiNukeFile>;
    if (!parsed || typeof parsed !== 'object' || !parsed.guilds) {
      return;
    }
    guildAntiNukeCache.clear();
    for (const [guildId, entry] of Object.entries(parsed.guilds)) {
      if (isValidSnowflake(guildId)) {
        guildAntiNukeCache.set(guildId, sanitizeGuildAntiNukeConfig(entry));
      }
    }
  } catch {
    // Expected on first boot before first snapshot
  }
}

async function persistAntiNukeState(): Promise<void> {
  const payload: StoredAntiNukeFile = {
    guilds: Object.fromEntries(guildAntiNukeCache.entries()),
  };
  try {
    const filePath = getAntiNukeFilePath();
    await fs.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
    const stat = await fs.stat(filePath).catch(() => null);
    if (stat) {
      antiNukeMtimeMs = stat.mtimeMs;
    }
  } catch {
    // Keep operating in memory if disk is read-only
  }
}

export function getGuildAntiNukeConfig(guildId: string): GuildAntiNukeConfig {
  const existing = guildAntiNukeCache.get(guildId);
  if (existing) {
    return existing;
  }
  const fresh = emptyGuildAntiNukeConfig();
  guildAntiNukeCache.set(guildId, fresh);
  return fresh;
}

export function resetAntiNukeStateForTests(): void {
  guildAntiNukeCache.clear();
  actorWindows.clear();
  processedAuditIds.clear();
  activeRestoreGuilds.clear();
  lastSnapshotAttemptByGuild.clear();
  antiNukeLoaded = false;
  antiNukeMtimeMs = -1;
}

export function isServerDamagedRelativeToBaseline(
  channelCount: number,
  roleCount: number,
  baseline: ServerSnapshot | undefined,
): boolean {
  if (!baseline) {
    return false;
  }
  const baselineChannels = baseline.channels.length;
  const baselineRoles = baseline.roles.filter((r) => !r.managed && !r.isEveryone).length;

  const missingChannels = Math.max(0, baselineChannels - channelCount);
  if (baselineChannels >= 6 && missingChannels >= 3 && missingChannels / baselineChannels >= 0.25) {
    return true;
  }

  const missingRoles = Math.max(0, baselineRoles - roleCount);
  if (baselineRoles >= 5 && missingRoles >= 3 && missingRoles / baselineRoles >= 0.25) {
    return true;
  }

  return false;
}

export function isWhitelistedActor(
  guild: Guild,
  actorId: string,
  config?: GuildAntiNukeConfig,
): boolean {
  if (!isValidSnowflake(actorId)) {
    return false;
  }
  if (actorId === guild.ownerId || actorId === guild.client.user?.id) {
    return true;
  }
  const envTrustedBots = [
    process.env.DISCORD_CLIENT_ID?.trim(),
    process.env.SECURITY_BOT_CLIENT_ID?.trim(),
    process.env.SUPPORT_BOT_CLIENT_ID?.trim(),
    process.env.COMMUNITY_BOT_CLIENT_ID?.trim(),
  ].filter((id): id is string => isValidSnowflake(id));
  if (envTrustedBots.includes(actorId)) {
    return true;
  }

  const cfg = config ?? getGuildAntiNukeConfig(guild.id);
  return cfg.whitelistedUserIds.includes(actorId);
}

function getOrCreateActorWindow(guildId: string, actorId: string): ActorBurstWindow {
  const key = `${guildId}:${actorId}`;
  const existing = actorWindows.get(key);
  if (existing) {
    return existing;
  }
  const fresh: ActorBurstWindow = {
    timestamps: {
      channelDelete: [],
      channelCreate: [],
      channelUpdate: [],
      roleDelete: [],
      roleCreate: [],
      memberBanOrKick: [],
      webhookCreate: [],
      dangerousPermGrant: [],
      guildUpdate: [],
    },
    createdChannelIds: new Set<string>(),
    deletedChannelIds: new Set<string>(),
    createdRoleIds: new Set<string>(),
    deletedRoleIds: new Set<string>(),
    bannedUserIds: new Set<string>(),
    webhookChannelIds: new Set<string>(),
  };
  actorWindows.set(key, fresh);
  return fresh;
}

export function recordBurstAndCheckThreshold(params: {
  guildId: string;
  actorId: string;
  category: AntiNukeTriggerCategory;
  threshold: number;
  windowMs: number;
  nowMs?: number;
}): { triggered: boolean; count: number; threshold: number } {
  const now = params.nowMs ?? Date.now();
  const win = getOrCreateActorWindow(params.guildId, params.actorId);
  const filtered = win.timestamps[params.category].filter(
    (ts) => now - ts <= params.windowMs,
  );
  filtered.push(now);
  win.timestamps[params.category] = filtered;
  return {
    triggered: filtered.length >= params.threshold,
    count: filtered.length,
    threshold: params.threshold,
  };
}

export function detectDangerousPermissionChange(
  oldPermsRaw: string | bigint,
  newPermsRaw: string | bigint,
): string[] {
  const oldBits = typeof oldPermsRaw === 'bigint' ? oldPermsRaw : BigInt(oldPermsRaw || '0');
  const newBits = typeof newPermsRaw === 'bigint' ? newPermsRaw : BigInt(newPermsRaw || '0');
  const added = newBits & ~oldBits;
  const hit: string[] = [];
  for (const flag of DANGEROUS_PERMISSION_FLAGS) {
    if ((added & flag.bit) === flag.bit) {
      hit.push(flag.label);
    }
  }
  return hit;
}

export function serializeGuildSnapshot(
  guild: Guild,
  createdBy = 'auto',
  label = 'Auto Clean Baseline',
): ServerSnapshot {
  const roles: SnapshotRole[] = Array.from(guild.roles.cache.values())
    .sort((a, b) => a.position - b.position)
    .map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color,
      hoist: role.hoist,
      mentionable: role.mentionable,
      permissions: role.permissions.bitfield.toString(),
      position: role.position,
      managed: role.managed,
      isEveryone: role.id === guild.id,
    }));

  const channels: SnapshotChannel[] = Array.from(guild.channels.cache.values())
    .filter((ch) => !ch.isThread() && SUPPORTED_RESTORE_CHANNEL_TYPES.has(ch.type))
    .sort((a, b) => {
      const aCat = a.type === ChannelType.GuildCategory ? 0 : 1;
      const bCat = b.type === ChannelType.GuildCategory ? 0 : 1;
      if (aCat !== bCat) return aCat - bCat;
      const aPos = 'position' in a && typeof a.position === 'number' ? a.position : 0;
      const bPos = 'position' in b && typeof b.position === 'number' ? b.position : 0;
      return aPos - bPos;
    })
    .map((ch) => {
      const rawOverwrites =
        'permissionOverwrites' in ch && ch.permissionOverwrites
          ? Array.from(ch.permissionOverwrites.cache.values()).map((ow) => ({
              id: ow.id,
              type: ow.type,
              allow: ow.allow.bitfield.toString(),
              deny: ow.deny.bitfield.toString(),
            }))
          : [];

      const topic = 'topic' in ch && typeof ch.topic === 'string' ? ch.topic : null;
      const nsfw = 'nsfw' in ch && typeof ch.nsfw === 'boolean' ? ch.nsfw : false;
      const rateLimitPerUser =
        'rateLimitPerUser' in ch && typeof ch.rateLimitPerUser === 'number'
          ? ch.rateLimitPerUser
          : 0;
      const bitrate = 'bitrate' in ch && typeof ch.bitrate === 'number' ? ch.bitrate : null;
      const userLimit =
        'userLimit' in ch && typeof ch.userLimit === 'number' ? ch.userLimit : null;
      const position =
        'position' in ch && typeof ch.position === 'number' ? ch.position : 0;

      return {
        id: ch.id,
        name: ch.name,
        type: ch.type,
        position,
        parentId: ch.parentId ?? null,
        topic,
        nsfw,
        rateLimitPerUser,
        bitrate,
        userLimit,
        permissionOverwrites: rawOverwrites,
      };
    });

  return {
    id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    guildId: guild.id,
    createdAt: new Date().toISOString(),
    createdBy,
    label,
    guildMeta: {
      name: guild.name,
      verificationLevel: guild.verificationLevel,
      explicitContentFilter: guild.explicitContentFilter,
      defaultMessageNotifications: guild.defaultMessageNotifications,
      afkTimeout: guild.afkTimeout,
      systemChannelId: guild.systemChannelId,
      rulesChannelId: guild.rulesChannelId,
      publicUpdatesChannelId: guild.publicUpdatesChannelId,
    },
    roles,
    channels,
  };
}

export async function captureServerSnapshot(
  guild: Guild,
  options?: { force?: boolean; createdBy?: string; label?: string },
): Promise<{ saved: boolean; snapshot?: ServerSnapshot; reason?: string }> {
  await loadAntiNukeState();
  const cfg = getGuildAntiNukeConfig(guild.id);
  const force = options?.force ?? false;

  if (!force) {
    if (activeRestoreGuilds.has(guild.id)) {
      return { saved: false, reason: 'Restore currently in progress' };
    }
    if (cfg.lastIncidentAt) {
      const incidentTs = Date.parse(cfg.lastIncidentAt);
      if (Number.isFinite(incidentTs) && Date.now() - incidentTs < POST_NUKE_FREEZE_MS) {
        return {
          saved: false,
          reason: 'Auto-snapshot paused during post-nuke protection window',
        };
      }
    }
  }

  // Ensure fresh cache before capturing snapshot
  await Promise.all([
    guild.channels.fetch().catch(() => null),
    guild.roles.fetch().catch(() => null),
  ]);

  const latestBaseline = cfg.snapshots[0];
  if (!force && latestBaseline) {
    const currentChannelCount = guild.channels.cache.filter(
      (c) => !c.isThread() && SUPPORTED_RESTORE_CHANNEL_TYPES.has(c.type),
    ).size;
    const currentCustomRoleCount = guild.roles.cache.filter(
      (r) => !r.managed && r.id !== guild.id,
    ).size;

    if (
      isServerDamagedRelativeToBaseline(
        currentChannelCount,
        currentCustomRoleCount,
        latestBaseline,
      )
    ) {
      return {
        saved: false,
        reason:
          'Skipped auto-snapshot because current server has a major channel/role drop compared to clean baseline.',
      };
    }
  }

  const snapshot = serializeGuildSnapshot(
    guild,
    options?.createdBy ?? 'auto',
    options?.label ?? (force ? 'Manual Clean Backup' : 'Auto Clean Baseline'),
  );

  cfg.snapshots.unshift(snapshot);
  if (cfg.snapshots.length > MAX_SNAPSHOTS_PER_GUILD) {
    cfg.snapshots = cfg.snapshots.slice(0, MAX_SNAPSHOTS_PER_GUILD);
  }
  guildAntiNukeCache.set(guild.id, cfg);
  await persistAntiNukeState();

  return { saved: true, snapshot };
}

async function resolveSecurityAlertChannel(guild: Guild): Promise<TextChannel | null> {
  await loadOfficialSystems();
  const sysCfg = getOfficialSystemsConfig(guild.id);
  const candidates = [
    sysCfg?.channels.securityAlertsChannelId,
    sysCfg?.channels.modLogsChannelId,
    sysCfg?.channels.auditLogsChannelId,
    guild.systemChannelId,
  ].filter((id): id is string => isValidSnowflake(id));

  for (const id of candidates) {
    const ch = await resolveTextChannel(guild, id);
    if (ch && ch.isSendable()) {
      return ch;
    }
  }

  const byName = guild.channels.cache.find(
    (c) =>
      !c.isThread() &&
      c.isTextBased() &&
      !c.isVoiceBased() &&
      /^(security-alerts|mod-logs|zeroauth-audit-logs|general|chat)$/i.test(c.name.trim()),
  );
  return byName && byName.isSendable() ? (byName as TextChannel) : null;
}

async function neutralizeNukeExecutor(params: {
  guild: Guild;
  executorId: string;
  reason: string;
  mode: AntiNukePunishMode;
}): Promise<{ actionTaken: string; isBot: boolean }> {
  const { guild, executorId, reason, mode } = params;
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  const botTopPos = me?.roles.highest.position ?? 0;

  const member = await guild.members.fetch(executorId).catch(() => null);
  const isBot = member?.user.bot ?? false;
  const actions: string[] = [];

  // 1. Strip ALL removable roles immediately to sever nuke permissions
  if (member) {
    const removableRoles = member.roles.cache.filter(
      (r) => !r.managed && r.id !== guild.id && r.position < botTopPos,
    );
    if (removableRoles.size > 0) {
      const stripped = await member.roles
        .remove(removableRoles, `ZeroAuth Anti-Nuke: ${reason}`)
        .then(() => true)
        .catch(() => false);
      if (stripped) {
        actions.push(`Stripped ${removableRoles.size} role(s)`);
      }
    }
  }

  // 2. Rogue bots are always banned; human attackers follow configured punishMode
  if (isBot || mode === 'ban') {
    const canBan =
      me?.permissions.has(PermissionFlagsBits.BanMembers) &&
      (!member || member.bannable);
    if (canBan) {
      const banned = await guild.bans
        .create(executorId, {
          deleteMessageSeconds: 604_800,
          reason: `ZeroAuth Anti-Nuke: ${reason}`,
        })
        .then(() => true)
        .catch(() => false);
      if (banned) {
        actions.push('Banned & purged attacker messages');
      }
    }
  } else if (member) {
    // Quarantine mode: assign Muted/Quarantined role + 7-day timeout
    const sysCfg = getOfficialSystemsConfig(guild.id);
    if (isValidSnowflake(sysCfg?.roles.mutedRoleId)) {
      const muteRole = guild.roles.cache.get(sysCfg.roles.mutedRoleId);
      if (muteRole && muteRole.position < botTopPos) {
        const added = await member.roles
          .add(muteRole, `ZeroAuth Anti-Nuke Quarantine: ${reason}`)
          .then(() => true)
          .catch(() => false);
        if (added) {
          actions.push('Applied Quarantine Role');
        }
      }
    }
    if (member.moderatable && me?.permissions.has(PermissionFlagsBits.ModerateMembers)) {
      const timedOut = await member
        .timeout(7 * 24 * 60 * 60 * 1000, `ZeroAuth Anti-Nuke Quarantine: ${reason}`)
        .then(() => true)
        .catch(() => false);
      if (timedOut) {
        actions.push('7-Day Timeout');
      }
    }
  }

  if (actions.length === 0) {
    actions.push('Hierarchy blocked punishment (Owner intervention required)');
  }

  return { actionTaken: actions.join(' + '), isBot };
}

async function cleanupNukeArtifacts(params: {
  guild: Guild;
  snapshot: ServerSnapshot | null;
  executorId?: string;
  window?: ActorBurstWindow;
}): Promise<{
  spamChannelsDeleted: number;
  spamRolesDeleted: number;
  rogueWebhooksDeleted: number;
  victimsUnbanned: number;
}> {
  const { guild, snapshot, executorId, window } = params;
  let spamChannelsDeleted = 0;
  let spamRolesDeleted = 0;
  let rogueWebhooksDeleted = 0;
  let victimsUnbanned = 0;

  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  const botTopPos = me?.roles.highest.position ?? 0;

  // 1. Delete rogue webhooks created by nuker (or in affected channels)
  if (me?.permissions.has(PermissionFlagsBits.ManageWebhooks)) {
    const webhooks = await guild.fetchWebhooks().catch(() => null);
    if (webhooks) {
      for (const hook of webhooks.values()) {
        const createdByAttacker = executorId && hook.owner?.id === executorId;
        const inHitChannel = window?.webhookChannelIds.has(hook.channelId);
        if (createdByAttacker || inHitChannel) {
          const ok = await hook
            .delete('ZeroAuth Anti-Nuke: Removing rogue webhook')
            .then(() => true)
            .catch(() => false);
          if (ok) rogueWebhooksDeleted += 1;
        }
      }
    }
  }

  // 2. Unban victims banned by the nuker during the attack
  if (window && window.bannedUserIds.size > 0 && me?.permissions.has(PermissionFlagsBits.BanMembers)) {
    for (const victimId of window.bannedUserIds) {
      if (victimId === executorId) continue;
      const ok = await guild.bans
        .remove(victimId, 'ZeroAuth Anti-Nuke: Auto-unbanning victim of nuker')
        .then(() => true)
        .catch(() => false);
      if (ok) victimsUnbanned += 1;
    }
  }

  // 3. Delete spam/rogue channels created after snapshot (or explicitly created by nuker)
  await guild.channels.fetch().catch(() => null);
  const snapshotChannelIds = new Set(snapshot?.channels.map((c) => c.id) ?? []);
  for (const ch of Array.from(guild.channels.cache.values())) {
    if (ch.isThread()) continue;
    const createdDuringAttack = window?.createdChannelIds.has(ch.id) ?? false;
    const notInCleanSnapshot = snapshot ? !snapshotChannelIds.has(ch.id) : false;
    if (createdDuringAttack || notInCleanSnapshot) {
      const ok = await ch
        .delete('ZeroAuth Anti-Nuke: Removing unauthorized spam/nuke channel')
        .then(() => true)
        .catch(() => false);
      if (ok) spamChannelsDeleted += 1;
    }
  }

  // 4. Delete spam/rogue roles created after snapshot (or explicitly created by nuker)
  await guild.roles.fetch().catch(() => null);
  const snapshotRoleIds = new Set(snapshot?.roles.map((r) => r.id) ?? []);
  for (const role of Array.from(guild.roles.cache.values())) {
    if (role.managed || role.id === guild.id || role.position >= botTopPos) continue;
    const createdDuringAttack = window?.createdRoleIds.has(role.id) ?? false;
    const notInCleanSnapshot = snapshot ? !snapshotRoleIds.has(role.id) : false;
    if (createdDuringAttack || notInCleanSnapshot) {
      const ok = await role
        .delete('ZeroAuth Anti-Nuke: Removing unauthorized spam/nuke role')
        .then(() => true)
        .catch(() => false);
      if (ok) spamRolesDeleted += 1;
    }
  }

  return {
    spamChannelsDeleted,
    spamRolesDeleted,
    rogueWebhooksDeleted,
    victimsUnbanned,
  };
}

function mapOverwritesForRestore(
  guild: Guild,
  overwrites: SnapshotOverwrite[],
  roleIdMap: Map<string, string>,
): OverwriteResolvable[] {
  const resolved: OverwriteResolvable[] = [];
  const seen = new Set<string>();

  for (const ow of overwrites) {
    if (ow.type === OverwriteType.Role) {
      const targetRoleId =
        ow.id === guild.id ? guild.id : (roleIdMap.get(ow.id) ?? ow.id);
      if (!guild.roles.cache.has(targetRoleId) || seen.has(targetRoleId)) {
        continue;
      }
      seen.add(targetRoleId);
      resolved.push({
        id: targetRoleId,
        type: OverwriteType.Role,
        allow: BigInt(ow.allow || '0'),
        deny: BigInt(ow.deny || '0'),
      });
    } else if (ow.type === OverwriteType.Member) {
      // Only include member overwrites if the member is currently cached/in guild
      if (!guild.members.cache.has(ow.id) || seen.has(ow.id)) {
        continue;
      }
      seen.add(ow.id);
      resolved.push({
        id: ow.id,
        type: OverwriteType.Member,
        allow: BigInt(ow.allow || '0'),
        deny: BigInt(ow.deny || '0'),
      });
    }
  }

  return resolved;
}

export async function restoreGuildFromSnapshot(params: {
  guild: Guild;
  snapshotId?: string;
  actorId?: string;
  executorId?: string;
  window?: ActorBurstWindow;
}): Promise<AntiNukeRestoreSummary> {
  const { guild } = params;
  await loadAntiNukeState();
  await loadGuildSettings();
  await loadOfficialSystems();

  const cfg = getGuildAntiNukeConfig(guild.id);
  const snapshot = params.snapshotId
    ? cfg.snapshots.find((s) => s.id === params.snapshotId)
    : cfg.snapshots[0];

  if (!snapshot) {
    throw new Error(
      'No clean server snapshot exists yet. Run `/antinuke snapshot` or `.backup` first.',
    );
  }

  activeRestoreGuilds.add(guild.id);
  const notes: string[] = [];

  try {
    // Phase A: Purge rogue channels, roles, webhooks, and unban victims
    const artifactCleanup = await cleanupNukeArtifacts({
      guild,
      snapshot,
      executorId: params.executorId,
      window: params.window,
    });

    const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    const botTopPos = me?.roles.highest.position ?? 0;

    // Phase B: Restore Guild metadata (server name, verification level, content filter)
    let guildSettingsRestored = false;
    if (me?.permissions.has(PermissionFlagsBits.ManageGuild)) {
      const metaChanged =
        guild.name !== snapshot.guildMeta.name ||
        guild.verificationLevel !== snapshot.guildMeta.verificationLevel ||
        guild.explicitContentFilter !== snapshot.guildMeta.explicitContentFilter ||
        guild.defaultMessageNotifications !==
          snapshot.guildMeta.defaultMessageNotifications;
      if (metaChanged) {
        const edited = await guild
          .edit({
            name: snapshot.guildMeta.name,
            verificationLevel: snapshot.guildMeta.verificationLevel,
            explicitContentFilter: snapshot.guildMeta.explicitContentFilter,
            defaultMessageNotifications:
              snapshot.guildMeta.defaultMessageNotifications,
            reason: 'ZeroAuth Anti-Nuke: Restoring pre-nuke server settings',
          })
          .then(() => true)
          .catch(() => false);
        guildSettingsRestored = edited;
      }
    }

    // Phase C: Restore Roles & Build Old->New Role ID Map
    await guild.roles.fetch().catch(() => null);
    const roleIdMap = new Map<string, string>();
    roleIdMap.set(snapshot.guildId, guild.id);

    let rolesRestored = 0;
    let rolesUpdated = 0;

    const everyoneSnap = snapshot.roles.find((r) => r.isEveryone || r.id === snapshot.guildId);
    if (everyoneSnap) {
      const everyoneRole = guild.roles.everyone;
      const expectedPerms = BigInt(everyoneSnap.permissions || '0');
      if (everyoneRole.permissions.bitfield !== expectedPerms) {
        const ok = await everyoneRole
          .setPermissions(
            expectedPerms,
            'ZeroAuth Anti-Nuke: Restoring @everyone permissions',
          )
          .then(() => true)
          .catch(() => false);
        if (ok) rolesUpdated += 1;
      }
    }

    const customSnapshotRoles = [...snapshot.roles]
      .filter((r) => !r.isEveryone && !r.managed)
      .sort((a, b) => a.position - b.position);

    const editableRolePositions: Array<{ role: Role; position: number }> = [];

    for (const snapRole of customSnapshotRoles) {
      const existing = guild.roles.cache.get(snapRole.id);
      if (existing) {
        roleIdMap.set(snapRole.id, existing.id);
        if (existing.position < botTopPos) {
          const expectedPerms = BigInt(snapRole.permissions || '0');
          const drifted =
            existing.name !== snapRole.name ||
            existing.color !== snapRole.color ||
            existing.hoist !== snapRole.hoist ||
            existing.mentionable !== snapRole.mentionable ||
            existing.permissions.bitfield !== expectedPerms;
          if (drifted) {
            const ok = await existing
              .edit({
                name: snapRole.name,
                colors: { primaryColor: snapRole.color },
                hoist: snapRole.hoist,
                mentionable: snapRole.mentionable,
                permissions: expectedPerms,
                reason: 'ZeroAuth Anti-Nuke: Restoring modified role to pre-nuke state',
              })
              .then(() => true)
              .catch(() => false);
            if (ok) rolesUpdated += 1;
          }
          editableRolePositions.push({
            role: existing,
            position: Math.min(snapRole.position, Math.max(1, botTopPos - 1)),
          });
        }
      } else {
        // Recreate deleted role
        const created = await guild.roles
          .create({
            name: snapRole.name,
            colors: { primaryColor: snapRole.color },
            hoist: snapRole.hoist,
            mentionable: snapRole.mentionable,
            permissions: BigInt(snapRole.permissions || '0'),
            reason: 'ZeroAuth Anti-Nuke: Restoring deleted role from pre-nuke backup',
          })
          .catch(() => null);
        if (created) {
          roleIdMap.set(snapRole.id, created.id);
          rolesRestored += 1;
          if (created.position < botTopPos) {
            editableRolePositions.push({
              role: created,
              position: Math.min(snapRole.position, Math.max(1, botTopPos - 1)),
            });
          }
        }
      }
    }

    if (editableRolePositions.length > 0) {
      await guild.roles
        .setPositions(editableRolePositions)
        .catch(() => undefined);
    }

    // Refresh roles cache before mapping channel overwrites
    await guild.roles.fetch().catch(() => null);

    // Phase D: Restore Categories First, Then Channels
    await guild.channels.fetch().catch(() => null);
    const channelIdMap = new Map<string, string>();
    let categoriesRestored = 0;
    let channelsRestored = 0;
    let channelsUpdated = 0;

    const snapshotCategories = snapshot.channels
      .filter((c) => c.type === ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position);

    for (const snapCat of snapshotCategories) {
      const overwrites = mapOverwritesForRestore(
        guild,
        snapCat.permissionOverwrites,
        roleIdMap,
      );
      const existing = guild.channels.cache.get(snapCat.id);
      if (existing && existing.type === ChannelType.GuildCategory) {
        channelIdMap.set(snapCat.id, existing.id);
        const nameDrifted = existing.name !== snapCat.name;
        const posDrifted = existing.position !== snapCat.position;
        if (nameDrifted || posDrifted) {
          const edited = await existing
            .edit({
              name: snapCat.name,
              position: snapCat.position,
              permissionOverwrites: overwrites,
              reason: 'ZeroAuth Anti-Nuke: Restoring category to pre-nuke state',
            })
            .then(() => true)
            .catch(() => false);
          if (edited) channelsUpdated += 1;
        } else {
          await existing.permissionOverwrites
            .set(overwrites, 'ZeroAuth Anti-Nuke: Restoring category permissions')
            .catch(() => undefined);
        }
      } else {
        const created = await guild.channels
          .create({
            name: snapCat.name,
            type: ChannelType.GuildCategory,
            position: snapCat.position,
            permissionOverwrites: overwrites,
            reason: 'ZeroAuth Anti-Nuke: Restoring deleted category from pre-nuke backup',
          })
          .catch(() => null);
        if (created) {
          channelIdMap.set(snapCat.id, created.id);
          categoriesRestored += 1;
        }
      }
    }

    const snapshotLeafChannels = snapshot.channels
      .filter((c) => c.type !== ChannelType.GuildCategory)
      .sort((a, b) => a.position - b.position);

    for (const snapCh of snapshotLeafChannels) {
      const overwrites = mapOverwritesForRestore(
        guild,
        snapCh.permissionOverwrites,
        roleIdMap,
      );
      const resolvedParentId = snapCh.parentId
        ? (channelIdMap.get(snapCh.parentId) ??
          (guild.channels.cache.has(snapCh.parentId) ? snapCh.parentId : null))
        : null;

      const existing = guild.channels.cache.get(snapCh.id);
      if (existing && !existing.isThread()) {
        channelIdMap.set(snapCh.id, existing.id);
        const existingTopic =
          'topic' in existing && typeof existing.topic === 'string'
            ? existing.topic
            : null;
        const existingParent = existing.parentId ?? null;
        const drifted =
          existing.name !== snapCh.name ||
          existingParent !== resolvedParentId ||
          (snapCh.topic !== null && existingTopic !== snapCh.topic);

        if (drifted) {
          const edited = await existing
            .edit({
              name: snapCh.name,
              parent: resolvedParentId,
              ...(snapCh.topic !== null &&
              (existing.type === ChannelType.GuildText ||
                existing.type === ChannelType.GuildAnnouncement ||
                existing.type === ChannelType.GuildForum)
                ? { topic: snapCh.topic }
                : {}),
              ...(existing.type === ChannelType.GuildText ||
              existing.type === ChannelType.GuildAnnouncement
                ? { nsfw: snapCh.nsfw, rateLimitPerUser: snapCh.rateLimitPerUser }
                : {}),
              permissionOverwrites: overwrites,
              reason: 'ZeroAuth Anti-Nuke: Restoring modified channel to pre-nuke state',
            })
            .then(() => true)
            .catch(() => false);
          if (edited) channelsUpdated += 1;
        } else {
          if ('permissionOverwrites' in existing && existing.permissionOverwrites) {
            await existing.permissionOverwrites
              .set(overwrites, 'ZeroAuth Anti-Nuke: Verifying channel overwrites')
              .catch(() => undefined);
          }
        }
      } else {
        const createType = SUPPORTED_RESTORE_CHANNEL_TYPES.has(snapCh.type)
          ? snapCh.type
          : ChannelType.GuildText;

        const created = await guild.channels
          .create({
            name: snapCh.name,
            type: createType as
              | ChannelType.GuildText
              | ChannelType.GuildAnnouncement
              | ChannelType.GuildVoice
              | ChannelType.GuildStageVoice
              | ChannelType.GuildForum,
            ...(resolvedParentId ? { parent: resolvedParentId } : {}),
            ...(snapCh.topic &&
            (createType === ChannelType.GuildText ||
              createType === ChannelType.GuildAnnouncement ||
              createType === ChannelType.GuildForum)
              ? { topic: snapCh.topic }
              : {}),
            ...(createType === ChannelType.GuildText ||
            createType === ChannelType.GuildAnnouncement
              ? {
                  nsfw: snapCh.nsfw,
                  rateLimitPerUser: snapCh.rateLimitPerUser,
                }
              : {}),
            ...(createType === ChannelType.GuildVoice ||
            createType === ChannelType.GuildStageVoice
              ? {
                  ...(snapCh.bitrate ? { bitrate: snapCh.bitrate } : {}),
                  ...(snapCh.userLimit ? { userLimit: snapCh.userLimit } : {}),
                }
              : {}),
            position: snapCh.position,
            permissionOverwrites: overwrites,
            reason: 'ZeroAuth Anti-Nuke: Restoring deleted channel from pre-nuke backup',
          })
          .catch(() => null);
        if (created) {
          channelIdMap.set(snapCh.id, created.id);
          channelsRestored += 1;
        }
      }
    }

    // Phase E: Remap ZeroAuth Roles & Official System Channel/Panel IDs
    let zeroAuthRemapped = false;
    const guildRoles = getGuildRoleConfig(guild.id);
    const nextBuyer = guildRoles.buyerRoleId
      ? (roleIdMap.get(guildRoles.buyerRoleId) ?? guildRoles.buyerRoleId)
      : null;
    const nextVerified = guildRoles.verifiedRoleId
      ? (roleIdMap.get(guildRoles.verifiedRoleId) ?? guildRoles.verifiedRoleId)
      : null;
    const nextAllowed = guildRoles.allowedKeyGenRoleIds.map(
      (id) => roleIdMap.get(id) ?? id,
    );

    const rolesConfigChanged =
      nextBuyer !== guildRoles.buyerRoleId ||
      nextVerified !== guildRoles.verifiedRoleId ||
      JSON.stringify(nextAllowed) !== JSON.stringify(guildRoles.allowedKeyGenRoleIds);

    if (rolesConfigChanged) {
      await updateGuildRoleConfig(
        guild.id,
        {
          buyerRoleId: nextBuyer,
          verifiedRoleId: nextVerified,
          allowedKeyGenRoleIds: nextAllowed,
        },
        params.actorId ?? guild.client.user?.id,
      );
      zeroAuthRemapped = true;
    }

    const officialRemap = await remapOfficialSystemIds({
      guild,
      channelIdMap,
      roleIdMap,
    });
    if (
      officialRemap.remappedChannels > 0 ||
      officialRemap.remappedRoles > 0 ||
      officialRemap.panelsRestored > 0
    ) {
      zeroAuthRemapped = true;
      notes.push(
        `ZeroAuth links synced (${officialRemap.remappedChannels} channel(s), ${officialRemap.remappedRoles} role(s), ${officialRemap.panelsRestored} panel(s) re-posted).`,
      );
    }

    return {
      snapshotId: snapshot.id,
      snapshotCreatedAt: snapshot.createdAt,
      spamChannelsDeleted: artifactCleanup.spamChannelsDeleted,
      spamRolesDeleted: artifactCleanup.spamRolesDeleted,
      rogueWebhooksDeleted: artifactCleanup.rogueWebhooksDeleted,
      victimsUnbanned: artifactCleanup.victimsUnbanned,
      rolesRestored,
      rolesUpdated,
      categoriesRestored,
      channelsRestored,
      channelsUpdated,
      guildSettingsRestored,
      zeroAuthRemapped,
      notes,
    };
  } finally {
    // Allow discord gateway settle before re-enabling triggers
    setTimeout(() => {
      activeRestoreGuilds.delete(guild.id);
    }, 3_000);
  }
}

async function executeAntiNukeDefense(params: {
  guild: Guild;
  executorId: string;
  executorTag: string;
  category: AntiNukeTriggerCategory;
  reason: string;
}): Promise<void> {
  const { guild, executorId, executorTag, category, reason } = params;
  await loadAntiNukeState();
  const cfg = getGuildAntiNukeConfig(guild.id);
  if (!cfg.enabled) {
    return;
  }

  if (activeRestoreGuilds.has(guild.id)) {
    // Even while a restore is ongoing, still immediately strip/ban any new executor
    await neutralizeNukeExecutor({
      guild,
      executorId,
      reason,
      mode: cfg.punishMode,
    });
    return;
  }

  activeRestoreGuilds.add(guild.id);
  const windowKey = `${guild.id}:${executorId}`;
  const burstWindow = actorWindows.get(windowKey);

  try {
    // Step 1: Neutralize / Remove the nuke reason (rogue admin/bot + permissions)
    const neutralization = await neutralizeNukeExecutor({
      guild,
      executorId,
      reason,
      mode: cfg.punishMode,
    });

    // Mark incident timestamp BEFORE restore so auto-snapshot stays frozen
    const nowIso = new Date().toISOString();
    cfg.lastIncidentAt = nowIso;

    // Step 2: Purge spam artifacts & restore pre-nuke version of server
    let restoreSummary: AntiNukeRestoreSummary | undefined;
    let restored = false;

    if (cfg.autoRestore && cfg.snapshots.length > 0) {
      restoreSummary = await restoreGuildFromSnapshot({
        guild,
        snapshotId: cfg.snapshots[0].id,
        executorId,
        window: burstWindow,
      });
      restored = true;
    } else {
      // Even if auto-restore is disabled or no snapshot yet, still purge nuke spam artifacts
      const cleaned = await cleanupNukeArtifacts({
        guild,
        snapshot: cfg.snapshots[0] ?? null,
        executorId,
        window: burstWindow,
      });
      restoreSummary = {
        snapshotId: cfg.snapshots[0]?.id ?? 'none',
        snapshotCreatedAt: cfg.snapshots[0]?.createdAt ?? 'none',
        spamChannelsDeleted: cleaned.spamChannelsDeleted,
        spamRolesDeleted: cleaned.spamRolesDeleted,
        rogueWebhooksDeleted: cleaned.rogueWebhooksDeleted,
        victimsUnbanned: cleaned.victimsUnbanned,
        rolesRestored: 0,
        rolesUpdated: 0,
        categoriesRestored: 0,
        channelsRestored: 0,
        channelsUpdated: 0,
        guildSettingsRestored: false,
        zeroAuthRemapped: false,
        notes: cfg.snapshots.length === 0 ? ['No pre-nuke snapshot available to restore from.'] : [],
      };
    }

    actorWindows.delete(windowKey);

    const incident: AntiNukeIncident = {
      id: `inc_${Date.now()}`,
      guildId: guild.id,
      detectedAt: nowIso,
      executorId,
      executorTag,
      triggerCategory: category,
      triggerReason: reason,
      neutralizationAction: neutralization.actionTaken,
      restored,
      restoreSummary,
    };
    cfg.incidents.unshift(incident);
    if (cfg.incidents.length > MAX_INCIDENTS_PER_GUILD) {
      cfg.incidents = cfg.incidents.slice(0, MAX_INCIDENTS_PER_GUILD);
    }
    guildAntiNukeCache.set(guild.id, cfg);
    await persistAntiNukeState();

    // Step 3: Notify #security-alerts & DM Server Owner
    const reportEmbed = buildAntiNukeIncidentEmbed(guild, incident);
    const alertCh = await resolveSecurityAlertChannel(guild);
    if (alertCh) {
      await alertCh
        .send({
          content: `<@${guild.ownerId}>`,
          embeds: [reportEmbed],
          files: [createAnimatedOrbAttachment()],
        })
        .catch(() => undefined);
    }

    const owner = await guild.fetchOwner().catch(() => null);
    if (owner) {
      await owner
        .send({
          embeds: [reportEmbed],
          files: [createAnimatedOrbAttachment()],
        })
        .catch(() => undefined);
    }
  } finally {
    setTimeout(() => {
      activeRestoreGuilds.delete(guild.id);
    }, 3_000);
  }
}

export function buildAntiNukeIncidentEmbed(
  guild: Guild,
  incident: AntiNukeIncident,
): EmbedBuilder {
  const s = incident.restoreSummary;
  const summaryLines = s
    ? [
        `• **Spam Channels Removed:** ${s.spamChannelsDeleted}`,
        `• **Spam Roles Removed:** ${s.spamRolesDeleted}`,
        `• **Rogue Webhooks Deleted:** ${s.rogueWebhooksDeleted}`,
        `• **Innocent Bans Reversed:** ${s.victimsUnbanned}`,
        `• **Roles Restored / Repaired:** ${s.rolesRestored} / ${s.rolesUpdated}`,
        `• **Categories Restored:** ${s.categoriesRestored}`,
        `• **Channels Restored / Repaired:** ${s.channelsRestored} / ${s.channelsUpdated}`,
        `• **Snapshot Restored:** \`${s.snapshotId}\``,
      ].join('\n')
    : 'Cleanup completed.';

  return new EmbedBuilder()
    .setColor(incident.restored ? EMBED_COLORS.EMERALD : EMBED_COLORS.CRIMSON)
    .setAuthor({ name: 'ZEROAUTH ANTI-NUKE • AUTOMATIC DEFENSE & RESTORE' })
    .setTitle(
      incident.restored
        ? '🛡️ Nuke Neutralized & Server Restored'
        : '🚨 Nuke Attempt Neutralized',
    )
    .setDescription(
      `ZeroAuth Security Bot detected an automated nuke attack in **${guild.name}**, removed the attacker & nuke artifacts, and rolled the server back to its pre-nuke snapshot.`,
    )
    .addFields(
      {
        name: '⚠️ Attacker (Nuke Source)',
        value: `<@${incident.executorId}> (\`${incident.executorTag}\` / \`${incident.executorId}\`)`,
        inline: false,
      },
      { name: '🔍 Trigger Reason', value: incident.triggerReason, inline: true },
      {
        name: '🔨 Attacker Action',
        value: incident.neutralizationAction,
        inline: true,
      },
      { name: '♻️ Server Restoration Summary', value: summaryLines, inline: false },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({
      text: 'ZeroAuth Security Bot • Discord retains channel structure & permissions; wiped message history cannot be recovered via API.',
    })
    .setTimestamp();
}

export async function handleAntiNukeAuditLogEntry(
  guild: Guild,
  entry: GuildAuditLogsEntry,
): Promise<void> {
  if (!isStrictOfficialGuild(guild.id)) {
    return;
  }
  if (activeRestoreGuilds.has(guild.id)) {
    return;
  }
  if (processedAuditIds.has(entry.id)) {
    return;
  }
  processedAuditIds.add(entry.id);
  if (processedAuditIds.size > 3_000) {
    const first = processedAuditIds.values().next().value;
    if (first) processedAuditIds.delete(first);
  }

  await loadAntiNukeState();
  const cfg = getGuildAntiNukeConfig(guild.id);
  if (!cfg.enabled) {
    return;
  }

  const executorId = entry.executorId ?? entry.executor?.id;
  if (!executorId || isWhitelistedActor(guild, executorId, cfg)) {
    return;
  }

  const executorTag = entry.executor?.tag || `User-${executorId.slice(-4)}`;
  const win = getOrCreateActorWindow(guild.id, executorId);

  let category: AntiNukeTriggerCategory | null = null;
  let detailReason = '';

  switch (entry.action) {
    case AuditLogEvent.ChannelDelete: {
      category = 'channelDelete';
      if (entry.targetId) win.deletedChannelIds.add(entry.targetId);
      detailReason = 'Mass Channel Deletion';
      break;
    }
    case AuditLogEvent.ChannelCreate: {
      category = 'channelCreate';
      if (entry.targetId) win.createdChannelIds.add(entry.targetId);
      detailReason = 'Mass Spam Channel Creation';
      break;
    }
    case AuditLogEvent.ChannelUpdate: {
      category = 'channelUpdate';
      detailReason = 'Mass Channel Modification / Vandalism';
      break;
    }
    case AuditLogEvent.RoleDelete: {
      category = 'roleDelete';
      if (entry.targetId) win.deletedRoleIds.add(entry.targetId);
      detailReason = 'Mass Role Deletion';
      break;
    }
    case AuditLogEvent.RoleCreate: {
      category = 'roleCreate';
      if (entry.targetId) win.createdRoleIds.add(entry.targetId);
      detailReason = 'Mass Spam Role Creation';
      break;
    }
    case AuditLogEvent.RoleUpdate: {
      const permChange = entry.changes?.find((c) => c.key === 'permissions');
      if (permChange) {
        const added = detectDangerousPermissionChange(
          String(permChange.old ?? '0'),
          String(permChange.new ?? '0'),
        );
        if (added.length > 0) {
          category = 'dangerousPermGrant';
          detailReason = `Dangerous permission grant on role (${added.join(', ')})`;
        }
      }
      break;
    }
    case AuditLogEvent.MemberRoleUpdate: {
      const addedRoles = entry.changes
        ?.filter((c) => c.key === '$add')
        .flatMap((c) => (Array.isArray(c.new) ? c.new : [])) as
        | Array<{ id?: string; name?: string }>
        | undefined;
      if (addedRoles && addedRoles.length > 0) {
        for (const item of addedRoles) {
          const roleObj = item?.id ? guild.roles.cache.get(item.id) : null;
          if (
            roleObj &&
            DANGEROUS_PERMISSION_FLAGS.some((f) => roleObj.permissions.has(f.bit))
          ) {
            category = 'dangerousPermGrant';
            detailReason = `Unauthorized dangerous role assignment (@${roleObj.name})`;
            break;
          }
        }
      }
      break;
    }
    case AuditLogEvent.MemberBanAdd: {
      category = 'memberBanOrKick';
      if (entry.targetId) win.bannedUserIds.add(entry.targetId);
      detailReason = 'Mass Member Ban Wave';
      break;
    }
    case AuditLogEvent.MemberKick: {
      category = 'memberBanOrKick';
      detailReason = 'Mass Member Kick Wave';
      break;
    }
    case AuditLogEvent.WebhookCreate: {
      category = 'webhookCreate';
      const extra = entry.extra as { channel?: { id?: string } } | null;
      if (extra?.channel?.id && isValidSnowflake(extra.channel.id)) {
        win.webhookChannelIds.add(extra.channel.id);
      }
      detailReason = 'Mass Rogue Webhook Creation';
      break;
    }
    case AuditLogEvent.GuildUpdate: {
      const nameChanged = entry.changes?.some((c) => c.key === 'name');
      if (nameChanged) {
        category = 'dangerousPermGrant'; // Immediate server hijack defense
        detailReason = 'Unauthorized Server Name Hijack';
      } else {
        category = 'guildUpdate';
        detailReason = 'Unauthorized Server Settings Tampering';
      }
      break;
    }
    case AuditLogEvent.BotAdd: {
      // Alert immediately when an unwhitelisted staff/admin invites a new bot
      const alertCh = await resolveSecurityAlertChannel(guild);
      if (alertCh) {
        await alertCh
          .send({
            embeds: [
              new EmbedBuilder()
                .setColor(EMBED_COLORS.AMBER)
                .setAuthor({ name: 'ZEROAUTH ANTI-NUKE • BOT ADD ALERT' })
                .setTitle('🤖 Unwhitelisted Bot Added to Server')
                .setDescription(
                  `<@${executorId}> added bot <@${entry.targetId}>. Auto-monitored by Anti-Nuke — if it touches channels, roles, or bans, it will be banned & rolled back immediately.`,
                )
                .setTimestamp(),
            ],
          })
          .catch(() => undefined);
      }
      return;
    }
    default:
      return;
  }

  if (!category) {
    return;
  }

  const threshold = cfg.thresholds[category] ?? DEFAULT_ANTINUKE_THRESHOLDS[category];
  const check = recordBurstAndCheckThreshold({
    guildId: guild.id,
    actorId: executorId,
    category,
    threshold,
    windowMs: cfg.burstWindowMs,
  });

  if (check.triggered) {
    await executeAntiNukeDefense({
      guild,
      executorId,
      executorTag,
      category,
      reason: `${detailReason} (${check.count}/${check.threshold} actions in ${Math.round(cfg.burstWindowMs / 1000)}s)`,
    });
  }
}

export async function handleAntiNukeFallbackAuditCheck(
  guild: Guild,
  expectedEvent: AuditLogEvent,
): Promise<void> {
  if (!isStrictOfficialGuild(guild.id) || activeRestoreGuilds.has(guild.id)) {
    return;
  }
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
    return;
  }
  const logs = await guild
    .fetchAuditLogs({ type: expectedEvent, limit: 3 })
    .catch(() => null);
  if (!logs) return;

  const now = Date.now();
  for (const entry of logs.entries.values()) {
    if (now - entry.createdTimestamp > 15_000) continue;
    await handleAntiNukeAuditLogEntry(guild, entry);
  }
}

export async function startAntiNukeWorker(client: Client): Promise<() => void> {
  await loadAntiNukeState();

  // Capture clean baseline snapshots for home guilds on boot
  for (const guild of client.guilds.cache.values()) {
    if (!isStrictOfficialGuild(guild.id)) continue;
    const res = await captureServerSnapshot(guild, {
      force: false,
      createdBy: 'auto',
      label: 'Startup Clean Baseline',
    });
    if (res.saved) {
      console.info(
        `[ZeroAuth Anti-Nuke] Captured pre-nuke baseline for "${guild.name}" (${res.snapshot?.channels.length ?? 0} channels, ${res.snapshot?.roles.length ?? 0} roles).`,
      );
    } else if (res.reason) {
      console.info(`[ZeroAuth Anti-Nuke] Baseline notice in "${guild.name}": ${res.reason}`);
    }
    lastSnapshotAttemptByGuild.set(guild.id, Date.now());
  }

  const timer = setInterval(async () => {
    for (const guild of client.guilds.cache.values()) {
      if (!isStrictOfficialGuild(guild.id)) continue;
      try {
        const res = await captureServerSnapshot(guild, {
          force: false,
          createdBy: 'auto',
          label: 'Auto Clean Baseline',
        });
        if (res.saved) {
          console.info(
            `[ZeroAuth Anti-Nuke] Refreshed clean snapshot ${res.snapshot?.id} for "${guild.name}".`,
          );
        }
      } catch (err) {
        const msg = redactSensitiveText(
          err instanceof Error ? err.message : 'Auto-snapshot error',
        );
        console.warn(`[ZeroAuth Anti-Nuke] Snapshot worker warning: ${msg}`);
      }
    }
  }, AUTO_SNAPSHOT_INTERVAL_MS);

  return () => clearInterval(timer);
}

export async function setAntiNukeEnabled(
  guildId: string,
  enabled: boolean,
): Promise<GuildAntiNukeConfig> {
  await loadAntiNukeState();
  const cfg = getGuildAntiNukeConfig(guildId);
  cfg.enabled = enabled;
  guildAntiNukeCache.set(guildId, cfg);
  await persistAntiNukeState();
  return cfg;
}

export async function setAntiNukePunishMode(
  guildId: string,
  mode: AntiNukePunishMode,
): Promise<GuildAntiNukeConfig> {
  await loadAntiNukeState();
  const cfg = getGuildAntiNukeConfig(guildId);
  cfg.punishMode = mode;
  guildAntiNukeCache.set(guildId, cfg);
  await persistAntiNukeState();
  return cfg;
}

export async function updateAntiNukeWhitelist(
  guildId: string,
  userId: string,
  action: 'add' | 'remove',
): Promise<GuildAntiNukeConfig> {
  await loadAntiNukeState();
  const cfg = getGuildAntiNukeConfig(guildId);
  if (action === 'add') {
    if (!cfg.whitelistedUserIds.includes(userId)) {
      cfg.whitelistedUserIds.push(userId);
    }
  } else {
    cfg.whitelistedUserIds = cfg.whitelistedUserIds.filter((id) => id !== userId);
  }
  guildAntiNukeCache.set(guildId, cfg);
  await persistAntiNukeState();
  return cfg;
}

export function buildAntiNukeStatusEmbed(guild: Guild): EmbedBuilder {
  const cfg = getGuildAntiNukeConfig(guild.id);
  const latestSnap = cfg.snapshots[0];
  const lastIncident = cfg.incidents[0];

  const whitelistDisplay =
    cfg.whitelistedUserIds.length > 0
      ? cfg.whitelistedUserIds.map((id) => `<@${id}>`).join(', ')
      : '`Owner + ZeroAuth Bots Only`';

  const snapshotDisplay = latestSnap
    ? `\`${latestSnap.id}\` (<t:${Math.floor(Date.parse(latestSnap.createdAt) / 1000)}:R> • ${latestSnap.channels.length} channels, ${latestSnap.roles.length} roles)`
    : '`None saved yet — run /antinuke snapshot`';

  const incidentDisplay = lastIncident
    ? `<@${lastIncident.executorId}> — ${lastIncident.triggerReason} (<t:${Math.floor(Date.parse(lastIncident.detectedAt) / 1000)}:R>)`
    : '`Zero nuke incidents detected`';

  return new EmbedBuilder()
    .setColor(cfg.enabled ? EMBED_COLORS.EMERALD : EMBED_COLORS.CRIMSON)
    .setAuthor({ name: 'ZEROAUTH SECURITY • ANTI-NUKE & RECOVERY' })
    .setTitle(
      cfg.enabled
        ? '🛡️ Anti-Nuke Auto-Defense: ACTIVE'
        : '⚠️ Anti-Nuke Auto-Defense: PAUSED',
    )
    .setDescription(
      'Automatically detects mass channel/role deletions, spam creation, rogue webhooks, mass bans, and dangerous role escalations — neutralizes the source and restores the server to its pre-nuke version.',
    )
    .addFields(
      {
        name: '⚡ Punish Mode',
        value:
          cfg.punishMode === 'ban'
            ? '`Strip Roles + Ban Nuker`'
            : '`Strip Roles + Quarantine`',
        inline: true,
      },
      {
        name: '♻️ Auto-Restore',
        value: cfg.autoRestore ? '`Enabled`' : '`Disabled`',
        inline: true,
      },
      {
        name: '📦 Saved Snapshots',
        value: `\`${cfg.snapshots.length}/${MAX_SNAPSHOTS_PER_GUILD}\``,
        inline: true,
      },
      {
        name: '🎯 Burst Thresholds',
        value: `ChanDel: \`${cfg.thresholds.channelDelete}\` • ChanSpam: \`${cfg.thresholds.channelCreate}\` • RoleDel: \`${cfg.thresholds.roleDelete}\` • Ban/Kick: \`${cfg.thresholds.memberBanOrKick}\` • Perms/Hijack: \`1\``,
        inline: false,
      },
      { name: '💎 Latest Clean Snapshot', value: snapshotDisplay, inline: false },
      { name: '✅ Whitelisted Admins/Bots', value: whitelistDisplay, inline: false },
      { name: '🚨 Latest Nuke Incident', value: incidentDisplay, inline: false },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

export function buildAntiNukeRestoreResultEmbed(
  summary: AntiNukeRestoreSummary,
): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(EMBED_COLORS.EMERALD)
    .setAuthor({ name: 'ZEROAUTH ANTI-NUKE • SERVER RESTORED' })
    .setTitle('♻️ Pre-Nuke Server Version Restored')
    .setDescription(
      `Successfully restored server roles, categories, channels, permissions, and ZeroAuth panel links from snapshot \`${summary.snapshotId}\`.`,
    )
    .addFields(
      { name: '🧹 Spam Channels Purged', value: `\`${summary.spamChannelsDeleted}\``, inline: true },
      { name: '🧹 Spam Roles Purged', value: `\`${summary.spamRolesDeleted}\``, inline: true },
      { name: '🪝 Webhooks Removed', value: `\`${summary.rogueWebhooksDeleted}\``, inline: true },
      { name: '🎭 Roles Restored / Fixed', value: `\`${summary.rolesRestored}\` / \`${summary.rolesUpdated}\``, inline: true },
      { name: '📁 Categories Restored', value: `\`${summary.categoriesRestored}\``, inline: true },
      { name: '💬 Channels Restored / Fixed', value: `\`${summary.channelsRestored}\` / \`${summary.channelsUpdated}\``, inline: true },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

export function getAntiNukeSummaryForConsole(): {
  enabledGuilds: number;
  totalSnapshots: number;
  latestSnapshotAt: string | null;
  totalIncidents: number;
  lastIncident: AntiNukeIncident | null;
} {
  let enabledGuilds = 0;
  let totalSnapshots = 0;
  let latestSnapshotAt: string | null = null;
  let totalIncidents = 0;
  let lastIncident: AntiNukeIncident | null = null;

  for (const cfg of guildAntiNukeCache.values()) {
    if (cfg.enabled) enabledGuilds += 1;
    totalSnapshots += cfg.snapshots.length;
    totalIncidents += cfg.incidents.length;

    const snap = cfg.snapshots[0];
    if (snap && (!latestSnapshotAt || snap.createdAt > latestSnapshotAt)) {
      latestSnapshotAt = snap.createdAt;
    }
    const inc = cfg.incidents[0];
    if (inc && (!lastIncident || inc.detectedAt > lastIncident.detectedAt)) {
      lastIncident = inc;
    }
  }

  return {
    enabledGuilds,
    totalSnapshots,
    latestSnapshotAt,
    totalIncidents,
    lastIncident,
  };
}
