import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  RoleSelectMenuBuilder,
} from 'discord.js';
import {
  ANIMATED_BANNER_ATTACHMENT_URL,
  ANIMATED_BANNER_FILENAME,
  ANIMATED_ORB_ATTACHMENT_URL,
  ANIMATED_ORB_FILENAME,
  getAnimatedPurpleBannerBuffer,
  getAnimatedPurpleOrbBuffer,
} from './animated-banner';
import { redactSensitiveText } from './config';
import type { CommandHelpItem } from './commands';
import type { GuildRoleSettings } from './guild-settings';
import { maskLicenseKey, sanitizeSafeHttpsUrl } from './permissions';
import {
  RateLimitExceededError,
  type RateLimitSnapshot,
} from './rate-limiter';
import type {
  BotStatusResponse,
  ClaimBotAttachResponse,
  GetLoaderResponse,
  GuildFailoverStatusResponse,
  LinkDiscordResponse,
  LookupKeyResponse,
  MintKeyResponse,
  PendingOtpItem,
  ResetHwidResponse,
  RevokeKeyResponse,
  ZeroAuthKeyDetails,
} from './types';
import { ZeroAuthApiError } from './zeroauth-client';

export const EMBED_COLORS = {
  PURPLE: 0x8b5cf6,
  ROYAL_PURPLE: 0x7c3aed,
  DEEP_PURPLE: 0x5b21b6,
  CYAN: 0x8b5cf6,
  OBSIDIAN: 0x5b21b6,
  EMERALD: 0x10b981,
  AMBER: 0xf59e0b,
  CRIMSON: 0xef4444,
  SLATE: 0x64748b,
} as const;

export const BUTTON_IDS = {
  GET_KEY: 'btn_get_key',
  REDEEM: 'za_btn_redeem',
  GET_SCRIPT: 'za_btn_getscript',
  RESET_HWID: 'za_btn_resethwid',
  MY_KEY: 'za_btn_mykey',
  QUICK_GUIDE: 'btn_quick_guide',
  REFRESH_PANEL: 'btn_refresh_panel',
} as const;

export function createAnimatedBannerAttachment(): AttachmentBuilder {
  return new AttachmentBuilder(getAnimatedPurpleBannerBuffer(), {
    name: ANIMATED_BANNER_FILENAME,
  });
}

export function createAnimatedOrbAttachment(): AttachmentBuilder {
  return new AttachmentBuilder(getAnimatedPurpleOrbBuffer(), {
    name: ANIMATED_ORB_FILENAME,
  });
}

export function buildAnimatedCommandStageEmbed(params: {
  title: string;
  subtitle: string;
  step?: 1 | 2;
}): EmbedBuilder {
  const step = params.step ?? 1;
  const bar = step === 1 ? '`🟪🟪⬛⬛⬛ 45%`' : '`🟪🟪🟪🟪🟪 95%`';
  return new EmbedBuilder()
    .setColor(step === 1 ? EMBED_COLORS.DEEP_PURPLE : EMBED_COLORS.ROYAL_PURPLE)
    .setAuthor({ name: 'ZEROAUTH ENGINE • PROCESSING' })
    .setTitle(params.title)
    .setDescription(`> ${bar} — ${params.subtitle}`)
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Animated Command Runtime' })
    .setTimestamp();
}

export const MODAL_IDS = {
  REDEEM_KEY: 'modal_redeem_key',
  REDEEM_KEY_INPUT: 'input_license_key',
  SET_PROJECT_KEY: 'modal_set_project_key',
  SET_PROJECT_KEY_INPUT: 'input_project_api_key',
} as const;

export const SETUP_IDS = {
  SELECT_BUYER: 'setup_select_buyer_role',
  SELECT_VERIFIED: 'setup_select_verified_role',
  SELECT_KEYGEN: 'setup_select_keygen_roles',
  BTN_SET_PROJECT_KEY: 'setup_btn_set_project_key',
  BTN_CLEAR_PROJECT_KEY: 'setup_btn_clear_project_key',
  BTN_AUTO_CREATE: 'setup_btn_auto_create_roles',
  BTN_CLEAR: 'setup_btn_clear_roles',
} as const;

export function resolveGetKeyUrl(
  status?: Partial<BotStatusResponse> | null,
  explicitUrl?: string | null,
): string | null {
  const candidate =
    explicitUrl?.trim() ||
    status?.portal?.getKeyUrl?.trim() ||
    status?.panel?.getKeyUrl?.trim();

  const safeCandidate = sanitizeSafeHttpsUrl(candidate);
  if (safeCandidate) {
    return safeCandidate;
  }

  const slug = status?.portal?.slug?.trim() || status?.project?.slug?.trim();
  if (slug) {
    return `https://key.zeroauth.dpdns.org/${encodeURIComponent(slug)}`;
  }

  return null;
}

function formatDurationLabel(status: BotStatusResponse): string {
  const rawDuration =
    status.panel?.keyDuration ??
    status.project.keyDuration ??
    status.project.keyDurationHours ??
    status.portal?.keyDurationHours;

  if (typeof status.project.keyDurationDays === 'number') {
    return `${status.project.keyDurationDays} day(s)`;
  }
  if (typeof rawDuration === 'number') {
    return `${rawDuration} hour(s)`;
  }
  if (typeof rawDuration === 'string' && rawDuration.trim()) {
    return rawDuration.trim();
  }
  return 'Configured per key';
}

function formatCooldownLabel(hours: number | null | undefined): string {
  if (hours === null || hours === undefined) {
    return 'Standard policy';
  }
  if (hours <= 0) {
    return 'No cooldown';
  }
  return `${hours} hour(s)`;
}

function formatUnixTimestamp(isoDate: string | null | undefined): string {
  if (!isoDate) {
    return 'Never (Permanent)';
  }
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) {
    return isoDate;
  }
  const unix = Math.floor(ms / 1000);
  return `<t:${unix}:f> (<t:${unix}:R>)`;
}

function formatDeviceQuota(key: ZeroAuthKeyDetails): string {
  const max = key.maxDevices ?? 1;
  const used =
    typeof key.usedDevices === 'number'
      ? key.usedDevices
      : typeof key.hwidCount === 'number'
        ? key.hwidCount
        : Array.isArray(key.boundDevices)
          ? key.boundDevices.length
          : Array.isArray(key.devices)
            ? key.devices.length
            : typeof key.boundDevices === 'number'
              ? key.boundDevices
              : 0;

  return `${used} / ${max} device(s)`;
}

