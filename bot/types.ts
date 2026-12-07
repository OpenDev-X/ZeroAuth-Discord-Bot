export type ZeroAuthKeyType = 'permanent' | 'timed' | 'subscription';

export type ZeroAuthErrorCode =
  | 'ZA_INVALID_PROJECT_KEY'
  | 'ZA_INVALID_KEY'
  | 'ZA_KEY_REVOKED'
  | 'ZA_KEY_EXPIRED'
  | 'ZA_KEY_ALREADY_LINKED'
  | 'ZA_DISCORD_ALREADY_REGISTERED'
  | 'ZA_DISCORD_ALREADY_LINKED'
  | 'ZA_ACCOUNT_ALREADY_REGISTERED'
  | 'ZA_ALREADY_REGISTERED'
  | 'ZA_HWID_COOLDOWN'
  | 'ZA_RATE_LIMITED'
  | 'ZA_OWNER_ONLY'
  | 'ZA_OWNER_ONLY_COMMAND'
  | 'ZA_SELF_SERVICE_DISABLED'
  | 'ZA_WRONG_GUILD'
  | (string & {});

export interface ActorGuildContext {
  actorDiscordId: string;
  callerDiscordId?: string;
  guildId: string;
  guildOwnerId: string;
  ownerDiscordUserId?: string;
  guildName?: string;
  guildIconUrl?: string;
}

export interface ZeroAuthProjectConfig {
  id: string;
  name: string;
  slug: string;
  keyMode?: string;
  keyDuration?: string | number | null;
  keyDurationHours?: number | null;
  keyDurationDays?: number | null;
  hwidResetCooldownHours?: number | null;
  maxDevices?: number | null;
}

export interface ZeroAuthScriptInfo {
  id: string;
  name: string;
  slug?: string;
  active?: boolean;
  isActive?: boolean;
  version?: string;
  description?: string | null;
}

export interface ZeroAuthPortalConfig {
  enabled?: boolean;
  slug?: string;
  getKeyUrl?: string;
  checkpoints?: number;
  keyDurationHours?: number | null;
}

export interface ZeroAuthProjectMetrics {
  totalKeys?: number;
  activeKeys?: number;
  linkedKeys?: number;
  revokedKeys?: number;
  expiredKeys?: number;
  boundDevices?: number;
  totalDevices?: number;
  activeScripts?: number;
}

export interface BotStatusResponse {
  ok: boolean;
  project: ZeroAuthProjectConfig;
  metrics?: ZeroAuthProjectMetrics;
  stats?: ZeroAuthProjectMetrics;
  scripts?: ZeroAuthScriptInfo[];
  activeScripts?: ZeroAuthScriptInfo[];
  portal?: ZeroAuthPortalConfig;
  panel?: {
    title?: string;
    description?: string;
    keyMode?: string;
    keyDuration?: string | number | null;
    hwidResetCooldownHours?: number | null;
    getKeyUrl?: string;
    channelId?: string;
  };
}

export interface LinkDiscordRequest extends Partial<ActorGuildContext> {
  action: 'link_discord';
  licenseKey: string;
  discordUserId: string;
  discordUsername?: string;
}

export interface LinkDiscordResponse {
  ok: boolean;
  message?: string;
  key?: ZeroAuthKeyDetails;
  linkedKey?: ZeroAuthKeyDetails;
  project?: ZeroAuthProjectConfig;
}

export interface GetLoaderRequest extends Partial<ActorGuildContext> {
  action: 'get_loader';
  discordUserId: string;
  scriptId?: string;
}

export interface GetLoaderResponse {
  ok: boolean;
  project?: ZeroAuthProjectConfig;
  script?: ZeroAuthScriptInfo;
  linkedKey?: ZeroAuthKeyDetails | string | null;
  getKeyUrl?: string;
  loadstring: string;
}

export interface ResetHwidRequest extends Partial<ActorGuildContext> {
  action: 'reset_hwid';
  discordUserId?: string;
  licenseKey?: string;
  bypassCooldown: boolean;
}

export interface ResetHwidResponse {
  ok: boolean;
  message?: string;
  clearedDevices?: number;
  clearedCount?: number;
  hwidResetCooldownHours?: number;
  nextResetAt?: string | null;
  licenseKey?: string;
}

export interface LookupKeyRequest extends Partial<ActorGuildContext> {
  action: 'lookup_key';
  discordUserId?: string;
  licenseKey?: string;
}

export interface ZeroAuthDeviceBinding {
  hwid?: string;
  hwidHash?: string;
  label?: string;
  boundAt?: string;
  lastSeenAt?: string;
}

export interface ZeroAuthKeyDetails {
  licenseKey?: string;
  key?: string;
  keyCode?: string;
  maskedKey?: string;
  type?: ZeroAuthKeyType | string;
  status?: string;
  expiresAt?: string | null;
  createdAt?: string | null;
  lastResetAt?: string | null;
  nextResetAt?: string | null;
  maxDevices?: number | null;
  usedDevices?: number | null;
  boundDevices?: number | ZeroAuthDeviceBinding[];
  devices?: ZeroAuthDeviceBinding[];
  hwidCount?: number | null;
  discordUserId?: string | null;
  discordUsername?: string | null;
  linkedAt?: string | null;
  revoked?: boolean;
  expired?: boolean;
}

export interface LookupKeyResponse {
  ok: boolean;
  found?: boolean;
  message?: string;
  errorCode?: ZeroAuthErrorCode;
  key?: ZeroAuthKeyDetails;
  linkedKey?: ZeroAuthKeyDetails;
  discordLink?: {
    discordUserId?: string | null;
    discordUsername?: string | null;
  };
  project?: ZeroAuthProjectConfig;
  portal?: ZeroAuthPortalConfig;
}

