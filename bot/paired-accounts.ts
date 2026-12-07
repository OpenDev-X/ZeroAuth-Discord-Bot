import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isValidSnowflake } from './config';

export interface PairedDiscordAccountRecord {
  discordUserId: string;
  status: 'pending' | 'connected';
  emailPreview?: string;
  accountId?: string;
  source?: string;
  lastPairCode?: string;
  lastRequestId?: string;
  connectedAt?: string;
  updatedAt: string;
}

interface StoredPairedAccountsFile {
  accounts: Record<string, PairedDiscordAccountRecord>;
}

const DEFAULT_PAIRED_ACCOUNTS_FILE = path.resolve(
  process.cwd(),
  'zeroauth-paired-accounts.json',
);

const pairedAccountsCache = new Map<string, PairedDiscordAccountRecord>();
let pairedAccountsLoaded = false;
let lastLoadedMtimeMs = -1;

function getPairedAccountsFilePath(): string {
  return process.env.PAIRED_ACCOUNTS_FILE?.trim() || DEFAULT_PAIRED_ACCOUNTS_FILE;
}

function normalizeEmailPreview(raw: string | null | undefined): string | undefined {
  const cleaned = raw?.trim().toLowerCase();
  return cleaned && cleaned.length > 0 ? cleaned.slice(0, 160) : undefined;
}

function sanitizeRecord(
  discordUserId: string,
  raw: Partial<PairedDiscordAccountRecord> | null | undefined,
): PairedDiscordAccountRecord | null {
  if (!isValidSnowflake(discordUserId) || !raw || typeof raw !== 'object') {
    return null;
  }
  const status = raw.status === 'connected' ? 'connected' : 'pending';
  return {
    discordUserId,
    status,
    ...(typeof raw.emailPreview === 'string' && raw.emailPreview.trim()
      ? { emailPreview: raw.emailPreview.trim().slice(0, 160) }
      : {}),
    ...(typeof raw.accountId === 'string' && raw.accountId.trim()
      ? { accountId: raw.accountId.trim().slice(0, 128) }
      : {}),
    ...(typeof raw.source === 'string' && raw.source.trim()
      ? { source: raw.source.trim().slice(0, 64) }
      : {}),
    ...(typeof raw.lastPairCode === 'string' && raw.lastPairCode.trim()
      ? { lastPairCode: raw.lastPairCode.trim().slice(0, 64) }
      : {}),
    ...(typeof raw.lastRequestId === 'string' && raw.lastRequestId.trim()
      ? { lastRequestId: raw.lastRequestId.trim().slice(0, 128) }
      : {}),
    ...(typeof raw.connectedAt === 'string' && raw.connectedAt.trim()
      ? { connectedAt: raw.connectedAt.trim() }
      : {}),
    updatedAt:
      typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
        ? raw.updatedAt.trim()
        : new Date().toISOString(),
  };
}

export async function loadPairedAccounts(force = false): Promise<void> {
  const filePath = getPairedAccountsFilePath();
  if (pairedAccountsLoaded && !force) {
    try {
      const stat = fsSync.statSync(filePath);
      if (stat.mtimeMs === lastLoadedMtimeMs) {
        return;
      }
    } catch {
      return;
    }
  }
  pairedAccountsLoaded = true;

  try {
    const stat = await fs.stat(filePath);
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredPairedAccountsFile>;
    pairedAccountsCache.clear();

    if (parsed?.accounts && typeof parsed.accounts === 'object') {
      for (const [discordUserId, entry] of Object.entries(parsed.accounts)) {
        const clean = sanitizeRecord(discordUserId, entry);
        if (clean) {
          pairedAccountsCache.set(discordUserId, clean);
        }
      }
    }
    lastLoadedMtimeMs = stat.mtimeMs;
  } catch {
    // Missing paired accounts file on initial boot is expected.
  }
}

async function persistPairedAccounts(): Promise<void> {
  const filePath = getPairedAccountsFilePath();
  const payload: StoredPairedAccountsFile = {
    accounts: Object.fromEntries(pairedAccountsCache.entries()),
  };
  try {
    await fs.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
    const stat = await fs.stat(filePath);
    lastLoadedMtimeMs = stat.mtimeMs;
  } catch {
    // Non-fatal in read-only environments
  }
}

export function getPairedAccountRecord(
  discordUserId: string,
): PairedDiscordAccountRecord | null {
  return pairedAccountsCache.get(discordUserId) ?? null;
}

export function isDiscordAccountAlreadyRegistered(
  discordUserId: string,
  incoming?: {
    emailPreview?: string | null;
    accountId?: string | null;
  },
): boolean {
  const existing = pairedAccountsCache.get(discordUserId);
  if (!existing) {
    return false;
  }

  if (existing.status === 'connected') {
    return true;
  }

  const incomingAccountId = incoming?.accountId?.trim();
  if (incomingAccountId && existing.accountId && incomingAccountId !== existing.accountId) {
    return true;
  }

  const incomingEmail = normalizeEmailPreview(incoming?.emailPreview);
  const existingEmail = normalizeEmailPreview(existing.emailPreview);
  if (incomingEmail && existingEmail && incomingEmail !== existingEmail) {
    return true;
  }

  return false;
}

export async function recordPendingDiscordPairing(params: {
  discordUserId: string;
  emailPreview?: string | null;
  accountId?: string | null;
  pairCode?: string | null;
  requestId?: string | null;
}): Promise<PairedDiscordAccountRecord> {
  await loadPairedAccounts();
  const existing = pairedAccountsCache.get(params.discordUserId);
  const nowIso = new Date().toISOString();

  const next: PairedDiscordAccountRecord = {
    discordUserId: params.discordUserId,
    status: existing?.status === 'connected' ? 'connected' : 'pending',
    emailPreview:
      params.emailPreview?.trim() || existing?.emailPreview || undefined,
    accountId: params.accountId?.trim() || existing?.accountId || undefined,
    source: existing?.source ?? 'verify_pairing',
    lastPairCode: params.pairCode?.trim() || existing?.lastPairCode || undefined,
    lastRequestId: params.requestId?.trim() || existing?.lastRequestId || undefined,
    ...(existing?.connectedAt ? { connectedAt: existing.connectedAt } : {}),
    updatedAt: nowIso,
  };

  pairedAccountsCache.set(params.discordUserId, next);
  await persistPairedAccounts();
  return next;
}

export async function markDiscordAccountConnected(params: {
  discordUserId: string;
  emailPreview?: string | null;
  accountId?: string | null;
  source?: string;
}): Promise<PairedDiscordAccountRecord> {
  await loadPairedAccounts();
  const existing = pairedAccountsCache.get(params.discordUserId);
  const nowIso = new Date().toISOString();

  const next: PairedDiscordAccountRecord = {
    discordUserId: params.discordUserId,
    status: 'connected',
    emailPreview:
      params.emailPreview?.trim() || existing?.emailPreview || undefined,
    accountId: params.accountId?.trim() || existing?.accountId || undefined,
    source: params.source || existing?.source || 'zeroauth',
    ...(existing?.lastPairCode ? { lastPairCode: existing.lastPairCode } : {}),
    ...(existing?.lastRequestId ? { lastRequestId: existing.lastRequestId } : {}),
    connectedAt: existing?.connectedAt || nowIso,
    updatedAt: nowIso,
  };

  pairedAccountsCache.set(params.discordUserId, next);
  await persistPairedAccounts();
  return next;
}