export function buildPanelBootEmbed(hubName: string, stage: 1 | 2): EmbedBuilder {
  const isFirst = stage === 1;
  return new EmbedBuilder()
    .setColor(isFirst ? EMBED_COLORS.DEEP_PURPLE : EMBED_COLORS.ROYAL_PURPLE)
    .setAuthor({ name: 'ZEROAUTH SECURITY • CONTROL CENTER' })
    .setTitle(
      isFirst
        ? `⚡ ${hubName} • Initializing Panel...`
        : `✨ ${hubName} • Syncing Live Telemetry...`,
    )
    .setDescription(
      isFirst
        ? '> `🟪🟪🟪⬛⬛ 55%` — Establishing ZeroAuth Gateway handshake...'
        : '> `🟪🟪🟪🟪🟪 95%` — Mounting interactive license & loader controls...',
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Purple Edition • Preparing Interactive Panel' })
    .setTimestamp();
}

export function buildControlPanelEmbed(status: BotStatusResponse): EmbedBuilder {
  const hubName = status.project?.name?.trim() || 'ZeroAuth Script Hub';
  const keyMode =
    status.panel?.keyMode || status.project?.keyMode || 'Standard License';
  const durationLabel = formatDurationLabel(status);
  const cooldownHours =
    status.panel?.hwidResetCooldownHours ?? status.project?.hwidResetCooldownHours;
  const activeScripts = (status.activeScripts ?? status.scripts ?? []).filter(
    (s) => s.active !== false && s.isActive !== false,
  );

  const metrics = status.metrics ?? status.stats;
  const syncedUnix = Math.floor(Date.now() / 1000);
  const customDescription =
    status.panel?.description?.trim() ||
    'Activate your license key, fetch your personalized Roblox loadstring, or manage HWID device slots securely below.';

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH SECURITY • INTERACTIVE CONTROL CENTER' })
    .setTitle(`⚡ ${hubName} • Control Panel`)
    .setDescription(
      `> ${customDescription}\n\n🟣 **Gateway Online** · Synced <t:${syncedUnix}:R> · 🔒 *Scripts & personal keys stay private*`,
    )
    .addFields(
      { name: '🏷️ Hub Name', value: `\`${hubName}\``, inline: true },
      { name: '🔐 Key Mode', value: `\`${keyMode}\``, inline: true },
      { name: '⏱️ Key Duration', value: `\`${durationLabel}\``, inline: true },
      {
        name: '🛡️ HWID Cooldown',
        value: `\`${formatCooldownLabel(cooldownHours)}\``,
        inline: true,
      },
      {
        name: '📜 Active Scripts',
        value: `\`${metrics?.activeScripts ?? activeScripts.length}\``,
        inline: true,
      },
      {
        name: '🌐 Portal Slug',
        value: `\`${status.project?.slug || status.portal?.slug || 'default'}\``,
        inline: true,
      },
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth • 100% Free Forever • Scripts & personal keys stay private' })
    .setTimestamp();
}

export function buildPanelComponents(
  getKeyUrl: string | null,
): ActionRowBuilder<ButtonBuilder>[] {
  const getKeyButton = getKeyUrl
    ? new ButtonBuilder()
        .setLabel('Get Key')
        .setEmoji('✨')
        .setStyle(ButtonStyle.Link)
        .setURL(getKeyUrl)
    : new ButtonBuilder()
        .setCustomId(BUTTON_IDS.GET_KEY)
        .setLabel('Get Key')
        .setEmoji('✨')
        .setStyle(ButtonStyle.Secondary);

  const primaryRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    getKeyButton,
    new ButtonBuilder()
      .setCustomId(BUTTON_IDS.REDEEM)
      .setLabel('Redeem Key')
      .setEmoji('🔑')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(BUTTON_IDS.GET_SCRIPT)
      .setLabel('Get Script')
      .setEmoji('📜')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(BUTTON_IDS.RESET_HWID)
      .setLabel('Reset HWID')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(BUTTON_IDS.MY_KEY)
      .setLabel('My Key')
      .setEmoji('🪪')
      .setStyle(ButtonStyle.Secondary),
  );

  return [primaryRow];
}

export function buildRedeemSuccessEmbed(params: {
  result: LinkDiscordResponse;
  discordUserId: string;
  maskedKey: string;
  roleNote?: string;
  roleAssigned: boolean;
  assignedRoleIds?: string[];
}): EmbedBuilder {
  const keyInfo = params.result.linkedKey ?? params.result.key;
  const hubName = params.result.project?.name || 'ZeroAuth Hub';
  const roleDisplay =
    params.roleAssigned && params.assignedRoleIds && params.assignedRoleIds.length > 0
      ? params.assignedRoleIds.map((id) => `<@&${id}>`).join(' ')
      : params.roleAssigned
        ? 'Active'
        : params.roleNote || 'Not assigned';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.ROYAL_PURPLE)
    .setTitle('✅ License Verified & Redeemed')
    .setDescription(
      `<@${params.discordUserId}> verified their license key for **${hubName}**.`,
    )
    .addFields(
      { name: 'Key (Masked)', value: `\`${params.maskedKey}\``, inline: true },
      {
        name: 'Type',
        value: `\`${keyInfo?.type ?? 'Licensed'}\``,
        inline: true,
      },
      {
        name: 'Assigned Role(s)',
        value: roleDisplay,
        inline: true,
      },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'Use Get Script or /getscript to privately retrieve your Roblox loader.' })
    .setTimestamp();

  if (keyInfo?.expiresAt) {
    embed.addFields({
      name: 'Expires',
      value: formatUnixTimestamp(keyInfo.expiresAt),
      inline: false,
    });
  }

  return embed;
}

