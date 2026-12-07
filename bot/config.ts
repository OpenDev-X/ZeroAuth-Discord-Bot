import dotenv from 'dotenv';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function loadEnvFileWithNonEmptyOverride(filePath: string): void {
  try {
    if (!fsSync.existsSync(filePath)) return;
    const parsed = dotenv.parse(fsSync.readFileSync(filePath, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim().length > 0) {
        process.env[key] = value.trim();
      }
    }
  } catch {
    // Ignore unreadable .env files
  }
}

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const baseDir of Array.from(new Set([MODULE_ROOT, process.cwd()]))) {
  loadEnvFileWithNonEmptyOverride(path.resolve(baseDir, '.env'));
  loadEnvFileWithNonEmptyOverride(path.resolve(baseDir, '.env.local'));
}

export interface BotConfig {
  discordToken: string;
  discordClientId?: string;
  mainGuildId?: string;
  backupGuildId?: string;
  zeroAuthApiUrl: string;
  zeroAuthApiBase: string;
  zeroAuthApiKey: string;
  zeroAuthProjectApiKey?: string;
  discordBotApiSecret?: string;
  buyerRoleId?: string;
  verifiedRoleId?: string;
  allowedKeyGenRoleIds: string[];
  zeroAuthRateLimitPerMin: number;
  autoDeployCommands: boolean;
  otpPollIntervalMs: number;
  expiryWarningHours: number;
  expiryCheckIntervalMs: number;
  adminAccessPasscode?: string;
}

const SNOWFLAKE_REGEX = /^\d{17,20}$/;

export function isValidSnowflake(value: string | null | undefined): value is string {
  return typeof value === 'string' && SNOWFLAKE_REGEX.test(value.trim());
}

export function redactSensitiveText(input: string): string {
  let output = input
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/za_(?:live|test|bot|sec)_[A-Za-z0-9_-]+/gi, 'za_[REDACTED]')
    .replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}/g, '[DISCORD_TOKEN_REDACTED]');

  const envSecrets = [
    process.env.DISCORD_BOT_TOKEN?.trim(),
    process.env.DISCORD_TOKEN?.trim(),
    process.env.SECURITY_BOT_TOKEN?.trim(),
    process.env.SUPPORT_BOT_TOKEN?.trim(),
    process.env.COMMUNITY_BOT_TOKEN?.trim(),
    process.env.ZEROAUTH_API_KEY?.trim(),
    process.env.ZEROAUTH_PROJECT_API_KEY?.trim(),
    process.env.DISCORD_BOT_API_SECRET?.trim(),
    process.env.ZEROAUTH_BOT_SECRET?.trim(),
  ];

  for (const secret of envSecrets) {
    if (secret && secret.length >= 6 && output.includes(secret)) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  return output;
}

function isBlockedPrivateOrMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === '169.254.169.254' ||
    lower === 'metadata.google.internal' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower.startsWith('169.254.') ||
    lower.startsWith('10.') ||
    lower.startsWith('192.168.')
  ) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(lower)) {
    return true;
  }
  return false;
}

function migrateLegacyZeroAuthDomain(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const lowerHost = parsed.hostname.toLowerCase();
    if (lowerHost === 'zeroauth.qd.je' || lowerHost.endsWith('.zeroauth.qd.je')) {
      parsed.hostname = parsed.hostname.replace(/zeroauth\.qd\.je$/i, 'zeroauth.dpdns.org');
      return parsed.toString().replace(/\/+$/, '');
    }
  } catch {
    // Fall through to standard URL validation error
  }
  return rawUrl;
}

