export interface AuthStatus {
  configured: boolean;
  claimed: boolean;
}

export interface GuildRoleSettings {
  buyerRoleId: string | null;
  verifiedRoleId: string | null;
  allowedKeyGenRoleIds: string[];
  hasProjectApiKey?: boolean;
  projectApiKeyHint?: string | null;
  updatedAt?: string;
  updatedBy?: string;
}

export type SpecialistBotKey = 'security' | 'support' | 'community' | 'ai';

export interface CommandMetadata {
  name: string;
  usage: string;
  description: string;
  category: 'user' | 'admin';
  permissionScope: string;
  bot?: 'main' | SpecialistBotKey;
  botLabel?: string;
}

export interface ProtectedOverview {
  authSource: 'env' | 'claimed' | 'unclaimed';
  environment: {
    discordBotTokenConfigured: boolean;
    discordClientIdConfigured: boolean;
    zeroAuthApiKeyConfigured: boolean;
    zeroAuthProjectApiKeyConfigured: boolean;
    discordBotApiSecretConfigured: boolean;
    mainGuildConfigured: boolean;
    backupGuildConfigured: boolean;
    adminPasscodeEnvConfigured: boolean;
    securityBotTokenConfigured: boolean;
    supportBotTokenConfigured: boolean;
    communityBotTokenConfigured: boolean;
    aiBotTokenConfigured: boolean;
  };
  gateway: {
    url: string;
    valid: boolean;
    error: string | null;
    rateLimitPerMin: number;
  };
  workers: {
    onboardingPollIntervalMs: number;
    expiryWarningHours: number;
    expiryCheckIntervalMinutes: number;
    autoDeployCommands: boolean;
  };
  configuredGuildIds: {
    mainGuildId: string | null;
    backupGuildId: string | null;
  };
  botInstall?: {
    discordClientId: string | null;
    userInstallUrl: string | null;
  };
  guildSettings: Record<string, GuildRoleSettings>;
  commands: CommandMetadata[];
}

export interface GatewayProbeResult {
  ok: boolean;
  status?: number;
  projectName?: string;
  projectSlug?: string | null;
  totalKeys?: number | null;
  activeKeys?: number | null;
  activeGuildName?: string | null;
  failoverSlot?: string | null;
  checkedAt?: string;
  error?: string;
}

export type BotRuntimeStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface BotLogEntry {
  id: number;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export interface BotSystemHealth {
  botActive: boolean;
  botMemoryMb: number;
  botCpuPercent: number;
  botUptimeSeconds: number;
  systemMemoryUsedMb: number;
  systemMemoryTotalMb: number;
  systemMemoryUsedPercent: number;
  systemCpuLoadPercent: number;
  systemLoadAvg1m: number;
  systemCpuCount: number;
  sampledAt: string;
}

export interface BotRuntimeState {
  status: BotRuntimeStatus;
  pid: number | null;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  lastError: string | null;
  autoRestartEnabled: boolean;
  antiSleepEnabled?: boolean;
  antiSleepLastPingAt?: string | null;
  antiSleepLastPingOk?: boolean | null;
  desiredRunning?: boolean;
  restartCount: number;
  maxAutoRestarts: number;
  nextRestartAt: string | null;
  logs: BotLogEntry[];
  health?: BotSystemHealth;
}

export interface SpecialistBotRuntimeState {
  key: SpecialistBotKey;
  name: string;
  description: string;
  tokenEnvKey: string;
  tokenConfigured: boolean;
  clientIdEnvKey: string;
  clientIdConfigured: boolean;
  status: BotRuntimeStatus;
  pid: number | null;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  lastError: string | null;
  logs: BotLogEntry[];
  antiNukeSummary?: {
    enabled: boolean;
    snapshotsCount: number;
    latestSnapshotAt: string | null;
    incidentsCount: number;
    lastIncidentAt: string | null;
  };
}

export interface GatewayUsageCall {
  id: number;
  timestamp: string;
  source: 'probe' | 'summary';
  action: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
}

export interface DashboardSummary {
  gatewayConfigured: boolean;
  gatewayConnected: boolean;
  gatewayError: string | null;
  projectName: string | null;
  projectSlug: string | null;
  licenses: {
    active: number | null;
    total: number | null;
    linked: number | null;
    boundDevices: number | null;
  };
  hwidResets: {
    pending: number | null;
    reportedByGateway: boolean;
    observedBotResets: number;
    cooldownHours: number | null;
  };
  apiUsage: {
    totalCalls: number;
    successCalls: number;
    errorCalls: number;
    successRatePercent: number | null;
    avgLatencyMs: number | null;
    lastLatencyMs: number | null;
    lastCallAt: string | null;
    rateLimitPerMin: number;
    recentCalls: GatewayUsageCall[];
  };
  sampledAt: string;
}