export function buildLoaderEmbed(data: GetLoaderResponse): EmbedBuilder {
  const hubName = data.project?.name || 'ZeroAuth Hub';
  const scriptLabel = data.script?.name
    ? `${data.script.name}${data.script.id ? ` (${data.script.id})` : ''}`
    : data.script?.id || 'Default Loader';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setTitle(`📜 ${hubName} • Personalized Loader`)
    .setDescription(
      `Copy and execute the 1-line Lua loader below inside your Roblox executor:\n\`\`\`lua\n${data.loadstring}\n\`\`\``,
    )
    .addFields(
      { name: 'Script', value: `\`${scriptLabel}\``, inline: true },
      {
        name: 'Linked Key',
        value:
          typeof data.linkedKey === 'string'
            ? `\`${maskLicenseKey(data.linkedKey)}\``
            : `\`${maskLicenseKey(data.linkedKey?.licenseKey ?? data.linkedKey?.keyCode ?? data.linkedKey?.key ?? data.linkedKey?.maskedKey)}\``,
        inline: true,
      },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'Keep this loadstring private — it is tied to your license.' })
    .setTimestamp();

  if (data.getKeyUrl) {
    embed.addFields({
      name: 'Get-Key Portal',
      value: `[Open Portal](${data.getKeyUrl})`,
      inline: true,
    });
  }

  return embed;
}

export function buildResetHwidSuccessEmbed(
  result: ResetHwidResponse,
  isAdminBypass: boolean,
): EmbedBuilder {
  const cleared = result.clearedDevices ?? result.clearedCount;
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.ROYAL_PURPLE)
    .setTitle(isAdminBypass ? '🛠️ Admin HWID Reset Complete' : '🔄 HWID Reset Complete')
    .setDescription(
      result.message ||
        'All bound HWID devices have been cleared. Your next script execution will bind your current device.',
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();

  if (typeof cleared === 'number') {
    embed.addFields({
      name: 'Cleared Devices',
      value: `\`${cleared}\``,
      inline: true,
    });
  }

  if (result.nextResetAt) {
    embed.addFields({
      name: 'Next Eligible Reset',
      value: formatUnixTimestamp(result.nextResetAt),
      inline: true,
    });
  } else if (typeof result.hwidResetCooldownHours === 'number') {
    embed.addFields({
      name: 'Cooldown Rule',
      value: `\`${result.hwidResetCooldownHours} hour(s)\``,
      inline: true,
    });
  }

  return embed;
}

export function buildLookupEmbed(
  data: LookupKeyResponse,
  isAdminView: boolean,
): EmbedBuilder {
  const key = data.key ?? data.linkedKey;
  if (!key || data.found === false) {
    return new EmbedBuilder()
      .setColor(EMBED_COLORS.AMBER)
      .setTitle('🔎 No Linked License Found')
      .setDescription(
        isAdminView
          ? 'No ZeroAuth license key matched that Discord user or key string.'
          : 'You do not have a linked license key yet. Click **Redeem Key** or **Get Free Key** on the panel.',
      )
      .setTimestamp();
  }

  const rawKey = key.licenseKey ?? key.keyCode ?? key.key ?? key.maskedKey;
  const displayedKey = isAdminView
    ? rawKey || 'Unknown'
    : maskLicenseKey(rawKey);
  const statusText = (key.status || (key.revoked ? 'revoked' : key.expired ? 'expired' : 'active')).toUpperCase();
  const linkedDiscordUserId = key.discordUserId ?? data.discordLink?.discordUserId;

  const color =
    statusText === 'ACTIVE'
      ? EMBED_COLORS.PURPLE
      : statusText === 'REVOKED'
        ? EMBED_COLORS.CRIMSON
        : EMBED_COLORS.AMBER;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(isAdminView ? '🛡️ Staff Key Inspection' : '🪪 My License Details')
    .addFields(
      { name: 'License Key', value: `\`${displayedKey}\``, inline: true },
      { name: 'Status', value: `\`${statusText}\``, inline: true },
      { name: 'Type', value: `\`${key.type ?? 'Unknown'}\``, inline: true },
      {
        name: 'Device Quota',
        value: `\`${formatDeviceQuota(key)}\``,
        inline: true,
      },
      {
        name: 'Discord Link',
        value: linkedDiscordUserId
          ? `<@${linkedDiscordUserId}>`
          : '`Unlinked`',
        inline: true,
      },
      {
        name: 'Expires',
        value: formatUnixTimestamp(key.expiresAt),
        inline: false,
      },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();

  if (key.nextResetAt) {
    embed.addFields({
      name: 'HWID Reset Available',
      value: formatUnixTimestamp(key.nextResetAt),
      inline: true,
    });
  }

  return embed;
}

export function buildGetKeyEmbed(
  hubName: string,
  getKeyUrl: string | null,
): { embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] } {
  if (!getKeyUrl) {
    return {
      embed: new EmbedBuilder()
        .setColor(EMBED_COLORS.AMBER)
        .setTitle('🔑 Free Key Portal Unavailable')
        .setDescription(
          `The Get-Key checkpoint portal for **${hubName}** is not currently configured.`,
        )
        .setTimestamp(),
      components: [],
    };
  }

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setTitle(`🔑 ${hubName} • Get Free Key`)
    .setDescription(
      'Complete the checkpoint verification on the official ZeroAuth portal below to receive your key, then redeem it using `/redeem`.',
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Open Get-Key Portal')
      .setStyle(ButtonStyle.Link)
      .setURL(getKeyUrl),
  );

  return { embed, components: [row] };
}

export function extractMintedKeys(result: MintKeyResponse): string[] {
  const rawList = result.keys ?? result.createdKeys ?? [];
  return rawList
    .map((item) =>
      typeof item === 'string'
        ? item
        : item.licenseKey ?? item.keyCode ?? item.key ?? '',
    )
    .filter(Boolean);
}