function resolveZeroAuthUrls(): { apiUrl: string; apiBase: string } {
  const rawUrl = process.env.ZEROAUTH_API_URL?.trim();
  const rawBase = process.env.ZEROAUTH_API_BASE?.trim();

  let candidate: string;
  if (rawUrl) {
    candidate = migrateLegacyZeroAuthDomain(rawUrl.replace(/\/+$/, ''));
  } else if (rawBase) {
    const cleanBase = migrateLegacyZeroAuthDomain(rawBase.replace(/\/+$/, ''));
    candidate = cleanBase.endsWith('/api/v1/bot')
      ? cleanBase
      : `${cleanBase}/api/v1/bot`;
  } else {
    candidate = 'https://api.zeroauth.dpdns.org/api/v1/bot';
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('ZEROAUTH_API_URL must be a valid HTTP or HTTPS URL.');
  }

  const isLocalDevHost =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalDevHost)) {
    throw new Error(
      'ZEROAUTH_API_URL must use https: (http: is only permitted for localhost).',
    );
  }

  if (isBlockedPrivateOrMetadataHost(parsed.hostname)) {
    throw new Error(
      'ZEROAUTH_API_URL cannot point to private network or cloud metadata addresses.',
    );
  }

  const normalizedUrl = candidate.endsWith('/api/v1/bot')
    ? candidate
    : `${candidate}/api/v1/bot`;
  const apiBase = normalizedUrl.replace(/\/api\/v1\/bot$/, '');

  return { apiUrl: normalizedUrl, apiBase };
}

function optionalSnowflake(name: string, value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!SNOWFLAKE_REGEX.test(trimmed)) {
    throw new Error(`${name} must be a valid Discord snowflake ID (17-20 digits).`);
  }
  return trimmed;
}

function parseSnowflakeList(name: string, raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  const items = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const id of items) {
    if (!SNOWFLAKE_REGEX.test(id)) {
      throw new Error(`${name} contains an invalid Discord snowflake ID: "${id}".`);
    }
  }
  return Array.from(new Set(items));
}

