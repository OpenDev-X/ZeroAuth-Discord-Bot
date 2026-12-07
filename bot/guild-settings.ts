import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getBotConfig, isValidSnowflake } from './config';

export interface GuildRoleSettings {
  buyerRoleId: string | null;
  verifiedRoleId: string | null;
  panelChannelId?: string | null;
  ownerDiscordUserId?: string | null;
  allowedKeyGenRoleIds: string[];
  projectApiKeyEncrypted?: string | null;
  projectApiKeyHint?: string | null;
  updatedAt?: string;
  updatedBy?: string;
}

type StoredGuildSettingsMap = Record<string, GuildRoleSettings>;

const DEFAULT_SETTINGS_FILE = path.resolve(
  process.cwd(),
  'zeroauth-guild-settings.json',
);

const guildSettingsCache = new Map<string, GuildRoleSettings>();
let settingsLoaded = false;
let settingsLoadedMtimeMs = -1;

function getSettingsFilePath(): string {
  return process.env.GUILD_SETTINGS_FILE?.trim() || DEFAULT_SETTINGS_FILE;
}

function getGuildSecretCipherKey(): Buffer {
  const material =
    process.env.GUILD_KEY_ENCRYPTION_SECRET?.trim() ||
    process.env.SESSION_SIGNING_SECRET?.trim() ||
    process.env.DISCORD_BOT_API_SECRET?.trim() ||
    process.env.DISCORD_BOT_TOKEN?.trim() ||
    process.env.DISCORD_TOKEN?.trim() ||
    'zeroauth-guild-settings-fallback-key';
  return crypto.createHash('sha256').update(material, 'utf8').digest();
}

export function encryptGuildProjectKey(rawKey: string): {
  encrypted: string;
  hint: string;
} {
  const trimmed = rawKey.trim();
  if (trimmed.length < 8 || trimmed.length > 256 || /[\r\n\s]/.test(trimmed)) {
    throw new Error(
      'ZeroAuth Project API Key must be 8-256 characters with no spaces.',
    );
  }

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getGuildSecretCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const payload = `v1:${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`;

  const hint =
    trimmed.length <= 10
      ? `${trimmed.slice(0, 3)}...${trimmed.slice(-2)}`
      : `${trimmed.slice(0, 7)}...${trimmed.slice(-4)}`;

  return { encrypted: payload, hint };
}

export function decryptGuildProjectKey(encryptedPayload: string | null | undefined): string | null {
  if (!encryptedPayload || typeof encryptedPayload !== 'string') {
    return null;
  }
  const parts = encryptedPayload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    return null;
  }
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const authTag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getGuildSecretCipherKey(), iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return decrypted.trim() || null;
  } catch {
    return null;
  }
}

function sanitizeRoleSettings(raw: Partial<GuildRoleSettings> | null | undefined): GuildRoleSettings {
  const buyerRoleId =
    raw?.buyerRoleId === null
      ? null
      : isValidSnowflake(raw?.buyerRoleId)
        ? raw.buyerRoleId
        : null;

  const verifiedRoleId =
    raw?.verifiedRoleId === null
      ? null
      : isValidSnowflake(raw?.verifiedRoleId)
        ? raw.verifiedRoleId
        : null;

  const allowedKeyGenRoleIds = Array.isArray(raw?.allowedKeyGenRoleIds)
    ? Array.from(
        new Set(raw.allowedKeyGenRoleIds.filter((id): id is string => isValidSnowflake(id))),
      )
    : [];

  const projectApiKeyEncrypted =
    typeof raw?.projectApiKeyEncrypted === 'string' && raw.projectApiKeyEncrypted.startsWith('v1:')
      ? raw.projectApiKeyEncrypted
      : null;

  const projectApiKeyHint =
    projectApiKeyEncrypted && typeof raw?.projectApiKeyHint === 'string'
      ? raw.projectApiKeyHint
      : null;

  const panelChannelId =
    raw?.panelChannelId === null
      ? null
      : isValidSnowflake(raw?.panelChannelId)
        ? raw.panelChannelId
        : null;

  const ownerDiscordUserId =
    raw?.ownerDiscordUserId === null
      ? null
      : isValidSnowflake(raw?.ownerDiscordUserId)
        ? raw.ownerDiscordUserId
        : null;

  return {
    buyerRoleId,
    verifiedRoleId,
    panelChannelId,
    ...(ownerDiscordUserId ? { ownerDiscordUserId } : {}),
    allowedKeyGenRoleIds,
    ...(projectApiKeyEncrypted ? { projectApiKeyEncrypted } : {}),
    ...(projectApiKeyHint ? { projectApiKeyHint } : {}),
    ...(typeof raw?.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    ...(isValidSnowflake(raw?.updatedBy) ? { updatedBy: raw.updatedBy } : {}),
  };
}

export async function loadGuildSettings(): Promise<void> {
  const filePath = getSettingsFilePath();
  let fileMtimeMs = 0;
  try {
    const stat = await fs.stat(filePath);
    fileMtimeMs = stat.mtimeMs;
  } catch {
    if (settingsLoaded) {
      return;
    }
    settingsLoaded = true;
    settingsLoadedMtimeMs = 0;
    return;
  }

  if (settingsLoaded && fileMtimeMs === settingsLoadedMtimeMs) {
    return;
  }

  settingsLoaded = true;
  settingsLoadedMtimeMs = fileMtimeMs;

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, Partial<GuildRoleSettings>>;
    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    guildSettingsCache.clear();
    for (const [guildId, entry] of Object.entries(parsed)) {
      if (isValidSnowflake(guildId) && entry && typeof entry === 'object') {
        guildSettingsCache.set(guildId, sanitizeRoleSettings(entry));
      }
    }
  } catch {
    // Missing settings file on initial launch is expected.
  }
}