export function buildMintKeysEmbed(
  result: MintKeyResponse,
  dmNote?: string,
): EmbedBuilder {
  const formattedKeys = extractMintedKeys(result);

  const keyBlock =
    formattedKeys.length > 0
      ? `\`\`\`\n${formattedKeys.join('\n')}\n\`\`\``
      : '`Keys created, but none were returned in the payload.`';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.ROYAL_PURPLE)
    .setTitle(`✨ Minted ${formattedKeys.length || 1} License Key(s)`)
    .setDescription(keyBlock)
    .addFields(
      { name: 'Type', value: `\`${result.type ?? 'timed'}\``, inline: true },
      {
        name: 'Max Devices',
        value: `\`${result.maxDevices ?? 1}\``,
        inline: true,
      },
      {
        name: 'Duration',
        value:
          result.type === 'permanent'
            ? '`Lifetime`'
            : typeof result.durationHours === 'number'
              ? `\`${result.durationHours} hour(s)\``
              : `\`${result.durationDays ?? 'Default'} day(s)\``,
        inline: true,
      },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({
      text: 'Members redeem these keys using /redeem <key> or the panel Redeem button.',
    })
    .setTimestamp();

  if (result.discordUserId) {
    embed.addFields({
      name: 'Pre-Linked User',
      value: `<@${result.discordUserId}>`,
      inline: true,
    });
  }

  if (dmNote) {
    embed.addFields({
      name: 'Recipient Delivery',
      value: dmNote,
      inline: true,
    });
  }

  return embed;
}

export function buildMintedKeyRecipientDmEmbed(params: {
  keys: string[];
  type: string;
  durationHours?: number;
  durationDays?: number;
  hubName?: string;
}): EmbedBuilder {
  const hubLabel = params.hubName?.trim() || 'ZeroAuth Hub';
  const durationLabel =
    params.type === 'permanent'
      ? 'Lifetime'
      : typeof params.durationHours === 'number'
        ? `${params.durationHours} hour(s)`
        : `${params.durationDays ?? 30} day(s)`;

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setTitle(`🔑 Your ${hubLabel} License Key`)
    .setDescription(
      `An authorized staff member generated a **${params.type}** key (${durationLabel}) for you.\n\`\`\`\n${params.keys.join('\n')}\n\`\`\`\nRun **\`/redeem <key>\`** in the server (or click **Redeem Key** on the panel) to link it to your Discord account and unlock your script loader.`,
    )
    .setFooter({ text: 'ZeroAuth Licensing • Keep your license key private' })
    .setTimestamp();
}

export function buildRevokeSuccessEmbed(
  result: RevokeKeyResponse,
  licenseKey: string,
): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(EMBED_COLORS.CRIMSON)
    .setTitle('🚫 License Key Revoked')
    .setDescription(
      result.message ||
        `Key \`${maskLicenseKey(licenseKey)}\` has been permanently revoked and can no longer authenticate.`,
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setTimestamp();
}

