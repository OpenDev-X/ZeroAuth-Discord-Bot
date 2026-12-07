import { type Client } from 'discord.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  getBotConfig,
  isValidSnowflake,
  redactSensitiveText,
} from './config';
import { buildExpiryWarningDmEmbed, resolveGetKeyUrl } from './embeds';
import { getGuildRoleConfig, loadGuildSettings } from './guild-settings';
import { maskLicenseKey } from './permissions';
import { globalRateLimiter, RateLimitExceededError } from './rate-limiter';
import type { ExpiringLicenseRecord, ZeroAuthKeyDetails } from './types';
import { ZeroAuthApiError, zeroAuthClient } from './zeroauth-client';

const DEFAULT_STATE_FILE = path.join(os.tmpdir(), 'zeroauth-expiry-state.json');
const MAX_KNOWN_USERS = 5000;
const MAX_FALLBACK_LOOKUPS_PER_CYCLE = 15;
const FALLBACK_GUILD_FETCH_COOLDOWN_MS = 60 * 60_000;
const DM_FAILURE_COOLDOWN_MS = 12 * 60 * 60_000;
const BATCH_UNSUPPORTED_RETRY_MS = 6 * 60 * 60_000;
const ALERT_RETENTION_MS = 7 * 24 * 60 * 60_000;

interface PersistedExpiryState {
  notifiedAlerts: Record<string, number>;
  dmCooldownUntil: Record<string, number>;
  knownUserIds: string[];
  fallbackCursor: number;
}

export interface LicenseExpiryEvaluation {
  shouldWarn: boolean;
  reason?: string;
  discordUserId?: string;
  expiresAtMs?: number;
  remainingMs?: number;
  dedupeKey?: string;
}

export interface ExpiryCycleSummary {
  mode: 'batch' | 'fallback' | 'skipped';
  checkedCount: number;
  warningsSent: number;
  skippedAlreadyNotified: number;
  dmFailures: number;
}

const notifiedAlerts = new Map<string, number>();
const dmCooldownUntil = new Map<string, number>();
const knownUserIds = new Set<string>();
let fallbackCursor = 0;
let stateLoaded = false;
let stateDirty = false;
let batchUnsupportedUntil = 0;
let lastGuildMembersFetchAt = 0;

function getStateFilePath(): string {
  return process.env.EXPIRY_STATE_FILE?.trim() || DEFAULT_STATE_FILE;
}

function pruneStateMaps(nowMs: number): void {
  const alertCutoff = nowMs - ALERT_RETENTION_MS;
  for (const [key, expiresAtMs] of notifiedAlerts.entries()) {
    if (expiresAtMs < alertCutoff) {
      notifiedAlerts.delete(key);
      stateDirty = true;
    }
  }

  for (const [userId, untilMs] of dmCooldownUntil.entries()) {
    if (untilMs <= nowMs) {
      dmCooldownUntil.delete(userId);
      stateDirty = true;
    }
  }
}