async function persistGuildSettings(): Promise<void> {
  const serialized: StoredGuildSettingsMap = Object.fromEntries(
    guildSettingsCache.entries(),
  );

  try {
    const filePath = getSettingsFilePath();
    await fs.writeFile(
      filePath,
      JSON.stringify(serialized, null, 2),
      'utf8',
    );
    const stat = await fs.stat(filePath).catch(() => null);
    if (stat) {
      settingsLoadedMtimeMs = stat.mtimeMs;
    }
  } catch {
    // Continue operating with in-memory settings if disk is read-only.
  }
}

export function getGuildRoleConfig(guildId: string | null | undefined): GuildRoleSettings {
  if (guildId && guildSettingsCache.has(guildId)) {
    return guildSettingsCache.get(guildId)!;
  }

  // Silent fallback for legacy optional env vars if not configured via /setup yet
  try {
    const config = getBotConfig();
    return {
      buyerRoleId: config.buyerRoleId ?? null,
      verifiedRoleId: config.verifiedRoleId ?? config.buyerRoleId ?? null,
      allowedKeyGenRoleIds: [...config.allowedKeyGenRoleIds],
    };
  } catch {
    return {
      buyerRoleId: null,
      verifiedRoleId: null,
      allowedKeyGenRoleIds: [],
    };
  }
}

export function getGuildProjectApiKey(guildId: string | null | undefined): string | undefined {
  if (!guildId) {
    return undefined;
  }
  const entry = guildSettingsCache.get(guildId);
  if (!entry?.projectApiKeyEncrypted) {
    return undefined;
  }
  return decryptGuildProjectKey(entry.projectApiKeyEncrypted) ?? undefined;
}

export async function setGuildProjectApiKey(
  guildId: string,
  rawKey: string,
  updatedBy?: string,
): Promise<GuildRoleSettings> {
  await loadGuildSettings();
  const { encrypted, hint } = encryptGuildProjectKey(rawKey);
  return updateGuildRoleConfig(
    guildId,
    {
      projectApiKeyEncrypted: encrypted,
      projectApiKeyHint: hint,
    },
    updatedBy,
  );
}

export async function clearGuildProjectApiKey(
  guildId: string,
  updatedBy?: string,
): Promise<GuildRoleSettings> {
  await loadGuildSettings();
  return updateGuildRoleConfig(
    guildId,
    {
      projectApiKeyEncrypted: null,
      projectApiKeyHint: null,
    },
    updatedBy,
  );
}

export async function updateGuildRoleConfig(
  guildId: string,
  patch: Partial<GuildRoleSettings>,
  updatedBy?: string,
): Promise<GuildRoleSettings> {
  await loadGuildSettings();
  const current = getGuildRoleConfig(guildId);

  const next = sanitizeRoleSettings({
    buyerRoleId:
      patch.buyerRoleId !== undefined ? patch.buyerRoleId : current.buyerRoleId,
    verifiedRoleId:
      patch.verifiedRoleId !== undefined
        ? patch.verifiedRoleId
        : current.verifiedRoleId,
    panelChannelId:
      patch.panelChannelId !== undefined
        ? patch.panelChannelId
        : current.panelChannelId,
    ownerDiscordUserId:
      patch.ownerDiscordUserId !== undefined
        ? patch.ownerDiscordUserId
        : current.ownerDiscordUserId,
    allowedKeyGenRoleIds:
      patch.allowedKeyGenRoleIds !== undefined
        ? patch.allowedKeyGenRoleIds
        : current.allowedKeyGenRoleIds,
    projectApiKeyEncrypted:
      patch.projectApiKeyEncrypted !== undefined
        ? patch.projectApiKeyEncrypted
        : current.projectApiKeyEncrypted,
    projectApiKeyHint:
      patch.projectApiKeyHint !== undefined
        ? patch.projectApiKeyHint
        : current.projectApiKeyHint,
    updatedAt: new Date().toISOString(),
    updatedBy,
  });

  guildSettingsCache.set(guildId, next);
  await persistGuildSettings();
  return next;
}

export async function clearGuildRoleConfig(
  guildId: string,
  updatedBy?: string,
): Promise<GuildRoleSettings> {
  await loadGuildSettings();
  const current = getGuildRoleConfig(guildId);
  const cleared: GuildRoleSettings = {
    buyerRoleId: null,
    verifiedRoleId: null,
    panelChannelId: current.panelChannelId ?? null,
    ...(current.ownerDiscordUserId
      ? { ownerDiscordUserId: current.ownerDiscordUserId }
      : {}),
    allowedKeyGenRoleIds: [],
    ...(current.projectApiKeyEncrypted
      ? {
          projectApiKeyEncrypted: current.projectApiKeyEncrypted,
          projectApiKeyHint: current.projectApiKeyHint,
        }
      : {}),
    updatedAt: new Date().toISOString(),
    ...(isValidSnowflake(updatedBy) ? { updatedBy } : {}),
  };

  guildSettingsCache.set(guildId, cleared);
  await persistGuildSettings();
  return cleared;
}

export function resetGuildSettingsForTests(): void {
  guildSettingsCache.clear();
  settingsLoaded = false;
  settingsLoadedMtimeMs = -1;
}