function formatUptimeDuration(uptimeMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(uptimeMs / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(' ');
}

export interface BotRuntimeTelemetry {
  uptimeMs?: number;
  apiLatencyMs?: number;
  gatewayPingMs?: number;
  failover?: GuildFailoverStatusResponse | null;
  rateLimit?: RateLimitSnapshot | null;
}

export function buildBotStatusEmbed(
  status: BotStatusResponse,
  telemetry: BotRuntimeTelemetry = {},
): EmbedBuilder {
  const scripts = status.activeScripts ?? status.scripts ?? [];
  const scriptLines =
    scripts.length > 0
      ? scripts
          .slice(0, 10)
          .map(
            (s) =>
              `• **${s.name}** (\`${s.id}\`) — ${s.active === false || s.isActive === false ? 'Inactive' : 'Active'}`,
          )
          .join('\n')
      : 'No scripts reported.';

  const portalUrl = resolveGetKeyUrl(status);
  const uptimeMs = telemetry.uptimeMs ?? Math.round(process.uptime() * 1000);
  const startedUnix = Math.floor((Date.now() - uptimeMs) / 1000);
  const apiHealthy = status.ok !== false;
  const apiHealthLabel = apiHealthy
    ? typeof telemetry.apiLatencyMs === 'number'
      ? `🟢 Healthy (${telemetry.apiLatencyMs}ms)`
      : '🟢 Healthy'
    : '🟡 Degraded';
  const gatewayLabel =
    typeof telemetry.gatewayPingMs === 'number' && telemetry.gatewayPingMs >= 0
      ? `${telemetry.gatewayPingMs}ms`
      : 'Connected';

  const gs = telemetry.failover
    ? (telemetry.failover.guildStatus ?? telemetry.failover)
    : null;
  const failoverLabel = gs
    ? gs.isFailover || gs.activeSlot === 'backup'
      ? `⚠️ Backup Failover (${gs.activeGuildName || gs.activeGuildId || 'backup'})`
      : `🟢 Primary (${gs.activeGuildName || gs.activeGuildId || 'main'})`
    : 'Not queried';

  const rateLimitLabel = telemetry.rateLimit
    ? telemetry.rateLimit.backoffRemainingSeconds > 0
      ? `⚠️ Backoff (${telemetry.rateLimit.backoffRemainingSeconds}s)`
      : `${telemetry.rateLimit.usedLastMinute} / ${telemetry.rateLimit.maxPerMinute} req/min`
    : 'Active';

  const metrics = status.metrics ?? status.stats;

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.DEEP_PURPLE)
    .setAuthor({ name: 'ZEROAUTH TELEMETRY • LIVE DIAGNOSTICS' })
    .setTitle(`📡 ${status.project.name} • ZeroAuth Bot Status`)
    .setDescription(
      `> Live operational telemetry for **${status.project.name}** (\`${status.project.id}\`).`,
    )
    .addFields(
      { name: 'API Health', value: `\`${apiHealthLabel}\``, inline: true },
      {
        name: 'Bot Uptime',
        value: `\`${formatUptimeDuration(uptimeMs)}\` (<t:${startedUnix}:R>)`,
        inline: true,
      },
      { name: 'Gateway Ping', value: `\`${gatewayLabel}\``, inline: true },
      {
        name: 'Total Keys Issued',
        value: `\`${metrics?.totalKeys ?? 0}\``,
        inline: true,
      },
      {
        name: 'Active / Linked',
        value: `\`${metrics?.activeKeys ?? 0} / ${metrics?.linkedKeys ?? 0}\``,
        inline: true,
      },
      {
        name: 'Bound Devices',
        value: `\`${metrics?.boundDevices ?? metrics?.totalDevices ?? 0}\``,
        inline: true,
      },
      { name: 'Server Routing', value: `\`${failoverLabel}\``, inline: true },
      { name: 'Rate Limiter', value: `\`${rateLimitLabel}\``, inline: true },
      { name: 'Portal Slug', value: `\`${status.project.slug}\``, inline: true },
      {
        name: 'Key Mode',
        value: `\`${status.project.keyMode || status.panel?.keyMode || 'Standard'}\``,
        inline: true,
      },
      {
        name: 'HWID Cooldown',
        value: `\`${formatCooldownLabel(status.project.hwidResetCooldownHours)}\``,
        inline: true,
      },
      {
        name: 'Get-Key Portal',
        value:
          status.portal?.enabled === false
            ? '`Disabled`'
            : portalUrl
              ? `[Enabled](${portalUrl})`
              : '`Enabled`',
        inline: true,
      },
      {
        name: 'Active Scripts',
        value: scriptLines,
        inline: false,
      },
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Bot API • Purple Theme Telemetry' })
    .setTimestamp();
}

export function buildScriptsCatalogEmbed(status: BotStatusResponse): EmbedBuilder {
  const scripts = status.activeScripts ?? status.scripts ?? [];
  const hubName = status.project?.name?.trim() || 'ZeroAuth Hub';
  const portalUrl = resolveGetKeyUrl(status);

  const lines =
    scripts.length > 0
      ? scripts.slice(0, 15).map((s) => {
          const isOnline = s.active !== false && s.isActive !== false;
          const badge = isOnline ? '🟢 Active' : '🔴 Maintenance';
          const ver = s.version ? ` \`v${s.version}\`` : '';
          const desc = s.description?.trim()
            ? `\n   _${s.description.trim().slice(0, 110)}_`
            : '';
          return `• **${s.name}**${ver} — ${badge} · ID: \`${s.id}\`${desc}`;
        })
      : ['No scripts are published on this project hub yet.'];

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH HUB • SCRIPT CATALOG' })
    .setTitle(`📜 ${hubName} Supported Scripts`)
    .setDescription(lines.join('\n'))
    .addFields({
      name: '⚡ How to Load',
      value:
        'Redeem a key with `/redeem <key>` (or pair via `/verify`), then run `/getscript` (or `/getscript script_id:<id>`) to receive your private 1-line loader.',
      inline: false,
    })
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Script Catalog' })
    .setTimestamp();

  if (portalUrl) {
    embed.addFields({
      name: '🔑 Get-Key Portal',
      value: `[Open Portal](${portalUrl})`,
      inline: true,
    });
  }

  return embed;
}

function formatCommandList(commands: CommandHelpItem[]): string {
  if (commands.length === 0) {
    return 'None available.';
  }
  const lines = commands.map(
    (cmd) => `• \`${cmd.usage}\`\n  ${cmd.description}`,
  );
  const joined = lines.join('\n');
  return joined.length <= 1024 ? joined : `${joined.slice(0, 1020)}...`;
}

export function buildHelpEmbed(params: {
  hubName?: string;
  isAdmin: boolean;
  isHomeGuild: boolean;
  userCommands: CommandHelpItem[];
  adminCommands: CommandHelpItem[];
}): EmbedBuilder {
  const hubLabel = params.hubName?.trim() || 'ZeroAuth Hub';

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setTitle(`📘 ${hubLabel} • Command Reference`)
    .setDescription(
      'Dynamic directory of ZeroAuth slash commands. Sensitive commands (`/redeem`, `/getscript`, `/mykey`, `/genkey`, `/lookup`, `/setup`, `/verify`) always stay private (ephemeral).',
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .addFields({
      name: '👤 Member & Onboarding Commands',
      value: formatCommandList(params.userCommands),
      inline: false,
    })
    .addFields({
      name: params.isAdmin
        ? '👑 Server Owner Commands (Verified)'
        : '👑 Server Owner Commands',
      value: formatCommandList(params.adminCommands),
      inline: false,
    });

  return embed
    .setFooter({
      text: 'ZeroAuth Bot • Purple Theme • Configure your server anytime with /setup',
    })
    .setTimestamp();
}


function formatRemainingDuration(remainingMs: number): string {
  const totalMinutes = Math.max(1, Math.floor(remainingMs / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0
      ? `${days} day(s), ${remHours} hour(s)`
      : `${days} day(s)`;
  }
  if (hours > 0) {
    return minutes > 0
      ? `${hours} hour(s), ${minutes} min(s)`
      : `${hours} hour(s)`;
  }
  return `${minutes} minute(s)`;
}

export function buildExpiryWarningDmEmbed(params: {
  hubName?: string;
  license: ZeroAuthKeyDetails;
  expiresAtMs: number;
  nowMs?: number;
  warningWindowHours?: number;
  getKeyUrl?: string | null;
}): { embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] } {
  const hubLabel = params.hubName?.trim() || 'ZeroAuth Hub';
  const nowMs = params.nowMs ?? Date.now();
  const remainingMs = Math.max(60_000, params.expiresAtMs - nowMs);
  const expiresUnix = Math.floor(params.expiresAtMs / 1000);
  const rawKey = params.license.licenseKey || params.license.key;
  const maskedKey = params.license.maskedKey || maskLicenseKey(rawKey);
  const keyTypeLabel = params.license.type
    ? params.license.type.charAt(0).toUpperCase() + params.license.type.slice(1)
    : 'Standard';
  const windowHours = params.warningWindowHours ?? 48;
  const safeGetKeyUrl = sanitizeSafeHttpsUrl(params.getKeyUrl);

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.AMBER)
    .setTitle(`⏳ ${hubLabel} • License Expiring Soon`)
    .setDescription(
      `Your **${keyTypeLabel}** key for **${hubLabel}** is expiring within **${windowHours} hours** (<t:${expiresUnix}:R>). Grab a fresh free key before expiration to keep uninterrupted script access.`,
    )
    .addFields(
      { name: 'License Key', value: `\`${maskedKey}\``, inline: true },
      { name: 'Key Type', value: `\`${keyTypeLabel}\``, inline: true },
      {
        name: 'Time Remaining',
        value: `\`${formatRemainingDuration(remainingMs)}\``,
        inline: true,
      },
      {
        name: 'Expires At',
        value: `<t:${expiresUnix}:f> (<t:${expiresUnix}:R>)`,
        inline: false,
      },
      {
        name: 'How to Refresh Free Key',
        value: safeGetKeyUrl
          ? 'Use the **Get Free Key** button below or ask your hub owner for a new free key and run **`/redeem <key>`** in Discord.'
          : 'Generate a new free key from the portal or hub owner and run **`/redeem <key>`** in Discord.',
        inline: false,
      },
    )
    .setFooter({
      text: 'ZeroAuth Free Forever • Automated 48h Expiration Reminder',
    })
    .setTimestamp();

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (safeGetKeyUrl) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setLabel('Get Free Key')
          .setStyle(ButtonStyle.Link)
          .setURL(safeGetKeyUrl),
      ),
    );
  }

  return { embed, components };
}