export async function loadExpiryState(): Promise<void> {
  if (stateLoaded) {
    return;
  }
  stateLoaded = true;

  try {
    const raw = await fs.readFile(getStateFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedExpiryState>;

    if (parsed.notifiedAlerts && typeof parsed.notifiedAlerts === 'object') {
      for (const [key, val] of Object.entries(parsed.notifiedAlerts)) {
        if (typeof val === 'number' && Number.isFinite(val)) {
          notifiedAlerts.set(key, val);
        }
      }
    }

    if (parsed.dmCooldownUntil && typeof parsed.dmCooldownUntil === 'object') {
      for (const [userId, val] of Object.entries(parsed.dmCooldownUntil)) {
        if (isValidSnowflake(userId) && typeof val === 'number' && Number.isFinite(val)) {
          dmCooldownUntil.set(userId, val);
        }
      }
    }

    if (Array.isArray(parsed.knownUserIds)) {
      for (const userId of parsed.knownUserIds) {
        if (isValidSnowflake(userId)) {
          knownUserIds.add(userId);
        }
      }
    }

    if (typeof parsed.fallbackCursor === 'number' && parsed.fallbackCursor >= 0) {
      fallbackCursor = Math.floor(parsed.fallbackCursor);
    }

    pruneStateMaps(Date.now());
  } catch {
    // Missing or unreadable state file on first boot is normal; fall back cleanly.
  }
}

async function saveExpiryState(): Promise<void> {
  if (!stateDirty) {
    return;
  }

  const payload: PersistedExpiryState = {
    notifiedAlerts: Object.fromEntries(notifiedAlerts.entries()),
    dmCooldownUntil: Object.fromEntries(dmCooldownUntil.entries()),
    knownUserIds: Array.from(knownUserIds).slice(-MAX_KNOWN_USERS),
    fallbackCursor,
  };

  try {
    await fs.writeFile(getStateFilePath(), JSON.stringify(payload), 'utf8');
    stateDirty = false;
  } catch {
    // Read-only filesystem environments continue using in-memory deduplication.
  }
}

export function recordKnownLicensedUser(discordUserId: string | null | undefined): void {
  if (!isValidSnowflake(discordUserId)) {
    return;
  }
  if (!knownUserIds.has(discordUserId)) {
    if (knownUserIds.size >= MAX_KNOWN_USERS) {
      const oldest = knownUserIds.values().next().value;
      if (oldest) {
        knownUserIds.delete(oldest);
      }
    }
    knownUserIds.add(discordUserId);
    stateDirty = true;
  }
}

export function resetExpiryWorkerStateForTests(): void {
  notifiedAlerts.clear();
  dmCooldownUntil.clear();
  knownUserIds.clear();
  fallbackCursor = 0;
  stateLoaded = false;
  stateDirty = false;
  batchUnsupportedUntil = 0;
  lastGuildMembersFetchAt = 0;
}

export function evaluateLicenseExpiryWarning(
  license: ZeroAuthKeyDetails | null | undefined,
  nowMs = Date.now(),
  warningWindowHours = 48,
): LicenseExpiryEvaluation {
  if (!license) {
    return { shouldWarn: false, reason: 'missing_license' };
  }

  const normalizedStatus = license.status?.trim().toLowerCase();
  if (
    license.revoked === true ||
    normalizedStatus === 'revoked' ||
    normalizedStatus === 'disabled' ||
    normalizedStatus === 'banned'
  ) {
    return { shouldWarn: false, reason: 'revoked' };
  }

  if (license.expired === true || normalizedStatus === 'expired') {
    return { shouldWarn: false, reason: 'already_expired' };
  }

  const normalizedType = license.type?.trim().toLowerCase();
  if (normalizedType === 'permanent' || !license.expiresAt) {
    return { shouldWarn: false, reason: 'permanent_or_no_expiry' };
  }

  const expiresAtMs = Date.parse(license.expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return { shouldWarn: false, reason: 'invalid_expires_at' };
  }

  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) {
    return { shouldWarn: false, reason: 'already_expired' };
  }

  const windowMs = warningWindowHours * 60 * 60_000;
  if (remainingMs > windowMs) {
    return { shouldWarn: false, reason: 'outside_warning_window' };
  }

  const discordUserId = license.discordUserId?.trim();
  if (!isValidSnowflake(discordUserId)) {
    return { shouldWarn: false, reason: 'missing_discord_user' };
  }

  const rawKey = license.licenseKey || license.key;
  const keyIdentifier = license.maskedKey?.trim() || maskLicenseKey(rawKey) || 'linked';
  const expiresAtSec = Math.floor(expiresAtMs / 1000);
  const dedupeKey = `${discordUserId}:${keyIdentifier}:${expiresAtSec}`;

  return {
    shouldWarn: true,
    discordUserId,
    expiresAtMs,
    remainingMs,
    dedupeKey,
  };
}

function isBatchActionUnsupportedError(error: unknown): boolean {
  if (!(error instanceof ZeroAuthApiError)) {
    return false;
  }
  if (error.status === 400 || error.status === 404 || error.status === 405) {
    return true;
  }
  const msg = error.message.toLowerCase();
  return (
    error.code === 'ZA_INVALID_ACTION' ||
    error.code === 'ZA_UNKNOWN_ACTION' ||
    msg.includes('unknown action') ||
    msg.includes('unsupported action') ||
    msg.includes('invalid action')
  );
}

function hasInteractiveRateHeadroom(): boolean {
  const snapshot = globalRateLimiter.getSnapshot();
  if (snapshot.backoffRemainingSeconds > 0) {
    return false;
  }
  const safeCeiling = Math.max(5, snapshot.interactiveLimitPerMinute - 10);
  return snapshot.usedLastMinute < safeCeiling;
}