export interface MintKeyRequest extends Partial<ActorGuildContext> {
  action: 'mint_key';
  count: number;
  amount?: number;
  type: ZeroAuthKeyType;
  durationHours?: number;
  hours?: number;
  durationDays?: number;
  maxDevices: number;
  prefix: string;
  discordUserId?: string;
}

export interface MintKeyResponse {
  ok: boolean;
  keys?: Array<string | { licenseKey?: string; key?: string; keyCode?: string }>;
  createdKeys?: Array<string | { licenseKey?: string; key?: string; keyCode?: string }>;
  type?: ZeroAuthKeyType | string;
  durationHours?: number | null;
  durationDays?: number | null;
  maxDevices?: number;
  prefix?: string;
  discordUserId?: string | null;
}

export interface RevokeKeyRequest extends Partial<ActorGuildContext> {
  action: 'revoke_key';
  licenseKey: string;
}

export interface RevokeKeyResponse {
  ok: boolean;
  message?: string;
  licenseKey?: string;
  revoked?: boolean;
}

export interface PendingOtpItem {
  requestId: string;
  discordUserId: string;
  otpCode: string;
  displayName?: string;
  discordUsername?: string;
  emailPreview?: string;
  accountId?: string;
  expiresAt?: string;
  activeInviteUrl?: string;
  activeGuildName?: string;
  isFailover?: boolean;
  guildStatus?: GuildFailoverStatusDetails;
  alreadyRegistered?: boolean;
  alreadyConnected?: boolean;
  alreadyLinked?: boolean;
  errorCode?: ZeroAuthErrorCode;
  errorMessage?: string;
}

export interface PendingServerJoinItem {
  taskId: string;
  discordUserId: string;
  guildId?: string;
  targetSlot?: 'main' | 'backup' | string;
  inviteUrl?: string;
  guildName?: string;
  roleId?: string;
  verifiedRoleId?: string;
  accessToken?: string;
  isFailover?: boolean;
}

export interface FetchPendingOtpsResponse {
  ok: boolean;
  pendingOtps?: PendingOtpItem[];
  pendingServerJoins?: PendingServerJoinItem[];
}

export interface ConfirmOtpDmRequest {
  action: 'confirm_otp_dm';
  requestId?: string;
  taskId?: string;
  discordUserId?: string;
  success: boolean;
  errorCode?: ZeroAuthErrorCode;
  errorMessage?: string;
}

export interface ConfirmOtpDmResponse {
  ok: boolean;
  message?: string;
}

export interface ClaimBotAttachRequest {
  action: 'claim_bot_attach';
  pairCode: string;
  discordUserId: string;
  discordUsername?: string;
  displayName?: string;
}

export interface ClaimBotAttachResponse {
  ok: boolean;
  status?: string;
  message?: string;
  requestId?: string;
  otpCode?: string;
  expiresAt?: string;
  emailPreview?: string;
  accountId?: string;
  displayName?: string;
  discordUsername?: string;
  activeInviteUrl?: string;
  activeGuildName?: string;
  isFailover?: boolean;
  guildStatus?: GuildFailoverStatusDetails;
  alreadyRegistered?: boolean;
  alreadyConnected?: boolean;
  alreadyLinked?: boolean;
  errorCode?: ZeroAuthErrorCode;
}

export interface GuildFailoverStatusDetails {
  activeSlot?: 'main' | 'backup' | string;
  isFailover?: boolean;
  mainGuildId?: string;
  backupGuildId?: string;
  activeGuildId?: string;
  activeGuildName?: string;
  activeInviteUrl?: string;
  mainGuildStatus?: string;
  autoFailoverEnabled?: boolean;
  reason?: string;
}

export interface GuildFailoverStatusResponse extends GuildFailoverStatusDetails {
  ok: boolean;
  guildStatus?: GuildFailoverStatusDetails;
}

export interface ReportMainGuildDeletedResponse {
  ok: boolean;
  isFailover?: boolean;
  activeSlot?: string;
  activeGuildId?: string;
  message?: string;
}

export interface SyncGuildRequest {
  action: 'sync_guild';
  guildId: string;
  guildName: string;
  guildIconHash: string;
  guildIconUrl: string;
  ownerDiscordUserId: string;
  memberCount: number;
  buyerRoleId: string;
  panelChannelId: string;
  botPresent: boolean;
}

export interface SyncGuildResponse {
  ok: boolean;
  message?: string;
  linkedProjectId?: string | null;
}

export interface UnlinkGuildRequest {
  action: 'unlink_guild';
  guildId: string;
}

export interface UnlinkGuildResponse {
  ok: boolean;
  message?: string;
}

export interface FetchExpiringLicensesRequest {
  action: 'fetch_expiring_licenses';
  withinHours: number;
  limit?: number;
}

export interface ExpiringLicenseRecord extends ZeroAuthKeyDetails {
  id?: string;
  getKeyUrl?: string | null;
}

export interface FetchExpiringLicensesResponse {
  ok: boolean;
  licenses?: ExpiringLicenseRecord[];
  expiringLicenses?: ExpiringLicenseRecord[];
  keys?: ExpiringLicenseRecord[];
  project?: ZeroAuthProjectConfig;
  portal?: ZeroAuthPortalConfig;
}

export interface ZeroAuthApiErrorPayload {
  ok?: boolean;
  error?: string;
  code?: ZeroAuthErrorCode;
  message?: string;
  retryAfterMinutes?: number;
  retryAfterHours?: number;
  getKeyUrl?: string;
}