export function buildSetupRolesPanel(params: {
  guildName: string;
  settings: GuildRoleSettings;
  notice?: string;
  hubName?: string | null;
}): {
  embed: EmbedBuilder;
  components: Array<
    ActionRowBuilder<RoleSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>
  >;
} {
  const buyerValue = params.settings.buyerRoleId
    ? `<@&${params.settings.buyerRoleId}>`
    : '`Not configured`';
  const verifiedValue = params.settings.verifiedRoleId
    ? `<@&${params.settings.verifiedRoleId}>`
    : '`Not configured`';
  const keyGenValue =
    params.settings.allowedKeyGenRoleIds.length > 0
      ? params.settings.allowedKeyGenRoleIds.map((id) => `<@&${id}>`).join(', ')
      : '`Server Owner only`';
  const projectLinkValue = params.hubName?.trim()
    ? `🟢 **${params.hubName.trim()}**`
    : '`Auto-linked via ZeroAuth`';
  const panelChannelValue = params.settings.panelChannelId
    ? `<#${params.settings.panelChannelId}>`
    : '`Current channel (on /panel)`';
  const ownerValue = params.settings.ownerDiscordUserId
    ? `<@${params.settings.ownerDiscordUserId}>`
    : '`Server Owner`';

  const descriptionLines = [
    `Configure **${params.guildName}** directly below — your ZeroAuth project syncs automatically with this server's owner & guild ID (100% Free Forever).`,
  ];
  if (params.notice) {
    descriptionLines.push(`> ${params.notice}`);
  }

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH SELF-SERVICE • SERVER CONFIGURATION' })
    .setTitle('🛠️ ZeroAuth Server Setup')
    .setDescription(descriptionLines.join('\n\n'))
    .addFields(
      {
        name: '🔗 ZeroAuth Project',
        value: projectLinkValue,
        inline: true,
      },
      {
        name: '👑 Bound Server Owner',
        value: ownerValue,
        inline: true,
      },
      {
        name: '📢 Default Panel Channel',
        value: panelChannelValue,
        inline: true,
      },
      {
        name: '✅ Verified Role (Optional)',
        value: verifiedValue,
        inline: true,
      },
      {
        name: '🔑 Buyer Role (`/redeem`)',
        value: buyerValue,
        inline: true,
      },
      {
        name: '🛡️ Certified Staff Roles',
        value: keyGenValue,
        inline: true,
      },
    )
    .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
    .setFooter({
      text: 'ZeroAuth Bot • Server Owner Only • Auto-synced with ZeroAuth',
    })
    .setTimestamp();

  const buyerMenu = new RoleSelectMenuBuilder()
    .setCustomId(SETUP_IDS.SELECT_BUYER)
    .setPlaceholder('Select Script User Role (assigned on /redeem)')
    .setMinValues(0)
    .setMaxValues(1);
  if (params.settings.buyerRoleId) {
    buyerMenu.setDefaultRoles([params.settings.buyerRoleId]);
  }

  const verifiedMenu = new RoleSelectMenuBuilder()
    .setCustomId(SETUP_IDS.SELECT_VERIFIED)
    .setPlaceholder('Select Verified Role (your verified member role)')
    .setMinValues(0)
    .setMaxValues(1);
  if (params.settings.verifiedRoleId) {
    verifiedMenu.setDefaultRoles([params.settings.verifiedRoleId]);
  }

  const keyGenMenu = new RoleSelectMenuBuilder()
    .setCustomId(SETUP_IDS.SELECT_KEYGEN)
    .setPlaceholder('Select Certified Staff Role(s) (Server Owner only)')
    .setMinValues(0)
    .setMaxValues(10);
  if (params.settings.allowedKeyGenRoleIds.length > 0) {
    keyGenMenu.setDefaultRoles(params.settings.allowedKeyGenRoleIds.slice(0, 10));
  }

  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(SETUP_IDS.BTN_AUTO_CREATE)
      .setLabel('Auto-Create Roles')
      .setEmoji('✨')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(SETUP_IDS.BTN_CLEAR)
      .setLabel('Clear Roles')
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Danger),
  );

  return {
    embed,
    components: [
      new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(verifiedMenu),
      new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(buyerMenu),
      new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(keyGenMenu),
      buttons,
    ],
  };
}

export function buildOtpDmEmbed(item: PendingOtpItem): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const expiresUnix = item.expiresAt
    ? Math.floor(Date.parse(item.expiresAt) / 1000)
    : Math.floor(Date.now() / 1000) + 600;
  const validExpiry = !Number.isNaN(expiresUnix);
  const resolvedGuildName =
    item.activeGuildName?.trim() ||
    item.guildStatus?.activeGuildName?.trim() ||
    'ZeroAuth Community Server';
  const resolvedInviteUrl =
    item.activeInviteUrl ?? item.guildStatus?.activeInviteUrl;
  const resolvedIsFailover = Boolean(
    item.isFailover ?? item.guildStatus?.isFailover,
  );

  const greetingName = item.displayName?.trim() || item.discordUsername?.trim();
  const introLine = item.emailPreview
    ? `Hi **${greetingName || 'Developer'}**, enter this 6-digit OTP inside ZeroAuth to finish linking your Discord account to **${item.emailPreview}**:`
    : 'Use the 6-digit verification code below on the ZeroAuth onboarding gate to finish linking your Discord account:';

  const descriptionLines = [
    introLine,
    `\`\`\`\n${item.otpCode}\n\`\`\``,
    validExpiry
      ? `This code expires <t:${expiresUnix}:R> (10 minutes).`
      : 'This code expires in 10 minutes.',
  ];

  if (resolvedIsFailover) {
    descriptionLines.push(
      `⚠️ **Backup Failover Active**: You are being routed to our Backup Server (**${resolvedGuildName}**).`,
    );
  }

  const safeInviteUrl = sanitizeSafeHttpsUrl(resolvedInviteUrl);
  const safeGuildLabel = resolvedGuildName.replace(/[\[\]()\r\n]/g, '');

  const embed = new EmbedBuilder()
    .setColor(resolvedIsFailover ? EMBED_COLORS.AMBER : EMBED_COLORS.PURPLE)
    .setTitle('🔐 ZeroAuth Verification Code')
    .setDescription(descriptionLines.join('\n\n'))
    .addFields({
      name: resolvedIsFailover ? 'Active Backup Server' : 'Active Community Server',
      value: safeInviteUrl
        ? `[Join ${safeGuildLabel}](${safeInviteUrl})`
        : `**${safeGuildLabel}**`,
      inline: false,
    })
    .setFooter({ text: 'ZeroAuth Onboarding • Never share this OTP code' })
    .setTimestamp();

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (safeInviteUrl) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setLabel(`Join ${safeGuildLabel}`.slice(0, 80))
          .setStyle(ButtonStyle.Link)
          .setURL(safeInviteUrl),
      ),
    );
  }

  return { embed, components };
}