async function gatherFallbackCandidateUserIds(
  client: Client,
  nowMs: number,
): Promise<string[]> {
  const config = getBotConfig();
  const homeGuilds = [config.mainGuildId, config.backupGuildId].filter(
    (id): id is string => Boolean(id),
  );
  const shouldFetchMembers = nowMs - lastGuildMembersFetchAt >= FALLBACK_GUILD_FETCH_COOLDOWN_MS;

  for (const guildId of homeGuilds) {
    const guild =
      client.guilds.cache.get(guildId) ??
      (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) {
      continue;
    }

    const guildRoles = getGuildRoleConfig(guildId);
    const roleFilter = guildRoles.buyerRoleId || guildRoles.verifiedRoleId;

    if (shouldFetchMembers) {
      await guild.members.fetch({ limit: 500 }).catch(() => undefined);
      lastGuildMembersFetchAt = nowMs;
    }

    for (const member of guild.members.cache.values()) {
      if (member.user.bot) {
        continue;
      }
      if (roleFilter && !member.roles.cache.has(roleFilter)) {
        continue;
      }
      recordKnownLicensedUser(member.id);
    }
  }

  return Array.from(knownUserIds);
}

async function sendExpiryWarningDm(params: {
  client: Client;
  record: ExpiringLicenseRecord;
  nowMs: number;
  warningHours: number;
  hubName?: string;
  defaultGetKeyUrl?: string | null;
}): Promise<'sent' | 'skipped_notified' | 'skipped_not_due' | 'failed'> {
  const evaluation = evaluateLicenseExpiryWarning(
    params.record,
    params.nowMs,
    params.warningHours,
  );

  if (
    !evaluation.shouldWarn ||
    !evaluation.discordUserId ||
    !evaluation.expiresAtMs ||
    !evaluation.dedupeKey
  ) {
    return 'skipped_not_due';
  }

  if (notifiedAlerts.has(evaluation.dedupeKey)) {
    return 'skipped_notified';
  }

  const cooldownUntil = dmCooldownUntil.get(evaluation.discordUserId) ?? 0;
  if (cooldownUntil > params.nowMs) {
    return 'skipped_notified';
  }

  try {
    const user = await params.client.users.fetch(evaluation.discordUserId);
    const { embed, components } = buildExpiryWarningDmEmbed({
      hubName: params.hubName,
      license: params.record,
      expiresAtMs: evaluation.expiresAtMs,
      nowMs: params.nowMs,
      warningWindowHours: params.warningHours,
      getKeyUrl: params.record.getKeyUrl || params.defaultGetKeyUrl,
    });

    await user.send({ embeds: [embed], components });
    notifiedAlerts.set(evaluation.dedupeKey, evaluation.expiresAtMs);
    dmCooldownUntil.delete(evaluation.discordUserId);
    stateDirty = true;
    return 'sent';
  } catch (error) {
    dmCooldownUntil.set(
      evaluation.discordUserId,
      params.nowMs + DM_FAILURE_COOLDOWN_MS,
    );
    stateDirty = true;

    const msg = redactSensitiveText(
      error instanceof Error ? error.message : 'Unable to send expiry warning DM',
    );
    console.warn(
      `[ZeroAuth Expiry] Failed to DM user ${evaluation.discordUserId}: ${msg}`,
    );
    return 'failed';
  }
}