function parsePositiveIntInRange(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (!raw || !raw.trim()) {
    return defaultValue;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isNaN(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function parseRateLimit(raw: string | undefined): number {
  return parsePositiveIntInRange(
    'ZEROAUTH_RATE_LIMIT_PER_MIN',
    raw,
    100,
    20,
    120,
  );
}

export function getZeroAuthApiBase(): string {
  return resolveZeroAuthUrls().apiBase;
}

export const DEFAULT_DISCORD_CLIENT_ID = '1575480709878120578';
export const DEFAULT_PERSONAL_SERVER_ID = '1575830324523442208';

export function getHomeGuildIds(): {
  mainGuildId?: string;
  backupGuildId?: string;
  all: string[];
} {
  const rawMain =
    process.env.MAIN_GUILD_ID?.trim() || process.env.DISCORD_GUILD_ID?.trim() || '';
  const rawBackup = process.env.BACKUP_GUILD_ID?.trim() || '';
  const mainGuildId = isValidSnowflake(rawMain) ? rawMain : undefined;
  const backupGuildId = isValidSnowflake(rawBackup) ? rawBackup : undefined;
  const all = Array.from(
    new Set([mainGuildId, backupGuildId].filter((id): id is string => Boolean(id))),
  );
  return { mainGuildId, backupGuildId, all };
}

export function getPersonalServerGuildIds(): {
  mainGuildId: string;
  backupGuildId?: string;
  all: string[];
} {
  const rawMain =
    process.env.MAIN_GUILD_ID?.trim() || process.env.DISCORD_GUILD_ID?.trim() || '';
  const rawBackup = process.env.BACKUP_GUILD_ID?.trim() || '';
  const mainGuildId = isValidSnowflake(rawMain) ? rawMain : DEFAULT_PERSONAL_SERVER_ID;
  const backupGuildId = isValidSnowflake(rawBackup) ? rawBackup : undefined;
  const all = Array.from(
    new Set([mainGuildId, backupGuildId].filter((id): id is string => Boolean(id))),
  );
  return { mainGuildId, backupGuildId, all };
}

export function getAdminAccessPasscode(): string | undefined {
  const candidate =
    process.env.ADMIN_ACCESS_PASSCODE?.trim() ||
    process.env.ADMIN_PASSCODE?.trim() ||
    process.env.CONSOLE_PASSCODE?.trim() ||
    process.env.PASSCODE?.trim() ||
    '';
  return candidate.length > 0 ? candidate : undefined;
}

let cachedConfig: BotConfig | null = null;

export function getBotConfig(): BotConfig {
  if (cachedConfig) {
    return cachedConfig;
  }

  const discordToken =
    process.env.DISCORD_BOT_TOKEN?.trim() ||
    process.env.DISCORD_TOKEN?.trim() ||
    '';
  const discordClientId =
    optionalSnowflake('DISCORD_CLIENT_ID', process.env.DISCORD_CLIENT_ID) ??
    DEFAULT_DISCORD_CLIENT_ID;
  const zeroAuthProjectApiKey = process.env.ZEROAUTH_PROJECT_API_KEY?.trim() || undefined;
  const zeroAuthApiKey =
    process.env.ZEROAUTH_API_KEY?.trim() ||
    zeroAuthProjectApiKey ||
    'za_live_global_default_platform_key_zeroauth';
  const discordBotApiSecret =
    process.env.DISCORD_BOT_API_SECRET?.trim() ||
    process.env.ZEROAUTH_BOT_SECRET?.trim() ||
    'za_secret_global_default';

  const missing: string[] = [];
  if (!discordToken) missing.push('DISCORD_BOT_TOKEN');

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. Configure them in .env before starting the bot.`,
    );
  }

  const { apiUrl, apiBase } = resolveZeroAuthUrls();
  const mainGuildId =
    optionalSnowflake('MAIN_GUILD_ID', process.env.MAIN_GUILD_ID) ??
    optionalSnowflake('DISCORD_GUILD_ID', process.env.DISCORD_GUILD_ID);
  const backupGuildId = optionalSnowflake(
    'BACKUP_GUILD_ID',
    process.env.BACKUP_GUILD_ID,
  );

  const buyerRoleId = optionalSnowflake('BUYER_ROLE_ID', process.env.BUYER_ROLE_ID);
  const verifiedRoleId =
    optionalSnowflake('VERIFIED_ROLE_ID', process.env.VERIFIED_ROLE_ID) ??
    buyerRoleId;

  const allowedKeyGenRoleIds = Array.from(
    new Set([
      ...parseSnowflakeList(
        'ALLOWED_KEYGEN_ROLE_IDS',
        process.env.ALLOWED_KEYGEN_ROLE_IDS,
      ),
      ...parseSnowflakeList('KEY_GEN_ROLE_ID', process.env.KEY_GEN_ROLE_ID),
      ...parseSnowflakeList('ADMIN_ROLE_ID', process.env.ADMIN_ROLE_ID),
    ]),
  );

  cachedConfig = {
    discordToken,
    discordClientId,
    mainGuildId,
    backupGuildId,
    zeroAuthApiUrl: apiUrl,
    zeroAuthApiBase: apiBase,
    zeroAuthApiKey,
    zeroAuthProjectApiKey,
    discordBotApiSecret,
    buyerRoleId,
    verifiedRoleId,
    allowedKeyGenRoleIds,
    zeroAuthRateLimitPerMin: parseRateLimit(process.env.ZEROAUTH_RATE_LIMIT_PER_MIN),
    autoDeployCommands: process.env.AUTO_DEPLOY_COMMANDS !== 'false',
    otpPollIntervalMs:
      parsePositiveIntInRange(
        'OTP_POLL_INTERVAL_SECONDS',
        process.env.OTP_POLL_INTERVAL_SECONDS,
        10,
        5,
        60,
      ) * 1000,
    expiryWarningHours: parsePositiveIntInRange(
      'EXPIRY_WARNING_HOURS',
      process.env.EXPIRY_WARNING_HOURS,
      48,
      1,
      720,
    ),
    expiryCheckIntervalMs:
      parsePositiveIntInRange(
        'EXPIRY_CHECK_INTERVAL_MINUTES',
        process.env.EXPIRY_CHECK_INTERVAL_MINUTES,
        15,
        1,
        1440,
      ) * 60_000,
    adminAccessPasscode: getAdminAccessPasscode(),
  };

  return cachedConfig;
}