export function buildVerifyPairingEmbed(params: {
  discordUserId: string;
  pairCode: string;
  result: ClaimBotAttachResponse;
  dmDelivered?: boolean;
}): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const { discordUserId, pairCode, result, dmDelivered } = params;
  const resolvedGuildName =
    result.activeGuildName?.trim() ||
    result.guildStatus?.activeGuildName?.trim() ||
    'ZeroAuth Community Server';
  const safeGuildLabel = resolvedGuildName.replace(/[\[\]()\r\n]/g, '');
  const safeInviteUrl = sanitizeSafeHttpsUrl(
    result.activeInviteUrl ?? result.guildStatus?.activeInviteUrl,
  );
  const resolvedIsFailover = Boolean(
    result.isFailover ?? result.guildStatus?.isFailover,
  );
  const expiresUnix = result.expiresAt ? Math.floor(Date.parse(result.expiresAt) / 1000) : NaN;
  const hasValidExpiry = !Number.isNaN(expiresUnix);

  const descriptionLines: string[] = [];

  if (result.otpCode) {
    descriptionLines.push(
      result.emailPreview
        ? `Paired <@${discordUserId}> with **${result.emailPreview}** using \`${pairCode}\`.`
        : `Paired <@${discordUserId}> with ZeroAuth using \`${pairCode}\`.`,
    );
    if (dmDelivered) {
      descriptionLines.push(
        '📬 Your **6-digit verification OTP** has been sent to your **Discord DM**. Check your DMs and enter it on the ZeroAuth screen to finish linking.',
      );
    } else {
      descriptionLines.push(
        '⚠️ Could not send a Discord DM (your DMs appear closed), so here is your private 6-digit verification OTP directly:',
      );
      descriptionLines.push(`\`\`\`\n${result.otpCode}\n\`\`\``);
    }
    descriptionLines.push(
      hasValidExpiry
        ? `Expires <t:${expiresUnix}:R> — enter these 6 digits on ZeroAuth to complete setup.`
        : 'Enter these 6 digits on the ZeroAuth screen to finish linking your account.',
    );
  } else {
    descriptionLines.push(
      result.emailPreview
        ? `Paired <@${discordUserId}> with **${result.emailPreview}** using \`${pairCode}\`.`
        : `Paired <@${discordUserId}> with ZeroAuth using \`${pairCode}\`.`,
    );
    descriptionLines.push(
      result.message?.trim() ||
        'Your 6-digit verification OTP is being dispatched to your **Discord DM** right now. Check your DMs with ZeroAuth and enter the code on the website.',
    );
  }

  const embed = new EmbedBuilder()
    .setColor(resolvedIsFailover ? EMBED_COLORS.AMBER : EMBED_COLORS.PURPLE)
    .setAuthor({ name: 'ZEROAUTH ONBOARDING • DISCORD PAIRING' })
    .setTitle(result.otpCode ? '🔐 Discord Paired & OTP Ready' : '✅ Discord Pairing Confirmed')
    .setDescription(descriptionLines.join('\n\n'))
    .addFields(
      {
        name: '🎫 Pairing Code',
        value: `\`${pairCode}\``,
        inline: true,
      },
      {
        name: resolvedIsFailover ? '⚠️ Backup Server' : '🌐 Target Server',
        value: safeInviteUrl ? `[${safeGuildLabel}](${safeInviteUrl})` : `**${safeGuildLabel}**`,
        inline: true,
      },
    )
    .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
    .setFooter({ text: 'ZeroAuth Verification • Strictly private to you' })
    .setTimestamp();

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (safeInviteUrl) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setLabel(`Join ${safeGuildLabel}`.slice(0, 80))
          .setStyle(ButtonStyle.Link)
          .setURL(safeInviteUrl),
      ),
    );
  }

  return { embed, components };
}

export const ACCOUNT_ALREADY_REGISTERED_ERROR_MESSAGE =
  'Account already registered. This Discord account is already connected to an existing ZeroAuth account.';

export function buildAccountAlreadyRegisteredEmbed(params?: {
  emailPreview?: string | null;
  context?: 'dm' | 'command';
}): EmbedBuilder {
  const isDm = params?.context === 'dm';
  const emailHint = params?.emailPreview?.trim();

  const lines = [
    '**Account already registered.**',
    'This Discord account is already connected to an existing ZeroAuth account (`ZA_DISCORD_ALREADY_REGISTERED`).',
  ];
  if (emailHint) {
    lines.push(`Connected account: **${emailHint}**`);
  }
  lines.push(
    isDm
      ? 'You cannot register or connect a second ZeroAuth account with this Discord account. Please sign in to your existing account on the ZeroAuth website.'
      : 'Each Discord account can only be connected to one ZeroAuth account. Please sign in to your existing account instead of registering a new one.',
  );

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.CRIMSON)
    .setTitle('🚫 Account Already Registered')
    .setDescription(lines.join('\n\n'))
    .setFooter({ text: 'ZeroAuth Verification • Duplicate Discord connection blocked' })
    .setTimestamp();
}