export async function runExpiryCheckCycle(
  client: Client,
  options?: { nowMs?: number; warningHours?: number },
): Promise<ExpiryCycleSummary> {
  await Promise.all([loadExpiryState(), loadGuildSettings()]);

  const config = getBotConfig();
  const nowMs = options?.nowMs ?? Date.now();
  const warningHours = options?.warningHours ?? config.expiryWarningHours;
  pruneStateMaps(nowMs);

  const summary: ExpiryCycleSummary = {
    mode: 'skipped',
    checkedCount: 0,
    warningsSent: 0,
    skippedAlreadyNotified: 0,
    dmFailures: 0,
  };

  if (!hasInteractiveRateHeadroom()) {
    await saveExpiryState();
    return summary;
  }

  // Primary path: batch-query ZeroAuth Gateway for licenses expiring within 48h
  if (nowMs >= batchUnsupportedUntil) {
    try {
      const response = await zeroAuthClient.fetchExpiringLicenses(warningHours, 100);
      const records =
        response.licenses ??
        response.expiringLicenses ??
        response.keys ??
        [];

      summary.mode = 'batch';
      summary.checkedCount = records.length;

      const hubName = response.project?.name;
      const defaultGetKeyUrl = resolveGetKeyUrl(response);

      for (const record of records) {
        if (record.discordUserId) {
          recordKnownLicensedUser(record.discordUserId);
        }

        const outcome = await sendExpiryWarningDm({
          client,
          record,
          nowMs,
          warningHours,
          hubName,
          defaultGetKeyUrl,
        });

        if (outcome === 'sent') summary.warningsSent += 1;
        else if (outcome === 'skipped_notified') summary.skippedAlreadyNotified += 1;
        else if (outcome === 'failed') summary.dmFailures += 1;
      }

      await saveExpiryState();
      return summary;
    } catch (error) {
      if (error instanceof RateLimitExceededError) {
        await saveExpiryState();
        return summary;
      }
      if (error instanceof ZeroAuthApiError && error.code === 'ZA_RATE_LIMITED') {
        await saveExpiryState();
        return summary;
      }
      if (!isBatchActionUnsupportedError(error)) {
        const msg = redactSensitiveText(
          error instanceof Error ? error.message : 'Expiring license poll failed',
        );
        console.warn(`[ZeroAuth Expiry] Batch license poll warning: ${msg}`);
        await saveExpiryState();
        return summary;
      }

      batchUnsupportedUntil = nowMs + BATCH_UNSUPPORTED_RETRY_MS;
    }
  }

  // Fallback path: check known / home-guild buyer members via worker-scoped lookupKey
  const candidates = await gatherFallbackCandidateUserIds(client, nowMs);
  if (candidates.length === 0) {
    await saveExpiryState();
    return summary;
  }

  summary.mode = 'fallback';
  const status = await zeroAuthClient.getStatus(false).catch(() => null);
  const hubName = status?.project?.name;
  const defaultGetKeyUrl = resolveGetKeyUrl(status);

  const checksToRun = Math.min(candidates.length, MAX_FALLBACK_LOOKUPS_PER_CYCLE);
  const startIndex = fallbackCursor % candidates.length;

  for (let offset = 0; offset < checksToRun; offset += 1) {
    if (!hasInteractiveRateHeadroom()) {
      break;
    }

    const index = (startIndex + offset) % candidates.length;
    const discordUserId = candidates[index];
    fallbackCursor = (index + 1) % candidates.length;
    stateDirty = true;

    try {
      const lookup = await zeroAuthClient.lookupKey({ discordUserId }, 'worker');
      summary.checkedCount += 1;

      const keyDetails = lookup.key ?? lookup.linkedKey;
      if (!keyDetails) {
        continue;
      }

      const record: ExpiringLicenseRecord = {
        ...keyDetails,
        discordUserId: keyDetails.discordUserId || discordUserId,
        getKeyUrl: resolveGetKeyUrl(lookup, defaultGetKeyUrl),
      };

      const outcome = await sendExpiryWarningDm({
        client,
        record,
        nowMs,
        warningHours,
        hubName: lookup.project?.name || hubName,
        defaultGetKeyUrl,
      });

      if (outcome === 'sent') summary.warningsSent += 1;
      else if (outcome === 'skipped_notified') summary.skippedAlreadyNotified += 1;
      else if (outcome === 'failed') summary.dmFailures += 1;
    } catch (error) {
      if (
        error instanceof RateLimitExceededError ||
        (error instanceof ZeroAuthApiError && error.code === 'ZA_RATE_LIMITED')
      ) {
        break;
      }
      // Missing/unlinked user lookups are expected and ignored safely
    }
  }

  await saveExpiryState();
  return summary;
}

export function startLicenseExpiryWorker(client: Client): () => void {
  const { expiryCheckIntervalMs } = getBotConfig();
  let stopped = false;
  let running = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async () => {
    if (stopped || running) {
      return;
    }
    running = true;

    try {
      const summary = await runExpiryCheckCycle(client);
      if (summary.warningsSent > 0) {
        console.info(
          `[ZeroAuth Expiry] Sent ${summary.warningsSent} 48h expiration warning DM(s) (${summary.mode} mode).`,
        );
      }
    } catch (error) {
      const msg = redactSensitiveText(
        error instanceof Error ? error.message : 'Expiry worker error',
      );
      console.warn(`[ZeroAuth Expiry] Check cycle error: ${msg}`);
    } finally {
      running = false;
      if (!stopped) {
        timer = setTimeout(() => {
          void tick();
        }, expiryCheckIntervalMs);
      }
    }
  };

  void loadExpiryState();
  timer = setTimeout(() => {
    void tick();
  }, 20_000);

  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    void saveExpiryState();
  };
}