export function buildErrorEmbed(error: unknown): EmbedBuilder {
  if (error instanceof RateLimitExceededError) {
    const retryUnix = Math.floor(Date.now() / 1000) + error.retryAfterSeconds;
    return new EmbedBuilder()
      .setColor(EMBED_COLORS.AMBER)
      .setTitle('🚦 Traffic Rate Limit Active')
      .setDescription(
        `${error.message} Try again <t:${retryUnix}:R> (\`ZA_RATE_LIMITED\`).`,
      )
      .setTimestamp();
  }

  if (error instanceof ZeroAuthApiError) {
    switch (error.code) {
      case 'ZA_INVALID_PROJECT_KEY': {
        const apiDetail = redactSensitiveText(error.message || '').trim();
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🔐 Project Link / Authentication Failed')
          .setDescription(
            [
              apiDetail
                ? `Gateway response: **${apiDetail}** (\`ZA_INVALID_PROJECT_KEY\`).`
                : 'No active ZeroAuth project is linked to this Discord server yet (`ZA_INVALID_PROJECT_KEY`).',
              '• Link this Discord server to your project from **ZeroAuth Dashboard -> Discord Bot / Deploy**.',
              '• Ensure your Discord account is verified on ZeroAuth (`/verify`) and you are the Server Owner.',
            ].join('\n'),
          )
          .setTimestamp();
      }

      case 'ZA_INVALID_KEY':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('❌ Invalid License Key')
          .setDescription(
            'That license key does not exist for this hub (`ZA_INVALID_KEY`). Double-check for typos and try again.',
          )
          .setTimestamp();

      case 'ZA_KEY_REVOKED':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🚫 License Key Revoked')
          .setDescription(
            'This license key has been revoked (`ZA_KEY_REVOKED`) and cannot be redeemed or used.',
          )
          .setTimestamp();

      case 'ZA_KEY_EXPIRED':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle('⏳ License Key Expired')
          .setDescription(
            'This license key has expired (`ZA_KEY_EXPIRED`). Generate a fresh free key anytime from the Get-Key portal — ZeroAuth is 100% Free Forever.',
          )
          .setTimestamp();

      case 'ZA_KEY_ALREADY_LINKED':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle('🔗 Key Already Linked')
          .setDescription(
            'This license key is already bound to another Discord account (`ZA_KEY_ALREADY_LINKED`). Contact staff if this is an error.',
          )
          .setTimestamp();

      case 'ZA_DISCORD_ALREADY_REGISTERED':
      case 'ZA_DISCORD_ALREADY_LINKED':
      case 'ZA_ACCOUNT_ALREADY_REGISTERED':
      case 'ZA_ALREADY_REGISTERED':
        return buildAccountAlreadyRegisteredEmbed({ context: 'command' });

      case 'ZA_HWID_COOLDOWN': {
        const totalMins =
          typeof error.retryAfterMinutes === 'number'
            ? Math.max(1, Math.round(error.retryAfterMinutes))
            : typeof error.retryAfterHours === 'number'
              ? Math.max(1, Math.round(error.retryAfterHours * 60))
              : undefined;
        let waitDetails = 'Please wait until your project cooldown window expires.';
        if (typeof totalMins === 'number') {
          const hrs = Math.floor(totalMins / 60);
          const remMins = totalMins % 60;
          const formatted =
            hrs > 0
              ? remMins > 0
                ? `${hrs} hour(s) ${remMins} minute(s)`
                : `${hrs} hour(s)`
              : `${remMins} minute(s)`;
          waitDetails = `Remaining cooldown: **${formatted}** (<t:${Math.floor(Date.now() / 1000) + totalMins * 60}:R>).`;
        }
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle('⏱️ HWID Reset on Cooldown')
          .setDescription(
            `You recently reset your HWID (\`ZA_HWID_COOLDOWN\`). ${waitDetails}`,
          )
          .setTimestamp();
      }

      case 'ZA_RATE_LIMITED':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle('🚦 Rate Limit Reached')
          .setDescription(
            'ZeroAuth is temporarily rate-limiting requests (`ZA_RATE_LIMITED`). Please wait a few seconds and try again.',
          )
          .setTimestamp();

      case 'ZA_OWNER_ONLY':
      case 'ZA_OWNER_ONLY_COMMAND':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('👑 Server Owner Only')
          .setDescription(
            `Only the Discord Server Owner can run this sensitive command (\`${error.code}\`).`,
          )
          .setTimestamp();

      case 'ZA_SELF_SERVICE_DISABLED':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle('🔒 Self-Service Disabled')
          .setDescription(
            'Self-service license operations are disabled by the project owner (`ZA_SELF_SERVICE_DISABLED`). Contact the server owner for assistance.',
          )
          .setTimestamp();

      case 'ZA_WRONG_GUILD':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🌐 Wrong Discord Server')
          .setDescription(
            'This command was issued from an unauthorized or inactive Discord server (`ZA_WRONG_GUILD`).',
          )
          .setTimestamp();

      case 'ZA_BOT_SECRET_INVALID':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('🔑 Bot Secret Mismatch')
          .setDescription(
            'ZeroAuth rejected `X-ZeroAuth-Bot-Secret` (`ZA_BOT_SECRET_INVALID`). Verify `DISCORD_BOT_API_SECRET` matches your ZeroAuth dashboard settings.',
          )
          .setTimestamp();

      case 'ZA_INVALID_PAIR_CODE':
      case 'ZA_PAIR_CODE_EXPIRED':
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.AMBER)
          .setTitle('⏳ Invalid or Expired Pairing Code')
          .setDescription(
            `${redactSensitiveText(error.message)} Click **New Code** on ZeroAuth to generate a fresh \`/verify\` code.`,
          )
          .setTimestamp();

      default:
        return new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Request Failed')
          .setDescription(
            redactSensitiveText(error.message || 'ZeroAuth rejected this request.'),
          )
          .setTimestamp();
    }
  }

  const safeMessage =
    error instanceof Error
      ? redactSensitiveText(error.message)
      : 'An unexpected error occurred while processing your request.';

  return new EmbedBuilder()
    .setColor(EMBED_COLORS.CRIMSON)
    .setTitle('⚠️ Action Could Not Complete')
    .setDescription(safeMessage)
    .setTimestamp();
}
