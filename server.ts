import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';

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
const SERVER_MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url));
for (const baseDir of Array.from(new Set([SERVER_MODULE_ROOT, process.cwd()]))) {
  loadEnvFileWithNonEmptyOverride(path.resolve(baseDir, '.env'));
  loadEnvFileWithNonEmptyOverride(path.resolve(baseDir, '.env.local'));
}

const PORT = 3000;
const HOST = '0.0.0.0';
const SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const SNOWFLAKE_REGEX = /^\d{17,20}$/;
const SETTINGS_FILE_PATH = path.resolve(
  process.cwd(),
  process.env.GUILD_SETTINGS_FILE?.trim() || 'zeroauth-guild-settings.json',
);
const RUNTIME_STATE_FILE_PATH = path.resolve(
  process.cwd(),
  process.env.RUNTIME_STATE_FILE?.trim() || 'zeroauth-runtime-state.json',
);

// In-memory session signing fallback (read from env when configured)
const SESSION_SECRET =
  process.env.SESSION_SIGNING_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

interface ClaimedCredential {
  salt: string;
  hash: string;
  claimedAt: string;
}

let claimedAdminCredential: ClaimedCredential | null = null;
const revokedTokenIds = new Set<string>();

interface LoginAttemptBucket {
  count: number;
  resetAt: number;
}

const authRateLimitMap = new Map<string, LoginAttemptBucket>();
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = 10;

interface GuildRoleSettings {
  buyerRoleId: string | null;
  verifiedRoleId: string | null;
  allowedKeyGenRoleIds: string[];
  projectApiKeyEncrypted?: string | null;
  projectApiKeyHint?: string | null;
  updatedAt?: string;
  updatedBy?: string;
}

type SpecialistBotKey = 'security' | 'support' | 'community' | 'ai';

interface CommandMetadata {
  name: string;
  usage: string;
  description: string;
  category: 'user' | 'admin';
  permissionScope: string;
  bot: 'main' | SpecialistBotKey;
  botLabel: string;
}

const COMMAND_CATALOG: CommandMetadata[] = [
  {
    name: 'verify',
    usage: '/verify <pair_code>',
    description:
      'Pair your Discord account via Add to My Apps and receive your 6-digit verification OTP',
    category: 'user',
    permissionScope: 'Everyone (DMs, Private Chats & Any Server via User Install)',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'redeem',
    usage: '/redeem <key>',
    description: 'Redeem a ZeroAuth license key and link it to your Discord account',
    category: 'user',
    permissionScope: 'Everyone in authorized guild',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'getscript',
    usage: '/getscript [script_id]',
    description: 'Get your personalized 1-line Roblox loadstring loader',
    category: 'user',
    permissionScope: 'Verified / Licensed Member',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'resethwid',
    usage: '/resethwid',
    description: 'Reset your bound HWID devices within project cooldown rules',
    category: 'user',
    permissionScope: 'Licensed Member',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'getkey',
    usage: '/getkey',
    description: 'Open the ZeroAuth Get-Key checkpoint portal for this hub',
    category: 'user',
    permissionScope: 'Everyone in authorized guild',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'mykey',
    usage: '/mykey',
    description: 'Inspect your linked ZeroAuth key expiration and device quota',
    category: 'user',
    permissionScope: 'Licensed Member',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'help',
    usage: '/help',
    description: 'List available ZeroAuth commands and usage details',
    category: 'user',
    permissionScope: 'Everyone',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'panel',
    usage: '/panel [channel]',
    description: 'Post or refresh the interactive ZeroAuth control panel',
    category: 'admin',
    permissionScope: 'Server Owner / Certified Role',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'genkey',
    usage: '/genkey [type] [count] [duration_days] [max_devices] [user] [hours] [prefix] [dm_user]',
    description: 'Mint ZeroAuth license key(s) for redemption (Server Owner Only)',
    category: 'admin',
    permissionScope: 'Server Owner Only',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'lookup',
    usage: '/lookup [key] [user]',
    description: 'Inspect any user or raw license key and its HWID bindings',
    category: 'admin',
    permissionScope: 'Server Owner Only',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'adminresethwid',
    usage: '/adminresethwid [user] [key]',
    description: 'Reset HWID bindings for a user or key bypassing cooldowns',
    category: 'admin',
    permissionScope: 'Server Owner Only',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'revoke',
    usage: '/revoke <key>',
    description: 'Immediately revoke a leaked or abused ZeroAuth license key',
    category: 'admin',
    permissionScope: 'Server Owner Only',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'setup',
    usage: '/setup [buyer_role] [panel_channel] [verified_role] [auto_create]',
    description: 'Configure ZeroAuth Buyer Role, Panel Channel & Verified Roles',
    category: 'admin',
    permissionScope: 'Server Owner Only',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'botstatus',
    usage: '/botstatus',
    description: 'Fetch live ZeroAuth metrics, uptime, API health, and failover status',
    category: 'admin',
    permissionScope: 'Server Owner Only',
    bot: 'main',
    botLabel: 'Main Bot (Public)',
  },
  {
    name: 'mod',
    usage: '/mod <warn|warnings|clearwarns|timeout|kick|ban|unban|purge|lock|unlock|quarantine|unquarantine|altshield>',
    description: 'Staff moderation, AutoMod enforcement, Alt-Account Join Shield & quarantine controls',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff)',
    bot: 'security',
    botLabel: 'Security Bot',
  },
  {
    name: 'antinuke',
    usage: '/antinuke <status|snapshot|restore|toggle|mode|whitelist>',
    description:
      'Autonomous Anti-Nuke detection, attacker neutralization & automatic pre-nuke server restoration',
    category: 'admin',
    permissionScope: 'Main Server Only (Owner / Staff)',
    bot: 'security',
    botLabel: 'Security Bot',
  },
  {
    name: 'security-prefix',
    usage: '.warn | .timeout | .kick | .ban | .purge | .lock | .quarantine | .altshield | .antinuke | .backup | .restore',
    description: 'Fast prefix moderation & Anti-Nuke snapshot/restore commands with auto-deleted triggers',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff)',
    bot: 'security',
    botLabel: 'Security Bot',
  },
  {
    name: 'buildserver',
    usage: '/buildserver (or .buildserver | .build)',
    description:
      'Build or refresh Official ZeroAuth channels: separated #welcome, #rules-and-roles, #website-and-links, #verify, tickets & logs',
    category: 'admin',
    permissionScope: 'Main Server Owner Only',
    bot: 'support',
    botLabel: 'Support Bot',
  },
  {
    name: 'officialsetup',
    usage: '/officialsetup (or .setup)',
    description:
      'Alias for /buildserver — provision Official ZeroAuth tickets, separated welcome/rules, website links, #verify portal & message guard',
    category: 'admin',
    permissionScope: 'Main Server Owner Only',
    bot: 'support',
    botLabel: 'Support Bot',
  },
  {
    name: 'audit',
    usage: '/audit [limit] (or .audit)',
    description: 'View live system audit of dedicated channels, role bindings, tickets & audit ledger',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff)',
    bot: 'support',
    botLabel: 'Support Bot',
  },
  {
    name: 'botstatus',
    usage: '/botstatus (or .botstatus)',
    description: 'Inspect Support Bot gateway latency, API health, uptime & active license telemetry',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff)',
    bot: 'support',
    botLabel: 'Support Bot',
  },
  {
    name: 'ticket',
    usage: '/ticket <panel|claim|close|add|remove>',
    description: 'Deploy ticket launcher panel or manage active support tickets via slash commands',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff / Ticket Opener)',
    bot: 'support',
    botLabel: 'Support Bot',
  },
  {
    name: 'welcomepanel',
    usage: '/welcomepanel (or .welcomepanel)',
    description: 'Refresh Welcome Lounge, Rules & Ping-Roles, Official Website Links & Verify portal panels',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff)',
    bot: 'support',
    botLabel: 'Support Bot',
  },
  {
    name: 'support-prefix',
    usage: '.buildserver | .setup | .ticketpanel | .welcomepanel | .audit | .botstatus | .close | .claim | .add @user | .remove @user | .help',
    description: 'Manage server build, 4-category support tickets, transcripts, feedback ratings & server panels',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff / Ticket Opener)',
    bot: 'support',
    botLabel: 'Support Bot',
  },
  {
    name: 'scripts',
    usage: '/scripts (or .scripts | .syncroles)',
    description: 'Browse hosted scripts catalog and self-sync ZeroAuth roles in your main server',
    category: 'user',
    permissionScope: 'Main Server Only (Members)',
    bot: 'community',
    botLabel: 'Community Bot',
  },
  {
    name: 'publish',
    usage: '/publish <announce|changelog|statusboard|drop> (or .announce | .changelog | .statuspost | .drop)',
    description: 'Publish announcements, changelogs, live status board & flash license key drops',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff)',
    bot: 'community',
    botLabel: 'Community Bot',
  },
  {
    name: 'giveaway',
    usage: '/giveaway <start|end> (or .giveaway | .gend)',
    description: 'Run timed license key giveaways with automatic DM minting to winners',
    category: 'admin',
    permissionScope: 'Main Server Only (Staff)',
    bot: 'community',
    botLabel: 'Community Bot',
  },
  {
    name: 'aichannel',
    usage: '/aichannel <channel> <enabled>',
    description:
      'Configure automated stateless AI replies for a channel (Powered by ZeroAuth X ModelDock)',
    category: 'admin',
    permissionScope: 'Main Server Owner Only',
    bot: 'ai',
    botLabel: 'AI Assistant Bot',
  },
];

function isValidSnowflake(value: unknown): value is string {
  return typeof value === 'string' && SNOWFLAKE_REGEX.test(value.trim());
}

function redactSensitiveText(input: string): string {
  let output = input
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/za_(?:live|test|bot|sec)_[A-Za-z0-9_-]+/gi, 'za_[REDACTED]')
    .replace(
      /[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}/g,
      '[DISCORD_TOKEN_REDACTED]',
    );

  const secretValues = [
    process.env.DISCORD_BOT_TOKEN?.trim(),
    process.env.DISCORD_TOKEN?.trim(),
    process.env.SECURITY_BOT_TOKEN?.trim(),
    process.env.SUPPORT_BOT_TOKEN?.trim(),
    process.env.COMMUNITY_BOT_TOKEN?.trim(),
    process.env.ZEROAUTH_API_KEY?.trim(),
    process.env.ZEROAUTH_PROJECT_API_KEY?.trim(),
    process.env.DISCORD_BOT_API_SECRET?.trim(),
    process.env.ZEROAUTH_BOT_SECRET?.trim(),
    process.env.ADMIN_ACCESS_PASSCODE?.trim(),
  ];

  for (const secret of secretValues) {
    if (secret && secret.length >= 6 && output.includes(secret)) {
      output = output.split(secret).join('[SECRET_REDACTED]');
    }
  }

  return output;
}

type BotRuntimeStatus = 'stopped' | 'starting' | 'running' | 'error';

interface BotLogEntry {
  id: number;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

interface BotSystemHealth {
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

interface BotRuntimeSnapshot {
  status: BotRuntimeStatus;
  pid: number | null;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  lastError: string | null;
  autoRestartEnabled: boolean;
  antiSleepEnabled: boolean;
  antiSleepLastPingAt: string | null;
  antiSleepLastPingOk: boolean | null;
  desiredRunning: boolean;
  restartCount: number;
  maxAutoRestarts: number;
  nextRestartAt: string | null;
  logs: BotLogEntry[];
  health?: BotSystemHealth;
}

const MAX_BOT_LOGS = 120;
const MAX_CONSECUTIVE_AUTO_RESTARTS = 5;
const HEALTHY_UPTIME_RESET_MS = 60_000;
const ANTI_SLEEP_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
const TSX_CLI_PATH = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
const BOT_ENTRY_PATH = path.resolve(process.cwd(), 'bot/index.ts');
const BOT_DEPLOY_PATH = path.resolve(process.cwd(), 'bot/deploy-commands.ts');

let botProcess: ChildProcess | null = null;
let botStatus: BotRuntimeStatus = 'stopped';
let botStartedAt: string | null = null;
let botStoppedAt: string | null = null;
let botExitCode: number | null = null;
let botLastError: string | null = null;
let botStoppingRequested = false;
let botAutoRestartEnabled = process.env.AUTO_RESTART_BOT !== 'false';
let botAntiSleepEnabled = process.env.ANTI_SLEEP_ENABLED !== 'false';
let botDesiredRunning = process.env.AUTO_START_BOT !== 'false';
let antiSleepLastPingAt: string | null = null;
let antiSleepLastPingOk: boolean | null = null;
let antiSleepTimer: ReturnType<typeof setInterval> | null = null;
let lastObservedPublicOrigin: string | null = null;
let botConsecutiveCrashes = 0;
let botNextRestartAt: string | null = null;
let botAutoRestartTimer: ReturnType<typeof setTimeout> | null = null;
let botHealthyTimer: ReturnType<typeof setTimeout> | null = null;
let botLogSeq = 1;
const botLogs: BotLogEntry[] = [];

// -----------------------------------------------------------------------------
// Main-Server-Only Specialist Bot Process Manager
// -----------------------------------------------------------------------------

interface SpecialistBotDescriptor {
  key: SpecialistBotKey;
  name: string;
  description: string;
  tokenEnvKey: string;
  clientIdEnvKey: string;
  entryPath: string;
}

interface SpecialistBotManagerState {
  descriptor: SpecialistBotDescriptor;
  process: ChildProcess | null;
  status: BotRuntimeStatus;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  lastError: string | null;
  stoppingRequested: boolean;
  consecutiveCrashes: number;
  restartTimer: ReturnType<typeof setTimeout> | null;
  healthyTimer: ReturnType<typeof setTimeout> | null;
  logSeq: number;
  logs: BotLogEntry[];
}

const MAX_SPECIALIST_LOGS = 80;

const SPECIALIST_DESCRIPTORS: Record<SpecialistBotKey, SpecialistBotDescriptor> = {
  security: {
    key: 'security',
    name: 'Security & AutoMod Bot',
    description:
      'Autonomous Anti-Nuke + Auto-Restore, AutoMod, /mod, Alt-Account Shield & Quarantine (Main Server Only)',
    tokenEnvKey: 'SECURITY_BOT_TOKEN',
    clientIdEnvKey: 'SECURITY_BOT_CLIENT_ID',
    entryPath: path.resolve(process.cwd(), 'bot/bots/security-bot.ts'),
  },
  support: {
    key: 'support',
    name: 'Support & Setup Bot',
    description: '4-Category Tickets, Transcripts, #verify Purge & .setup (Main Server Only)',
    tokenEnvKey: 'SUPPORT_BOT_TOKEN',
    clientIdEnvKey: 'SUPPORT_BOT_CLIENT_ID',
    entryPath: path.resolve(process.cwd(), 'bot/bots/support-bot.ts'),
  },
  community: {
    key: 'community',
    name: 'Community & Events Bot',
    description: 'Live Status Board, Timed Giveaways, Key Drops & Welcomes (Main Server Only)',
    tokenEnvKey: 'COMMUNITY_BOT_TOKEN',
    clientIdEnvKey: 'COMMUNITY_BOT_CLIENT_ID',
    entryPath: path.resolve(process.cwd(), 'bot/bots/community-bot.ts'),
  },
  ai: {
    key: 'ai',
    name: 'AI Assistant Bot',
    description:
      'ZeroAuth X ModelDock AI with Owner /aichannel setup & automated channel chat (Main Server Only)',
    tokenEnvKey: 'AI_BOT_TOKEN',
    clientIdEnvKey: 'AI_BOT_CLIENT_ID',
    entryPath: path.resolve(process.cwd(), 'bot/bots/ai-assistant-bot.ts'),
  },
};

function createInitialSpecialistState(
  descriptor: SpecialistBotDescriptor,
): SpecialistBotManagerState {
  return {
    descriptor,
    process: null,
    status: 'stopped',
    startedAt: null,
    stoppedAt: null,
    exitCode: null,
    lastError: null,
    stoppingRequested: false,
    consecutiveCrashes: 0,
    restartTimer: null,
    healthyTimer: null,
    logSeq: 1,
    logs: [],
  };
}

const specialistBots: Record<SpecialistBotKey, SpecialistBotManagerState> = {
  security: createInitialSpecialistState(SPECIALIST_DESCRIPTORS.security),
  support: createInitialSpecialistState(SPECIALIST_DESCRIPTORS.support),
  community: createInitialSpecialistState(SPECIALIST_DESCRIPTORS.community),
  ai: createInitialSpecialistState(SPECIALIST_DESCRIPTORS.ai),
};

function isSpecialistBotKey(value: string): value is SpecialistBotKey {
  return (
    value === 'security' ||
    value === 'support' ||
    value === 'community' ||
    value === 'ai'
  );
}

function pushSpecialistLog(
  state: SpecialistBotManagerState,
  stream: 'stdout' | 'stderr' | 'system',
  raw: string,
): void {
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    state.logs.push({
      id: state.logSeq++,
      timestamp: new Date().toISOString(),
      stream,
      text: redactSensitiveText(trimmed),
    });
    if (state.logs.length > MAX_SPECIALIST_LOGS) {
      state.logs.shift();
    }
  }
}

function readAntiNukeSummaryForSecurityBot() {
  const filePath = path.resolve(
    process.cwd(),
    process.env.ANTINUKE_STATE_FILE?.trim() || 'zeroauth-antinuke-state.json',
  );
  try {
    if (!fsSync.existsSync(filePath)) {
      return {
        enabled: true,
        snapshotsCount: 0,
        latestSnapshotAt: null,
        incidentsCount: 0,
        lastIncidentAt: null,
      };
    }
    const raw = fsSync.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      guilds?: Record<
        string,
        {
          enabled?: boolean;
          snapshots?: Array<{ createdAt?: string }>;
          incidents?: Array<{ detectedAt?: string }>;
          lastIncidentAt?: string | null;
        }
      >;
    };
    const guilds = Object.values(parsed?.guilds ?? {});
    if (guilds.length === 0) {
      return {
        enabled: true,
        snapshotsCount: 0,
        latestSnapshotAt: null,
        incidentsCount: 0,
        lastIncidentAt: null,
      };
    }
    let enabled = false;
    let snapshotsCount = 0;
    let latestSnapshotAt: string | null = null;
    let incidentsCount = 0;
    let lastIncidentAt: string | null = null;

    for (const g of guilds) {
      if (g.enabled !== false) enabled = true;
      const snaps = Array.isArray(g.snapshots) ? g.snapshots : [];
      const incs = Array.isArray(g.incidents) ? g.incidents : [];
      snapshotsCount += snaps.length;
      incidentsCount += incs.length;
      if (snaps[0]?.createdAt && (!latestSnapshotAt || snaps[0].createdAt > latestSnapshotAt)) {
        latestSnapshotAt = snaps[0].createdAt;
      }
      const incTs = g.lastIncidentAt || incs[0]?.detectedAt || null;
      if (incTs && (!lastIncidentAt || incTs > lastIncidentAt)) {
        lastIncidentAt = incTs;
      }
    }

    return {
      enabled,
      snapshotsCount,
      latestSnapshotAt,
      incidentsCount,
      lastIncidentAt,
    };
  } catch {
    return {
      enabled: true,
      snapshotsCount: 0,
      latestSnapshotAt: null,
      incidentsCount: 0,
      lastIncidentAt: null,
    };
  }
}

function getSpecialistBotSnapshot(botKey: SpecialistBotKey) {
  const state = specialistBots[botKey];
  const tokenConfigured = Boolean(process.env[state.descriptor.tokenEnvKey]?.trim());
  const clientIdConfigured = Boolean(process.env[state.descriptor.clientIdEnvKey]?.trim());
  return {
    key: state.descriptor.key,
    name: state.descriptor.name,
    description: state.descriptor.description,
    tokenEnvKey: state.descriptor.tokenEnvKey,
    tokenConfigured,
    clientIdEnvKey: state.descriptor.clientIdEnvKey,
    clientIdConfigured,
    status: state.status,
    pid: state.process?.pid ?? null,
    startedAt: state.startedAt,
    stoppedAt: state.stoppedAt,
    exitCode: state.exitCode,
    lastError: state.lastError,
    logs: [...state.logs],
    ...(botKey === 'security' ? { antiNukeSummary: readAntiNukeSummaryForSecurityBot() } : {}),
  };
}

function getAllSpecialistSnapshots() {
  return (['security', 'support', 'community', 'ai'] as SpecialistBotKey[]).map((key) =>
    getSpecialistBotSnapshot(key),
  );
}

function startSpecialistBot(
  botKey: SpecialistBotKey,
  options?: { fromAutoRestart?: boolean; fromAutoStart?: boolean },
) {
  const state = specialistBots[botKey];
  if (state.restartTimer) {
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
  }

  if (
    state.process &&
    state.process.exitCode === null &&
    !state.process.killed &&
    (state.status === 'running' || state.status === 'starting')
  ) {
    return { ok: true, bot: getSpecialistBotSnapshot(botKey) };
  }

  const token = process.env[state.descriptor.tokenEnvKey]?.trim();
  if (!token) {
    const msg = `Missing ${state.descriptor.tokenEnvKey} in environment secrets.`;
    state.status = 'error';
    state.lastError = msg;
    pushSpecialistLog(state, 'system', msg);
    return { ok: false, error: msg, bot: getSpecialistBotSnapshot(botKey) };
  }

  if (!options?.fromAutoRestart) {
    state.consecutiveCrashes = 0;
  }

  state.stoppingRequested = false;
  state.status = 'starting';
  state.startedAt = new Date().toISOString();
  state.stoppedAt = null;
  state.exitCode = null;
  state.lastError = null;
  pushSpecialistLog(
    state,
    'system',
    options?.fromAutoRestart
      ? `Auto-restarting ${state.descriptor.name}...`
      : `Starting ${state.descriptor.name}...`,
  );

  const child = spawn(process.execPath, [TSX_CLI_PATH, state.descriptor.entryPath], {
    cwd: process.cwd(),
    shell: false,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  state.process = child;

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    pushSpecialistLog(state, 'stdout', text);
    if (text.includes('Logged in as') && state.process === child && !state.stoppingRequested) {
      state.status = 'running';
      if (state.healthyTimer) {
        clearTimeout(state.healthyTimer);
      }
      state.healthyTimer = setTimeout(() => {
        if (state.process === child && state.status === 'running') {
          state.consecutiveCrashes = 0;
        }
      }, HEALTHY_UPTIME_RESET_MS);
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    pushSpecialistLog(state, 'stderr', text);
    const cleaned = redactSensitiveText(text).trim();
    if (cleaned && state.process === child && !state.stoppingRequested) {
      state.lastError = cleaned.split(/\r?\n/).pop() || cleaned;
    }
  });

  child.on('error', (err) => {
    if (state.process !== child) return;
    if (state.healthyTimer) {
      clearTimeout(state.healthyTimer);
      state.healthyTimer = null;
    }
    const msg = redactSensitiveText(err.message || 'Failed to spawn specialist bot process.');
    state.process = null;
    state.status = 'error';
    state.stoppedAt = new Date().toISOString();
    state.lastError = msg;
    pushSpecialistLog(state, 'system', `Runtime error: ${msg}`);
  });

  child.on('exit', (code) => {
    if (state.process !== child) return;
    if (state.healthyTimer) {
      clearTimeout(state.healthyTimer);
      state.healthyTimer = null;
    }
    state.process = null;
    state.stoppedAt = new Date().toISOString();
    state.exitCode = code;

    if (state.stoppingRequested) {
      state.status = 'stopped';
      state.lastError = null;
      state.consecutiveCrashes = 0;
      pushSpecialistLog(state, 'system', `${state.descriptor.name} stopped by operator.`);
      state.stoppingRequested = false;
      return;
    }

    if (code !== 0) {
      state.status = 'error';
      if (!state.lastError) {
        state.lastError = `Process exited with code ${code ?? 'unknown'}.`;
      }
      pushSpecialistLog(state, 'system', `Exited unexpectedly (code ${code ?? 'unknown'}).`);
      if (
        botAutoRestartEnabled &&
        process.env[state.descriptor.tokenEnvKey]?.trim() &&
        state.consecutiveCrashes < MAX_CONSECUTIVE_AUTO_RESTARTS
      ) {
        state.consecutiveCrashes += 1;
        const delayMs = Math.min(30_000, 3_000 * Math.pow(2, state.consecutiveCrashes - 1));
        pushSpecialistLog(
          state,
          'system',
          `Auto-restarting in ${Math.round(delayMs / 1000)}s (attempt ${state.consecutiveCrashes}/${MAX_CONSECUTIVE_AUTO_RESTARTS})...`,
        );
        state.restartTimer = setTimeout(() => {
          state.restartTimer = null;
          if (!state.stoppingRequested) {
            startSpecialistBot(botKey, { fromAutoRestart: true });
          }
        }, delayMs);
      }
    } else {
      state.status = 'stopped';
      pushSpecialistLog(state, 'system', `${state.descriptor.name} exited cleanly.`);
    }
    state.stoppingRequested = false;
  });

  return { ok: true, bot: getSpecialistBotSnapshot(botKey) };
}

async function stopSpecialistBot(botKey: SpecialistBotKey) {
  const state = specialistBots[botKey];
  if (state.restartTimer) {
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
  }
  if (state.healthyTimer) {
    clearTimeout(state.healthyTimer);
    state.healthyTimer = null;
  }

  const child = state.process;
  if (!child) {
    state.status = 'stopped';
    state.consecutiveCrashes = 0;
    return getSpecialistBotSnapshot(botKey);
  }

  state.stoppingRequested = true;
  pushSpecialistLog(state, 'system', `Stopping ${state.descriptor.name}...`);

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      finish();
    }, 3_000);

    child.once('exit', () => {
      clearTimeout(killTimer);
      finish();
    });

    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      finish();
    }
  });

  return getSpecialistBotSnapshot(botKey);
}

async function restartSpecialistBot(botKey: SpecialistBotKey) {
  await stopSpecialistBot(botKey);
  return startSpecialistBot(botKey);
}

async function loadRuntimePreferences(): Promise<void> {
  try {
    const raw = await fs.readFile(RUNTIME_STATE_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as {
      desiredRunning?: unknown;
      antiSleepEnabled?: unknown;
      autoRestartEnabled?: unknown;
    };
    if (typeof parsed.desiredRunning === 'boolean') {
      botDesiredRunning = parsed.desiredRunning;
    }
    if (typeof parsed.antiSleepEnabled === 'boolean') {
      botAntiSleepEnabled = parsed.antiSleepEnabled;
    }
    if (typeof parsed.autoRestartEnabled === 'boolean') {
      botAutoRestartEnabled = parsed.autoRestartEnabled;
    }
  } catch {
    // Use defaults if state file does not exist yet
  }
}

async function saveRuntimePreferences(): Promise<void> {
  try {
    await fs.writeFile(
      RUNTIME_STATE_FILE_PATH,
      JSON.stringify(
        {
          desiredRunning: botDesiredRunning,
          antiSleepEnabled: botAntiSleepEnabled,
          autoRestartEnabled: botAutoRestartEnabled,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    // Non-fatal if filesystem is read-only
  }
}

interface GatewayUsageCall {
  id: number;
  timestamp: string;
  source: 'probe' | 'summary';
  action: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
}

const MAX_GATEWAY_RECENT_CALLS = 12;
const SUMMARY_CACHE_TTL_MS = 15_000;
let gatewayUsageSeq = 1;
let gatewayTotalCalls = 0;
let gatewaySuccessCalls = 0;
let gatewayErrorCalls = 0;
let gatewayTotalLatencyMs = 0;
let gatewayLastLatencyMs: number | null = null;
let gatewayLastCallAt: string | null = null;
const gatewayRecentCalls: GatewayUsageCall[] = [];

interface CachedSummaryGatewayData {
  expiresAt: number;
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
    cooldownHours: number | null;
  };
}

let cachedSummaryGatewayData: CachedSummaryGatewayData | null = null;

function recordGatewayUsage(entry: {
  source: 'probe' | 'summary';
  action: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
}): void {
  const safeLatency = Math.max(0, Math.round(entry.latencyMs));
  const nowIso = new Date().toISOString();

  gatewayTotalCalls += 1;
  if (entry.ok) {
    gatewaySuccessCalls += 1;
  } else {
    gatewayErrorCalls += 1;
  }
  gatewayTotalLatencyMs += safeLatency;
  gatewayLastLatencyMs = safeLatency;
  gatewayLastCallAt = nowIso;

  gatewayRecentCalls.unshift({
    id: gatewayUsageSeq++,
    timestamp: nowIso,
    source: entry.source,
    action: entry.action,
    ok: entry.ok,
    statusCode: entry.statusCode,
    latencyMs: safeLatency,
  });

  if (gatewayRecentCalls.length > MAX_GATEWAY_RECENT_CALLS) {
    gatewayRecentCalls.length = MAX_GATEWAY_RECENT_CALLS;
  }
}

function pickFirstNumber(...values: unknown[]): number | null {
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

function countObservedBotResets(): number {
  let count = 0;
  for (const log of botLogs) {
    if (/\/?(admin)?resethwid|reset_hwid|hwid\s+reset/i.test(log.text)) {
      count += 1;
    }
  }
  return count;
}

function buildApiUsageSnapshot() {
  const rateLimitPerMin = parseIntClamped(
    process.env.ZEROAUTH_RATE_LIMIT_PER_MIN,
    100,
    20,
    120,
  );
  const successRatePercent =
    gatewayTotalCalls > 0
      ? Math.round((gatewaySuccessCalls / gatewayTotalCalls) * 1000) / 10
      : null;
  const avgLatencyMs =
    gatewayTotalCalls > 0 ? Math.round(gatewayTotalLatencyMs / gatewayTotalCalls) : null;

  return {
    totalCalls: gatewayTotalCalls,
    successCalls: gatewaySuccessCalls,
    errorCalls: gatewayErrorCalls,
    successRatePercent,
    avgLatencyMs,
    lastLatencyMs: gatewayLastLatencyMs,
    lastCallAt: gatewayLastCallAt,
    rateLimitPerMin,
    recentCalls: [...gatewayRecentCalls],
  };
}

function clearPendingAutoRestart(): void {
  if (botAutoRestartTimer) {
    clearTimeout(botAutoRestartTimer);
    botAutoRestartTimer = null;
  }
  botNextRestartAt = null;
}

function clearHealthyTimer(): void {
  if (botHealthyTimer) {
    clearTimeout(botHealthyTimer);
    botHealthyTimer = null;
  }
}

function pushBotLog(stream: 'stdout' | 'stderr' | 'system', raw: string): void {
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    botLogs.push({
      id: botLogSeq++,
      timestamp: new Date().toISOString(),
      stream,
      text: redactSensitiveText(trimmed),
    });
    if (botLogs.length > MAX_BOT_LOGS) {
      botLogs.shift();
    }
  }
}

let lastBotCpuSample: { pid: number; cpuTicks: number; wallTimeMs: number } | null = null;

async function readLinuxProcessStats(
  pid: number,
): Promise<{ memoryMb: number; cpuPercent: number }> {
  let memoryMb = 0;
  let cpuPercent = 0;

  try {
    const statusText = await fs.readFile(`/proc/${pid}/status`, 'utf8');
    const rssMatch = statusText.match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (rssMatch) {
      memoryMb = Math.round((Number.parseInt(rssMatch[1], 10) / 1024) * 10) / 10;
    }
  } catch {
    // Process may have exited or /proc unavailable
  }

  try {
    const statText = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const rparen = statText.lastIndexOf(')');
    if (rparen !== -1) {
      const fields = statText.slice(rparen + 2).trim().split(/\s+/);
      // fields[0] = state (field 3), so utime (field 14) is index 11, stime (field 15) is index 12
      const utime = Number.parseInt(fields[11] || '0', 10);
      const stime = Number.parseInt(fields[12] || '0', 10);
      const totalTicks = (Number.isNaN(utime) ? 0 : utime) + (Number.isNaN(stime) ? 0 : stime);
      const nowMs = Date.now();

      if (lastBotCpuSample && lastBotCpuSample.pid === pid) {
        const deltaTicks = totalTicks - lastBotCpuSample.cpuTicks;
        const deltaSec = (nowMs - lastBotCpuSample.wallTimeMs) / 1000;
        if (deltaSec > 0.1 && deltaTicks >= 0) {
          // Linux USER_HZ is 100 ticks/sec
          const rawPct = (deltaTicks / 100 / deltaSec) * 100;
          cpuPercent = Math.min(100, Math.round(rawPct * 10) / 10);
        }
      }
      lastBotCpuSample = { pid, cpuTicks: totalTicks, wallTimeMs: nowMs };
    }
  } catch {
    // Ignore if process exited
  }

  return { memoryMb, cpuPercent };
}

async function collectBotSystemHealth(): Promise<BotSystemHealth> {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const systemMemoryTotalMb = Math.round(totalBytes / (1024 * 1024));
  const systemMemoryUsedMb = Math.round(usedBytes / (1024 * 1024));
  const systemMemoryUsedPercent =
    totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;

  const cpuCount = Math.max(1, os.cpus().length);
  const loadAvg1m = Math.round((os.loadavg()[0] || 0) * 100) / 100;
  const systemCpuLoadPercent = Math.min(
    100,
    Math.round((loadAvg1m / cpuCount) * 1000) / 10,
  );

  const pid = botProcess?.pid ?? null;
  const botActive = Boolean(
    pid && (botStatus === 'running' || botStatus === 'starting'),
  );

  let botMemoryMb = 0;
  let botCpuPercent = 0;
  let botUptimeSeconds = 0;

  if (botActive && pid) {
    const procStats = await readLinuxProcessStats(pid);
    botMemoryMb = procStats.memoryMb;
    botCpuPercent = procStats.cpuPercent;
    if (botStartedAt) {
      botUptimeSeconds = Math.max(
        0,
        Math.floor((Date.now() - Date.parse(botStartedAt)) / 1000),
      );
    }
  } else {
    lastBotCpuSample = null;
  }

  return {
    botActive,
    botMemoryMb,
    botCpuPercent,
    botUptimeSeconds,
    systemMemoryUsedMb,
    systemMemoryTotalMb,
    systemMemoryUsedPercent,
    systemCpuLoadPercent,
    systemLoadAvg1m: loadAvg1m,
    systemCpuCount: cpuCount,
    sampledAt: new Date().toISOString(),
  };
}

function getBotRuntimeSnapshot(): BotRuntimeSnapshot {
  return {
    status: botStatus,
    pid: botProcess?.pid ?? null,
    startedAt: botStartedAt,
    stoppedAt: botStoppedAt,
    exitCode: botExitCode,
    lastError: botLastError,
    autoRestartEnabled: botAutoRestartEnabled,
    antiSleepEnabled: botAntiSleepEnabled,
    antiSleepLastPingAt,
    antiSleepLastPingOk,
    desiredRunning: botDesiredRunning,
    restartCount: botConsecutiveCrashes,
    maxAutoRestarts: MAX_CONSECUTIVE_AUTO_RESTARTS,
    nextRestartAt: botNextRestartAt,
    logs: [...botLogs],
  };
}

function resolveAntiSleepTargetUrl(): string {
  const candidates = [
    process.env.PUBLIC_APP_URL?.trim(),
    process.env.SHARED_APP_URL?.trim(),
    process.env.APP_URL?.trim(),
    process.env.RENDER_EXTERNAL_URL?.trim(),
    process.env.RAILWAY_PUBLIC_DOMAIN?.trim()
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN.trim().replace(/^https?:\/\//i, '')}`
      : undefined,
    lastObservedPublicOrigin ?? undefined,
  ];

  for (const rawAppUrl of candidates) {
    if (!rawAppUrl) continue;
    try {
      const parsed = new URL(rawAppUrl);
      if (
        parsed.protocol === 'https:' &&
        !parsed.hostname.toLowerCase().startsWith('ais-dev-') &&
        !isBlockedPrivateOrMetadataHost(parsed.hostname)
      ) {
        return `${rawAppUrl.replace(/\/+$/, '')}/api/health`;
      }
    } catch {
      // Try next candidate
    }
  }
  return `http://127.0.0.1:${PORT}/api/health`;
}

function recoverBotsIfDesired(): void {
  if (!botDesiredRunning || !botAutoRestartEnabled) {
    return;
  }

  if (
    !botStoppingRequested &&
    botStatus !== 'running' &&
    botStatus !== 'starting' &&
    !botAutoRestartTimer &&
    hasRequiredBotSecrets().ok
  ) {
    botConsecutiveCrashes = 0;
    pushBotLog('system', 'Anti-sleep watchdog detected offline bot; restarting...');
    startManagedBot({ fromAutoStart: true });
  }

  for (const specKey of ['security', 'support', 'community', 'ai'] as SpecialistBotKey[]) {
    const spec = specialistBots[specKey];
    const hasToken = Boolean(process.env[spec.descriptor.tokenEnvKey]?.trim());
    if (
      hasToken &&
      !spec.stoppingRequested &&
      spec.status !== 'running' &&
      spec.status !== 'starting' &&
      !spec.restartTimer
    ) {
      spec.consecutiveCrashes = 0;
      pushSpecialistLog(spec, 'system', 'Anti-sleep watchdog detected offline worker; restarting...');
      startSpecialistBot(specKey, { fromAutoStart: true });
    }
  }
}

async function runAntiSleepTick(): Promise<void> {
  if (!botAntiSleepEnabled) {
    return;
  }

  const targetUrl = resolveAntiSleepTargetUrl();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);

  try {
    let response = await fetch(targetUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok && !targetUrl.startsWith('http://127.0.0.1')) {
      response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      });
    }
    antiSleepLastPingAt = new Date().toISOString();
    antiSleepLastPingOk = response.ok;
  } catch {
    try {
      const fallback = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        method: 'GET',
        redirect: 'error',
      });
      antiSleepLastPingAt = new Date().toISOString();
      antiSleepLastPingOk = fallback.ok;
    } catch {
      antiSleepLastPingAt = new Date().toISOString();
      antiSleepLastPingOk = false;
    }
  } finally {
    clearTimeout(timeout);
  }

  // Headless watchdog: recover main + specialist bots if any stalled without an active timer
  recoverBotsIfDesired();
}

function startAntiSleepLoop(): void {
  if (antiSleepTimer) {
    clearInterval(antiSleepTimer);
    antiSleepTimer = null;
  }
  if (!botAntiSleepEnabled) {
    return;
  }
  antiSleepTimer = setInterval(() => {
    void runAntiSleepTick();
  }, ANTI_SLEEP_INTERVAL_MS);
}

function hasRequiredBotSecrets(): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const discordToken =
    process.env.DISCORD_BOT_TOKEN?.trim() || process.env.DISCORD_TOKEN?.trim() || '';
  const zeroAuthKey =
    process.env.ZEROAUTH_API_KEY?.trim() ||
    process.env.ZEROAUTH_PROJECT_API_KEY?.trim() ||
    '';
  if (!discordToken) missing.push('DISCORD_BOT_TOKEN');
  if (!zeroAuthKey) missing.push('ZEROAUTH_API_KEY');
  return { ok: missing.length === 0, missing };
}

function scheduleAutoRestartOnCrash(): void {
  clearPendingAutoRestart();
  if (!botAutoRestartEnabled) {
    return;
  }

  const secretCheck = hasRequiredBotSecrets();
  if (!secretCheck.ok) {
    pushBotLog('system', 'Auto-restart skipped: required bot secrets are missing.');
    return;
  }

  botConsecutiveCrashes += 1;
  if (botConsecutiveCrashes > MAX_CONSECUTIVE_AUTO_RESTARTS) {
    pushBotLog(
      'system',
      `Auto-restart paused after ${MAX_CONSECUTIVE_AUTO_RESTARTS} consecutive crashes. Fix the error and restart manually.`,
    );
    return;
  }

  const delayMs = Math.min(
    30_000,
    3_000 * Math.pow(2, Math.max(0, botConsecutiveCrashes - 1)),
  );
  botNextRestartAt = new Date(Date.now() + delayMs).toISOString();
  pushBotLog(
    'system',
    `Crash detected. Auto-restarting in ${Math.round(delayMs / 1000)}s (attempt ${botConsecutiveCrashes}/${MAX_CONSECUTIVE_AUTO_RESTARTS})...`,
  );

  botAutoRestartTimer = setTimeout(() => {
    botAutoRestartTimer = null;
    botNextRestartAt = null;
    if (!botAutoRestartEnabled || botStoppingRequested) {
      return;
    }
    startManagedBot({ fromAutoRestart: true });
  }, delayMs);
}

function startManagedBot(options?: {
  fromAutoRestart?: boolean;
  fromAutoStart?: boolean;
}): {
  ok: boolean;
  error?: string;
  runtime: BotRuntimeSnapshot;
} {
  clearPendingAutoRestart();

  if (!options?.fromAutoRestart && !options?.fromAutoStart) {
    botDesiredRunning = true;
    void saveRuntimePreferences();
  }

  if (
    botProcess &&
    botProcess.exitCode === null &&
    !botProcess.killed &&
    (botStatus === 'running' || botStatus === 'starting')
  ) {
    return { ok: true, runtime: getBotRuntimeSnapshot() };
  }

  const secretCheck = hasRequiredBotSecrets();
  if (!secretCheck.ok) {
    const msg = `Missing required secret(s): ${secretCheck.missing.join(', ')}. Configure them in Settings -> Secrets first.`;
    botStatus = 'error';
    botLastError = msg;
    pushBotLog('system', msg);
    return { ok: false, error: msg, runtime: getBotRuntimeSnapshot() };
  }

  if (!options?.fromAutoRestart) {
    botConsecutiveCrashes = 0;
  }

  botStoppingRequested = false;
  botStatus = 'starting';
  botStartedAt = new Date().toISOString();
  botStoppedAt = null;
  botExitCode = null;
  botLastError = null;
  pushBotLog(
    'system',
    options?.fromAutoRestart
      ? 'Auto-restarting ZeroAuth Discord Bot runtime...'
      : 'Starting ZeroAuth Discord Bot runtime...',
  );

  const child = spawn(process.execPath, [TSX_CLI_PATH, BOT_ENTRY_PATH], {
    cwd: process.cwd(),
    shell: false,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  botProcess = child;

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    pushBotLog('stdout', text);
    if (text.includes('Logged in as') && botProcess === child && !botStoppingRequested) {
      botStatus = 'running';
      botLastError = null;
      clearHealthyTimer();
      botHealthyTimer = setTimeout(() => {
        if (botProcess === child && botStatus === 'running') {
          botConsecutiveCrashes = 0;
        }
      }, HEALTHY_UPTIME_RESET_MS);
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    pushBotLog('stderr', text);
    const cleaned = redactSensitiveText(text).trim();
    if (cleaned && botProcess === child && !botStoppingRequested) {
      const firstLine = cleaned
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      const isNonFatalWarning =
        firstLine &&
        (/\bwarning\b/i.test(firstLine) ||
          /Initial ZeroAuth status check failed/i.test(firstLine) ||
          /Detected existing process/i.test(firstLine) ||
          /Privileged intent rejected/i.test(firstLine));
      if (!isNonFatalWarning) {
        botLastError = firstLine || cleaned;
        console.error(`[ZeroAuth Web] Bot stderr: ${botLastError}`);
      }
    }
  });

  child.on('error', (err) => {
    if (botProcess !== child) return;
    clearHealthyTimer();
    const msg = redactSensitiveText(err.message || 'Failed to spawn bot process.');
    botProcess = null;
    botStatus = 'error';
    botStoppedAt = new Date().toISOString();
    botLastError = msg;
    console.error(`[ZeroAuth Web] Bot process error: ${msg}`);
    pushBotLog('system', `Runtime error: ${msg}`);
    if (!botStoppingRequested) {
      scheduleAutoRestartOnCrash();
    }
  });

  child.on('exit', (code) => {
    if (botProcess !== child) return;
    clearHealthyTimer();
    botProcess = null;
    botStoppedAt = new Date().toISOString();
    botExitCode = code;

    if (botStoppingRequested) {
      botStatus = 'stopped';
      botLastError = null;
      botConsecutiveCrashes = 0;
      pushBotLog('system', 'ZeroAuth Discord Bot stopped by operator.');
      botStoppingRequested = false;
      return;
    }

    if (code !== 0) {
      botStatus = 'error';
      if (!botLastError) {
        botLastError = `Bot process exited with code ${code ?? 'unknown'}.`;
      }
      console.error(`[ZeroAuth Web] Bot exited unexpectedly (code ${code ?? 'unknown'}): ${botLastError}`);
      pushBotLog('system', `Bot exited unexpectedly (code ${code ?? 'unknown'}).`);
      scheduleAutoRestartOnCrash();
    } else {
      botStatus = 'stopped';
      pushBotLog('system', 'ZeroAuth Discord Bot exited cleanly.');
    }
    botStoppingRequested = false;
  });

  return { ok: true, runtime: getBotRuntimeSnapshot() };
}

async function stopManagedBot(options?: { preserveDesiredRunning?: boolean }): Promise<BotRuntimeSnapshot> {
  clearPendingAutoRestart();
  clearHealthyTimer();

  if (!options?.preserveDesiredRunning) {
    botDesiredRunning = false;
    void saveRuntimePreferences();
  }

  const child = botProcess;
  if (!child) {
    botStatus = 'stopped';
    botConsecutiveCrashes = 0;
    return getBotRuntimeSnapshot();
  }

  botStoppingRequested = true;
  pushBotLog('system', 'Stopping ZeroAuth Discord Bot runtime...');

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited
      }
      finish();
    }, 3500);

    child.once('exit', () => {
      clearTimeout(killTimer);
      finish();
    });

    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      finish();
    }
  });

  return getBotRuntimeSnapshot();
}

async function restartManagedBot(): Promise<{
  ok: boolean;
  error?: string;
  runtime: BotRuntimeSnapshot;
}> {
  await stopManagedBot({ preserveDesiredRunning: true });
  botDesiredRunning = true;
  void saveRuntimePreferences();
  pushBotLog('system', 'Restarting ZeroAuth Discord Bot service...');
  return startManagedBot();
}

async function deploySlashCommandsOnce(): Promise<{
  ok: boolean;
  exitCode: number | null;
  output: string;
}> {
  const secretCheck = hasRequiredBotSecrets();
  if (!secretCheck.ok) {
    return {
      ok: false,
      exitCode: null,
      output: `Missing required secret(s): ${secretCheck.missing.join(', ')}.`,
    };
  }
  if (!process.env.DISCORD_CLIENT_ID?.trim()) {
    return {
      ok: false,
      exitCode: null,
      output: 'DISCORD_CLIENT_ID is required to deploy slash commands.',
    };
  }

  pushBotLog('system', 'Deploying Discord slash commands...');

  return new Promise((resolve) => {
    const chunks: string[] = [];
    const child = spawn(process.execPath, [TSX_CLI_PATH, BOT_DEPLOY_PATH], {
      cwd: process.cwd(),
      shell: false,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timeout = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      resolve({
        ok: false,
        exitCode: null,
        output: 'Slash command deployment timed out after 20 seconds.',
      });
    }, 20_000);

    child.stdout?.on('data', (d: Buffer) => {
      const txt = d.toString('utf8');
      chunks.push(txt);
      pushBotLog('stdout', txt);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const txt = d.toString('utf8');
      chunks.push(txt);
      pushBotLog('stderr', txt);
    });

    child.on('error', (err) => {
      clearTimeout(timeout);
      resolve({
        ok: false,
        exitCode: null,
        output: redactSensitiveText(err.message || 'Failed to launch command deployer.'),
      });
    });

    child.on('exit', (code) => {
      clearTimeout(timeout);
      const output = redactSensitiveText(chunks.join('')).trim();
      resolve({
        ok: code === 0,
        exitCode: code,
        output: output || (code === 0 ? 'Slash commands deployed.' : `Exited with code ${code}`),
      });
    });
  });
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
    lower.startsWith('192.168.') ||
    lower.startsWith('127.') ||
    lower === 'localhost'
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
    // Fall through to normal validation
  }
  return rawUrl;
}

function resolveZeroAuthGatewayUrl(): { url: string; valid: boolean; error?: string } {
  const rawUrl = process.env.ZEROAUTH_API_URL?.trim();
  const rawBase = process.env.ZEROAUTH_API_BASE?.trim();
  let candidate = 'https://api.zeroauth.dpdns.org/api/v1/bot';

  if (rawUrl) {
    candidate = migrateLegacyZeroAuthDomain(rawUrl.replace(/\/+$/, ''));
  } else if (rawBase) {
    const cleanBase = migrateLegacyZeroAuthDomain(rawBase.replace(/\/+$/, ''));
    candidate = cleanBase.endsWith('/api/v1/bot')
      ? cleanBase
      : `${cleanBase}/api/v1/bot`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') {
      return { url: candidate, valid: false, error: 'ZEROAUTH_API_URL must use https:' };
    }
    if (isBlockedPrivateOrMetadataHost(parsed.hostname)) {
      return {
        url: candidate,
        valid: false,
        error: 'ZEROAUTH_API_URL cannot target private or metadata hosts',
      };
    }
    const normalized = candidate.endsWith('/api/v1/bot')
      ? candidate
      : `${candidate}/api/v1/bot`;
    return { url: normalized, valid: true };
  } catch {
    return { url: candidate, valid: false, error: 'Invalid ZEROAUTH_API_URL format' };
  }
}

function getEnvPasscode(): string {
  return (
    process.env.ADMIN_ACCESS_PASSCODE?.trim() ||
    process.env.ADMIN_PASSCODE?.trim() ||
    process.env.CONSOLE_PASSCODE?.trim() ||
    process.env.PASSCODE?.trim() ||
    ''
  );
}

function getAuthState(): { configured: boolean; claimed: boolean; source: 'env' | 'claimed' | 'unclaimed' } {
  const envPasscode = getEnvPasscode();
  if (envPasscode.length > 0) {
    return { configured: true, claimed: true, source: 'env' };
  }
  if (claimedAdminCredential !== null) {
    return { configured: true, claimed: true, source: 'claimed' };
  }
  return { configured: false, claimed: false, source: 'unclaimed' };
}

function constantTimeCompareStrings(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function hashPasscodeWithSalt(passcode: string, salt: string): string {
  return crypto.scryptSync(passcode, salt, 64).toString('hex');
}

function verifyPasscode(passcode: string): boolean {
  const envPasscode = getEnvPasscode();
  if (envPasscode.length > 0) {
    return constantTimeCompareStrings(passcode, envPasscode);
  }
  if (!claimedAdminCredential) {
    return false;
  }
  const derivedHex = hashPasscodeWithSalt(passcode, claimedAdminCredential.salt);
  const a = Buffer.from(derivedHex, 'hex');
  const b = Buffer.from(claimedAdminCredential.hash, 'hex');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

interface SessionPayload {
  jti: string;
  iat: number;
  exp: number;
}

function signSessionToken(): { token: string; expiresAt: number } {
  const now = Date.now();
  const exp = now + SESSION_TTL_MS;
  const payload: SessionPayload = {
    jti: crypto.randomUUID(),
    iat: now,
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return { token: `${encoded}.${sig}`, expiresAt: exp };
}

function verifySessionToken(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) {
    return null;
  }
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');

  const bufA = Buffer.from(providedSig, 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as SessionPayload;
    if (
      !parsed ||
      typeof parsed.jti !== 'string' ||
      typeof parsed.exp !== 'number' ||
      Date.now() > parsed.exp ||
      revokedTokenIds.has(parsed.jti)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function checkAuthRateLimit(ip: string): boolean {
  const now = Date.now();
  const bucket = authRateLimitMap.get(ip);
  if (!bucket || now > bucket.resetAt) {
    authRateLimitMap.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
    return true;
  }
  if (bucket.count >= AUTH_MAX_ATTEMPTS) {
    return false;
  }
  bucket.count += 1;
  return true;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return null;
  }
  const token = header.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

interface AuthenticatedRequest extends Request {
  sessionPayload?: SessionPayload;
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const payload = verifySessionToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  req.sessionPayload = payload;
  next();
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

function encryptGuildProjectKey(rawKey: string): {
  encrypted: string;
  hint: string;
} {
  const trimmed = rawKey.trim();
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

function decryptGuildProjectKey(encryptedPayload: string | null | undefined): string | null {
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
        ? raw.buyerRoleId.trim()
        : null;
  const verifiedRoleId =
    raw?.verifiedRoleId === null
      ? null
      : isValidSnowflake(raw?.verifiedRoleId)
        ? raw.verifiedRoleId.trim()
        : null;
  const allowedKeyGenRoleIds = Array.isArray(raw?.allowedKeyGenRoleIds)
    ? Array.from(
        new Set(
          raw.allowedKeyGenRoleIds
            .filter((id): id is string => isValidSnowflake(id))
            .map((id) => id.trim()),
        ),
      ).slice(0, 25)
    : [];

  const projectApiKeyEncrypted =
    typeof raw?.projectApiKeyEncrypted === 'string' && raw.projectApiKeyEncrypted.startsWith('v1:')
      ? raw.projectApiKeyEncrypted
      : null;
  const projectApiKeyHint =
    projectApiKeyEncrypted && typeof raw?.projectApiKeyHint === 'string'
      ? raw.projectApiKeyHint
      : null;

  return {
    buyerRoleId,
    verifiedRoleId,
    allowedKeyGenRoleIds,
    ...(projectApiKeyEncrypted ? { projectApiKeyEncrypted } : {}),
    ...(projectApiKeyHint ? { projectApiKeyHint } : {}),
    ...(typeof raw?.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    ...(isValidSnowflake(raw?.updatedBy) ? { updatedBy: raw.updatedBy } : {}),
  };
}

function toPublicGuildSettingsMap(
  map: Record<string, GuildRoleSettings>,
): Record<
  string,
  {
    buyerRoleId: string | null;
    verifiedRoleId: string | null;
    allowedKeyGenRoleIds: string[];
    hasProjectApiKey: boolean;
    projectApiKeyHint: string | null;
    updatedAt?: string;
    updatedBy?: string;
  }
> {
  const result: Record<
    string,
    {
      buyerRoleId: string | null;
      verifiedRoleId: string | null;
      allowedKeyGenRoleIds: string[];
      hasProjectApiKey: boolean;
      projectApiKeyHint: string | null;
      updatedAt?: string;
      updatedBy?: string;
    }
  > = {};

  for (const [guildId, entry] of Object.entries(map)) {
    result[guildId] = {
      buyerRoleId: entry.buyerRoleId,
      verifiedRoleId: entry.verifiedRoleId,
      allowedKeyGenRoleIds: entry.allowedKeyGenRoleIds,
      hasProjectApiKey: Boolean(entry.projectApiKeyEncrypted),
      projectApiKeyHint: entry.projectApiKeyHint ?? null,
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      ...(entry.updatedBy ? { updatedBy: entry.updatedBy } : {}),
    };
  }
  return result;
}

async function resolveFirstGuildProjectKey(): Promise<string> {
  const map = await readGuildSettingsMap();
  const preferredId =
    process.env.MAIN_GUILD_ID?.trim() ||
    process.env.DISCORD_GUILD_ID?.trim() ||
    '1575830324523442208';
  if (preferredId && map[preferredId]?.projectApiKeyEncrypted) {
    const key = decryptGuildProjectKey(map[preferredId].projectApiKeyEncrypted);
    if (key) return key;
  }
  for (const entry of Object.values(map)) {
    if (entry.projectApiKeyEncrypted) {
      const key = decryptGuildProjectKey(entry.projectApiKeyEncrypted);
      if (key) return key;
    }
  }
  return '';
}

async function readGuildSettingsMap(): Promise<Record<string, GuildRoleSettings>> {
  try {
    const raw = await fs.readFile(SETTINGS_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, Partial<GuildRoleSettings>>;
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    const clean: Record<string, GuildRoleSettings> = {};
    for (const [guildId, entry] of Object.entries(parsed)) {
      if (isValidSnowflake(guildId) && entry && typeof entry === 'object') {
        clean[guildId] = sanitizeRoleSettings(entry);
      }
    }
    return clean;
  } catch {
    return {};
  }
}

async function writeGuildSettingsMap(map: Record<string, GuildRoleSettings>): Promise<void> {
  await fs.writeFile(SETTINGS_FILE_PATH, JSON.stringify(map, null, 2), 'utf8');
}

function parseIntClamped(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isNaN(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.use((req, res, next) => {
    const rawHost =
      (typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : undefined) || req.headers.host;
    if (rawHost) {
      const hostOnly = rawHost.split(':')[0].toLowerCase();
      if (
        hostOnly &&
        !hostOnly.startsWith('ais-dev-') &&
        !isBlockedPrivateOrMetadataHost(hostOnly) &&
        hostOnly !== 'localhost' &&
        hostOnly !== '127.0.0.1'
      ) {
        lastObservedPublicOrigin = `https://${rawHost}`;
      }
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // Public keep-alive / uptime health probes (for UptimeRobot / Cloud Run / Render / cron monitors)
  const handleHealthProbe = (_req: Request, res: Response) => {
    recoverBotsIfDesired();
    res.json({
      ok: true,
      status: 'alive',
      botStatus,
      ...(botLastError ? { botLastError } : {}),
      specialists: {
        security: specialistBots.security.status,
        support: specialistBots.support.status,
        community: specialistBots.community.status,
        ai: specialistBots.ai.status,
      },
      antiSleepEnabled: botAntiSleepEnabled,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  };
  app.get('/api/health', handleHealthProbe);
  app.get('/healthz', handleHealthProbe);
  app.get('/ping', handleHealthProbe);

  // Public auth status check (never exposes secrets or protected data)
  app.get('/api/auth/status', (_req, res) => {
    const state = getAuthState();
    res.json({
      configured: state.configured,
      claimed: state.claimed,
    });
  });

  // One-time bootstrap claim when ADMIN_ACCESS_PASSCODE env var is not yet set
  app.post('/api/auth/claim', (req, res) => {
    const ip = getClientIp(req);
    if (!checkAuthRateLimit(ip)) {
      res.status(429).json({ error: 'Too many authentication attempts. Try again later.' });
      return;
    }

    const state = getAuthState();
    if (state.configured) {
      res.status(409).json({ error: 'Access passcode is already configured.' });
      return;
    }

    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (passcode.length < 8 || passcode.length > 128) {
      res.status(400).json({ error: 'Passcode must be between 8 and 128 characters.' });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasscodeWithSalt(passcode, salt);
    claimedAdminCredential = {
      salt,
      hash,
      claimedAt: new Date().toISOString(),
    };

    const session = signSessionToken();
    res.status(201).json({
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // Standard passcode sign-in
  app.post('/api/auth/login', (req, res) => {
    const ip = getClientIp(req);
    if (!checkAuthRateLimit(ip)) {
      res.status(429).json({ error: 'Too many authentication attempts. Try again later.' });
      return;
    }

    const state = getAuthState();
    if (!state.configured) {
      res.status(409).json({ error: 'Passcode not configured yet. Claim access first.' });
      return;
    }

    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (!passcode || !verifyPasscode(passcode)) {
      res.status(401).json({ error: 'Invalid passcode.' });
      return;
    }

    const session = signSessionToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    if (token) {
      const payload = verifySessionToken(token);
      if (payload) {
        revokedTokenIds.add(payload.jti);
      }
    }
    res.json({ ok: true });
  });

  // Protected: Workspace overview, env readiness (booleans only), guild settings, commands
  app.get('/api/protected/overview', requireAuth, async (_req, res) => {
    const gateway = resolveZeroAuthGatewayUrl();
    const guildSettings = await readGuildSettingsMap();

    const mainGuildId =
      process.env.MAIN_GUILD_ID?.trim() ||
      process.env.DISCORD_GUILD_ID?.trim() ||
      '1575830324523442208';
    const backupGuildId = process.env.BACKUP_GUILD_ID?.trim() || '';

    const validClientId = isValidSnowflake(process.env.DISCORD_CLIENT_ID?.trim())
      ? process.env.DISCORD_CLIENT_ID!.trim()
      : null;

    res.json({
      authSource: getAuthState().source,
      environment: {
        discordBotTokenConfigured: Boolean(
          process.env.DISCORD_BOT_TOKEN?.trim() || process.env.DISCORD_TOKEN?.trim(),
        ),
        discordClientIdConfigured: Boolean(process.env.DISCORD_CLIENT_ID?.trim()),
        zeroAuthApiKeyConfigured: Boolean(process.env.ZEROAUTH_API_KEY?.trim()),
        zeroAuthProjectApiKeyConfigured: Boolean(
          process.env.ZEROAUTH_PROJECT_API_KEY?.trim(),
        ),
        discordBotApiSecretConfigured: Boolean(
          process.env.DISCORD_BOT_API_SECRET?.trim() ||
            process.env.ZEROAUTH_BOT_SECRET?.trim(),
        ),
        mainGuildConfigured: isValidSnowflake(mainGuildId),
        backupGuildConfigured: isValidSnowflake(backupGuildId),
        adminPasscodeEnvConfigured: Boolean(getEnvPasscode()),
        securityBotTokenConfigured: Boolean(process.env.SECURITY_BOT_TOKEN?.trim()),
        supportBotTokenConfigured: Boolean(process.env.SUPPORT_BOT_TOKEN?.trim()),
        communityBotTokenConfigured: Boolean(process.env.COMMUNITY_BOT_TOKEN?.trim()),
        aiBotTokenConfigured: Boolean(process.env.AI_BOT_TOKEN?.trim()),
      },
      gateway: {
        url: gateway.url,
        valid: gateway.valid,
        error: gateway.error ?? null,
        rateLimitPerMin: parseIntClamped(
          process.env.ZEROAUTH_RATE_LIMIT_PER_MIN,
          100,
          20,
          120,
        ),
      },
      workers: {
        onboardingPollIntervalMs: 5000,
        expiryWarningHours: parseIntClamped(process.env.EXPIRY_WARNING_HOURS, 48, 1, 720),
        expiryCheckIntervalMinutes: parseIntClamped(
          process.env.EXPIRY_CHECK_INTERVAL_MINUTES,
          15,
          1,
          1440,
        ),
        autoDeployCommands: process.env.AUTO_DEPLOY_COMMANDS !== 'false',
      },
      configuredGuildIds: {
        mainGuildId: isValidSnowflake(mainGuildId) ? mainGuildId : null,
        backupGuildId: isValidSnowflake(backupGuildId) ? backupGuildId : null,
      },
      botInstall: {
        discordClientId: validClientId,
        userInstallUrl: validClientId
          ? `https://discord.com/oauth2/authorize?client_id=${validClientId}`
          : null,
        guildInviteUrl: validClientId
          ? `https://discord.com/oauth2/authorize?client_id=${validClientId}&permissions=2415937536&scope=bot%20applications.commands`
          : null,
      },
      guildSettings: toPublicGuildSettingsMap(guildSettings),
      commands: COMMAND_CATALOG,
    });
  });

  // Protected: Update guild role settings in zeroauth-guild-settings.json
  app.put('/api/protected/guild-settings', requireAuth, async (req, res) => {
    const guildId = typeof req.body?.guildId === 'string' ? req.body.guildId.trim() : '';
    if (!isValidSnowflake(guildId)) {
      res.status(400).json({ error: 'Guild ID must be a valid 17-20 digit Discord snowflake.' });
      return;
    }

    const buyerRoleIdRaw = req.body?.buyerRoleId;
    const verifiedRoleIdRaw = req.body?.verifiedRoleId;
    const allowedRaw = req.body?.allowedKeyGenRoleIds;
    const projectApiKeyRaw =
      typeof req.body?.projectApiKey === 'string' ? req.body.projectApiKey.trim() : '';
    const clearProjectApiKey = req.body?.clearProjectApiKey === true;

    if (buyerRoleIdRaw !== null && buyerRoleIdRaw !== '' && !isValidSnowflake(buyerRoleIdRaw)) {
      res.status(400).json({ error: 'Script User Role ID must be empty or a valid Discord snowflake.' });
      return;
    }
    if (
      verifiedRoleIdRaw !== null &&
      verifiedRoleIdRaw !== '' &&
      !isValidSnowflake(verifiedRoleIdRaw)
    ) {
      res
        .status(400)
        .json({ error: 'Verified Role ID must be empty or a valid Discord snowflake.' });
      return;
    }
    if (allowedRaw !== undefined && !Array.isArray(allowedRaw)) {
      res.status(400).json({ error: 'allowedKeyGenRoleIds must be an array of role IDs.' });
      return;
    }
    if (Array.isArray(allowedRaw)) {
      for (const item of allowedRaw) {
        if (!isValidSnowflake(item)) {
          res.status(400).json({
            error: `Invalid Key-Gen Role ID "${String(item)}". Expected 17-20 digits.`,
          });
          return;
        }
      }
    }
    if (projectApiKeyRaw && (projectApiKeyRaw.length < 8 || projectApiKeyRaw.length > 256 || /[\r\n\s]/.test(projectApiKeyRaw))) {
      res.status(400).json({
        error: 'Project API Key must be 8-256 characters with no spaces.',
      });
      return;
    }

    const map = await readGuildSettingsMap();
    const existing = map[guildId];
    let projectApiKeyEncrypted = existing?.projectApiKeyEncrypted ?? null;
    let projectApiKeyHint = existing?.projectApiKeyHint ?? null;

    if (clearProjectApiKey) {
      projectApiKeyEncrypted = null;
      projectApiKeyHint = null;
    } else if (projectApiKeyRaw) {
      const encrypted = encryptGuildProjectKey(projectApiKeyRaw);
      projectApiKeyEncrypted = encrypted.encrypted;
      projectApiKeyHint = encrypted.hint;
    }

    map[guildId] = sanitizeRoleSettings({
      buyerRoleId: buyerRoleIdRaw ? String(buyerRoleIdRaw).trim() : null,
      verifiedRoleId: verifiedRoleIdRaw ? String(verifiedRoleIdRaw).trim() : null,
      allowedKeyGenRoleIds: Array.isArray(allowedRaw) ? allowedRaw : [],
      projectApiKeyEncrypted,
      projectApiKeyHint,
      updatedAt: new Date().toISOString(),
    });

    await writeGuildSettingsMap(map);
    res.json({ guildSettings: toPublicGuildSettingsMap(map) });
  });

  app.delete('/api/protected/guild-settings/:guildId', requireAuth, async (req, res) => {
    const guildId = String(req.params.guildId || '').trim();
    if (!isValidSnowflake(guildId)) {
      res.status(400).json({ error: 'Invalid Discord Guild ID.' });
      return;
    }

    const map = await readGuildSettingsMap();
    delete map[guildId];
    await writeGuildSettingsMap(map);
    res.json({ guildSettings: toPublicGuildSettingsMap(map) });
  });

  // Protected: Server-side probe to ZeroAuth Gateway API
  app.post('/api/protected/bot/test-gateway', requireAuth, async (_req, res) => {
    const apiKey = process.env.ZEROAUTH_API_KEY?.trim() || '';
    const projectKey =
      process.env.ZEROAUTH_PROJECT_API_KEY?.trim() || (await resolveFirstGuildProjectKey());
    const probeKey = apiKey || projectKey;

    if (!probeKey) {
      res.status(400).json({
        ok: false,
        error: 'ZEROAUTH_API_KEY is not configured in server secrets.',
      });
      return;
    }

    const gateway = resolveZeroAuthGatewayUrl();
    if (!gateway.valid) {
      res.status(400).json({
        ok: false,
        error: gateway.error || 'Invalid ZeroAuth Gateway URL.',
      });
      return;
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${probeKey}`,
      'X-ZeroAuth-Key': probeKey,
      'X-ZeroAuth-Api-Key': probeKey,
      'Content-Type': 'application/json',
    };
    const botSecret =
      process.env.DISCORD_BOT_API_SECRET?.trim() || process.env.ZEROAUTH_BOT_SECRET?.trim();
    if (botSecret) {
      headers['X-ZeroAuth-Bot-Secret'] = botSecret;
      headers['X-Discord-Bot-Secret'] = botSecret;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const startedAtMs = Date.now();
    const useGlobalPlatformProbe = Boolean(apiKey) || !probeKey.startsWith('za_live_');
    const probeAction = useGlobalPlatformProbe ? 'guild_failover_status' : 'panel_info';

    try {
      const probeBody = useGlobalPlatformProbe
        ? { action: 'guild_failover_status', forceProbe: false }
        : { action: 'panel_info' };

      let response = await fetch(gateway.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(probeBody),
        redirect: 'error',
        signal: controller.signal,
      });

      if (response.status === 405) {
        response = await fetch(gateway.url, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: controller.signal,
        });
      }

      const text = await response.text();
      let payload: Record<string, unknown> | null = null;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        payload = null;
      }

      const latencyMs = Date.now() - startedAtMs;

      if (!response.ok || (payload && payload.ok === false)) {
        recordGatewayUsage({
          source: 'probe',
          action: probeAction,
          ok: false,
          statusCode: response.status,
          latencyMs,
        });
        const message = redactSensitiveText(
          String(payload?.message || payload?.error || `Gateway returned HTTP ${response.status}`),
        );
        res.status(502).json({ ok: false, status: response.status, error: message });
        return;
      }

      recordGatewayUsage({
        source: 'probe',
        action: probeAction,
        ok: true,
        statusCode: response.status,
        latencyMs,
      });

      const project =
        payload && typeof payload.project === 'object' && payload.project !== null
          ? (payload.project as Record<string, unknown>)
          : null;
      const metricsSource =
        payload && typeof payload.metrics === 'object' && payload.metrics !== null
          ? (payload.metrics as Record<string, unknown>)
          : payload && typeof payload.stats === 'object' && payload.stats !== null
            ? (payload.stats as Record<string, unknown>)
            : null;
      const guildStatus =
        payload && typeof payload.guildStatus === 'object' && payload.guildStatus !== null
          ? (payload.guildStatus as Record<string, unknown>)
          : null;

      res.json({
        ok: true,
        status: response.status,
        projectName:
          typeof project?.name === 'string'
            ? project.name
            : projectKey
              ? 'ZeroAuth Project'
              : 'ZeroAuth Platform Gateway',
        projectSlug: typeof project?.slug === 'string' ? project.slug : null,
        totalKeys: typeof metricsSource?.totalKeys === 'number' ? metricsSource.totalKeys : null,
        activeKeys:
          typeof metricsSource?.activeKeys === 'number' ? metricsSource.activeKeys : null,
        activeGuildName:
          typeof guildStatus?.activeGuildName === 'string'
            ? guildStatus.activeGuildName
            : typeof payload?.activeGuildName === 'string'
              ? payload.activeGuildName
              : null,
        failoverSlot:
          typeof guildStatus?.activeSlot === 'string'
            ? guildStatus.activeSlot
            : typeof payload?.activeSlot === 'string'
              ? payload.activeSlot
              : null,
        checkedAt: new Date().toISOString(),
      });
    } catch (error) {
      recordGatewayUsage({
        source: 'probe',
        action: probeAction,
        ok: false,
        statusCode: null,
        latencyMs: Date.now() - startedAtMs,
      });
      const msg =
        error instanceof Error && error.name === 'AbortError'
          ? 'Gateway request timed out after 8 seconds.'
          : 'Unable to reach ZeroAuth Gateway API.';
      res.status(503).json({ ok: false, error: msg });
    } finally {
      clearTimeout(timeout);
    }
  });

  // Protected: Direct Bot Runtime CLI Control (Status / Start / Stop / Logs / Deploy Commands / Health)
  app.get('/api/protected/bot/runtime', requireAuth, async (_req, res) => {
    const snapshot = getBotRuntimeSnapshot();
    snapshot.health = await collectBotSystemHealth();
    res.json(snapshot);
  });

  app.get('/api/protected/bot/health', requireAuth, async (_req, res) => {
    res.json(await collectBotSystemHealth());
  });

  // Protected: Dashboard summary (active licenses, pending HWID resets, API usage telemetry)
  app.get('/api/protected/bot/summary', requireAuth, async (req, res) => {
    const forceRefresh = req.query.force === '1' || req.query.force === 'true';
    const apiKey = process.env.ZEROAUTH_API_KEY?.trim() || '';
    const projectKey =
      process.env.ZEROAUTH_PROJECT_API_KEY?.trim() || (await resolveFirstGuildProjectKey());
    const probeKey = apiKey || projectKey;
    const gateway = resolveZeroAuthGatewayUrl();

    if (!probeKey) {
      res.json({
        gatewayConfigured: false,
        gatewayConnected: false,
        gatewayError: null,
        projectName: null,
        projectSlug: null,
        licenses: {
          active: null,
          total: null,
          linked: null,
          boundDevices: null,
        },
        hwidResets: {
          pending: null,
          reportedByGateway: false,
          observedBotResets: countObservedBotResets(),
          cooldownHours: null,
        },
        apiUsage: buildApiUsageSnapshot(),
        sampledAt: new Date().toISOString(),
      });
      return;
    }

    if (!gateway.valid) {
      res.json({
        gatewayConfigured: true,
        gatewayConnected: false,
        gatewayError: gateway.error || 'Invalid ZeroAuth Gateway URL.',
        projectName: null,
        projectSlug: null,
        licenses: {
          active: null,
          total: null,
          linked: null,
          boundDevices: null,
        },
        hwidResets: {
          pending: null,
          reportedByGateway: false,
          observedBotResets: countObservedBotResets(),
          cooldownHours: null,
        },
        apiUsage: buildApiUsageSnapshot(),
        sampledAt: new Date().toISOString(),
      });
      return;
    }

    const now = Date.now();
    if (!forceRefresh && cachedSummaryGatewayData && cachedSummaryGatewayData.expiresAt > now) {
      res.json({
        gatewayConfigured: cachedSummaryGatewayData.gatewayConfigured,
        gatewayConnected: cachedSummaryGatewayData.gatewayConnected,
        gatewayError: cachedSummaryGatewayData.gatewayError,
        projectName: cachedSummaryGatewayData.projectName,
        projectSlug: cachedSummaryGatewayData.projectSlug,
        licenses: cachedSummaryGatewayData.licenses,
        hwidResets: {
          ...cachedSummaryGatewayData.hwidResets,
          observedBotResets: countObservedBotResets(),
        },
        apiUsage: buildApiUsageSnapshot(),
        sampledAt: new Date().toISOString(),
      });
      return;
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${probeKey}`,
      'X-ZeroAuth-Key': probeKey,
      'X-ZeroAuth-Api-Key': probeKey,
      'Content-Type': 'application/json',
    };
    const botSecret =
      process.env.DISCORD_BOT_API_SECRET?.trim() || process.env.ZEROAUTH_BOT_SECRET?.trim();
    if (botSecret) {
      headers['X-ZeroAuth-Bot-Secret'] = botSecret;
      headers['X-Discord-Bot-Secret'] = botSecret;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const startedAtMs = Date.now();
    const useGlobalPlatformProbe = Boolean(apiKey) || !probeKey.startsWith('za_live_');
    let executedAction = useGlobalPlatformProbe ? 'guild_failover_status' : 'panel_info';

    try {
      let response = await fetch(gateway.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(
          useGlobalPlatformProbe
            ? { action: 'guild_failover_status', forceProbe: false }
            : { action: 'panel_info' },
        ),
        redirect: 'error',
        signal: controller.signal,
      });

      if (!useGlobalPlatformProbe && (response.status === 400 || response.status === 404 || response.status === 405)) {
        executedAction = 'status';
        response = await fetch(gateway.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'status' }),
          redirect: 'error',
          signal: controller.signal,
        });
      }

      if (response.status === 405) {
        executedAction = 'status_get';
        response = await fetch(gateway.url, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: controller.signal,
        });
      }

      const rawText = await response.text();
      let payload: Record<string, unknown> | null = null;
      try {
        payload = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        payload = null;
      }

      const latencyMs = Date.now() - startedAtMs;

      if (!response.ok || (payload && payload.ok === false)) {
        recordGatewayUsage({
          source: 'summary',
          action: executedAction,
          ok: false,
          statusCode: response.status,
          latencyMs,
        });
        const errorMsg = redactSensitiveText(
          String(payload?.message || payload?.error || `Gateway returned HTTP ${response.status}`),
        );
        cachedSummaryGatewayData = {
          expiresAt: Date.now() + 5_000,
          gatewayConfigured: true,
          gatewayConnected: false,
          gatewayError: errorMsg,
          projectName: null,
          projectSlug: null,
          licenses: {
            active: null,
            total: null,
            linked: null,
            boundDevices: null,
          },
          hwidResets: {
            pending: null,
            reportedByGateway: false,
            cooldownHours: null,
          },
        };
      } else {
        recordGatewayUsage({
          source: 'summary',
          action: executedAction,
          ok: true,
          statusCode: response.status,
          latencyMs,
        });

        const project =
          payload && typeof payload.project === 'object' && payload.project !== null
            ? (payload.project as Record<string, unknown>)
            : null;
        const panel =
          payload && typeof payload.panel === 'object' && payload.panel !== null
            ? (payload.panel as Record<string, unknown>)
            : null;
        const metricsSource =
          payload && typeof payload.metrics === 'object' && payload.metrics !== null
            ? (payload.metrics as Record<string, unknown>)
            : payload && typeof payload.stats === 'object' && payload.stats !== null
              ? (payload.stats as Record<string, unknown>)
              : null;

        const pendingHwid = pickFirstNumber(
          metricsSource?.pendingHwidResets,
          metricsSource?.hwidResetsPending,
          metricsSource?.pendingResets,
          metricsSource?.hwidResetRequests,
          payload?.pendingHwidResets,
          payload?.hwidResetsPending,
          payload?.pendingResets,
        );

        cachedSummaryGatewayData = {
          expiresAt: Date.now() + SUMMARY_CACHE_TTL_MS,
          gatewayConfigured: true,
          gatewayConnected: true,
          gatewayError: null,
          projectName:
            typeof project?.name === 'string'
              ? project.name
              : projectKey
                ? 'ZeroAuth Project'
                : 'ZeroAuth Platform Gateway',
          projectSlug: typeof project?.slug === 'string' ? project.slug : null,
          licenses: {
            active: pickFirstNumber(
              metricsSource?.activeKeys,
              metricsSource?.activeLicenses,
              payload?.activeKeys,
            ),
            total: pickFirstNumber(
              metricsSource?.totalKeys,
              metricsSource?.totalLicenses,
              payload?.totalKeys,
            ),
            linked: pickFirstNumber(
              metricsSource?.linkedKeys,
              metricsSource?.linkedLicenses,
              payload?.linkedKeys,
            ),
            boundDevices: pickFirstNumber(
              metricsSource?.boundDevices,
              metricsSource?.totalDevices,
              payload?.boundDevices,
            ),
          },
          hwidResets: {
            pending: pendingHwid,
            reportedByGateway: pendingHwid !== null,
            cooldownHours: pickFirstNumber(
              project?.hwidResetCooldownHours,
              panel?.hwidResetCooldownHours,
              payload?.hwidResetCooldownHours,
            ),
          },
        };
      }
    } catch (error) {
      recordGatewayUsage({
        source: 'summary',
        action: executedAction,
        ok: false,
        statusCode: null,
        latencyMs: Date.now() - startedAtMs,
      });
      const errorMsg =
        error instanceof Error && error.name === 'AbortError'
          ? 'Gateway summary request timed out after 8 seconds.'
          : 'Unable to reach ZeroAuth Gateway API.';
      cachedSummaryGatewayData = {
        expiresAt: Date.now() + 5_000,
        gatewayConfigured: true,
        gatewayConnected: false,
        gatewayError: errorMsg,
        projectName: null,
        projectSlug: null,
        licenses: {
          active: null,
          total: null,
          linked: null,
          boundDevices: null,
        },
        hwidResets: {
          pending: null,
          reportedByGateway: false,
          cooldownHours: null,
        },
      };
    } finally {
      clearTimeout(timeout);
    }

    res.json({
      gatewayConfigured: cachedSummaryGatewayData.gatewayConfigured,
      gatewayConnected: cachedSummaryGatewayData.gatewayConnected,
      gatewayError: cachedSummaryGatewayData.gatewayError,
      projectName: cachedSummaryGatewayData.projectName,
      projectSlug: cachedSummaryGatewayData.projectSlug,
      licenses: cachedSummaryGatewayData.licenses,
      hwidResets: {
        ...cachedSummaryGatewayData.hwidResets,
        observedBotResets: countObservedBotResets(),
      },
      apiUsage: buildApiUsageSnapshot(),
      sampledAt: new Date().toISOString(),
    });
  });

  app.post('/api/protected/bot/start', requireAuth, (_req, res) => {
    const result = startManagedBot();
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  });

  app.post('/api/protected/bot/stop', requireAuth, async (_req, res) => {
    const runtime = await stopManagedBot();
    res.json({ ok: true, runtime });
  });

  app.post('/api/protected/bot/restart', requireAuth, async (_req, res) => {
    const result = await restartManagedBot();
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  });

  app.post('/api/protected/bot/auto-restart', requireAuth, (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be a boolean.' });
      return;
    }
    botAutoRestartEnabled = req.body.enabled;
    void saveRuntimePreferences();
    if (!botAutoRestartEnabled) {
      clearPendingAutoRestart();
      pushBotLog('system', 'Auto-restart on crash disabled by operator.');
    } else {
      botConsecutiveCrashes = 0;
      pushBotLog('system', 'Auto-restart on crash enabled by operator.');
    }
    res.json({ ok: true, runtime: getBotRuntimeSnapshot() });
  });

  app.post('/api/protected/bot/anti-sleep', requireAuth, (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be a boolean.' });
      return;
    }
    botAntiSleepEnabled = req.body.enabled;
    void saveRuntimePreferences();
    if (botAntiSleepEnabled) {
      startAntiSleepLoop();
      void runAntiSleepTick();
      pushBotLog('system', 'Anti-sleep keep-alive enabled (4-minute heartbeat + headless watchdog).');
    } else {
      if (antiSleepTimer) {
        clearInterval(antiSleepTimer);
        antiSleepTimer = null;
      }
      pushBotLog('system', 'Anti-sleep keep-alive paused by operator.');
    }
    res.json({ ok: true, runtime: getBotRuntimeSnapshot() });
  });

  app.post('/api/protected/cache/clear', requireAuth, (_req, res) => {
    const now = Date.now();
    for (const [ip, bucket] of authRateLimitMap.entries()) {
      if (now > bucket.resetAt) {
        authRateLimitMap.delete(ip);
      }
    }
    if (botStatus !== 'running' && botStatus !== 'starting') {
      botLastError = null;
    }
    cachedSummaryGatewayData = null;
    pushBotLog('system', 'Transient server caches cleared by operator.');
    res.json({
      ok: true,
      clearedAt: new Date().toISOString(),
      runtime: getBotRuntimeSnapshot(),
    });
  });

  app.post('/api/protected/bot/clear-logs', requireAuth, (_req, res) => {
    botLogs.length = 0;
    res.json({ ok: true, runtime: getBotRuntimeSnapshot() });
  });

  app.post('/api/protected/bot/deploy-commands', requireAuth, async (_req, res) => {
    const result = await deploySlashCommandsOnce();
    if (!result.ok) {
      res.status(400).json({ ...result, runtime: getBotRuntimeSnapshot() });
      return;
    }
    res.json({ ...result, runtime: getBotRuntimeSnapshot() });
  });

  // Protected: Main-Server-Only Specialist Bots control endpoints
  app.get('/api/protected/bots/specialists', requireAuth, (_req, res) => {
    res.json({ bots: getAllSpecialistSnapshots() });
  });

  app.post('/api/protected/bots/specialists/:botKey/start', requireAuth, (req, res) => {
    const botKey = String(req.params.botKey || '').trim().toLowerCase();
    if (!isSpecialistBotKey(botKey)) {
      res.status(404).json({ error: 'Unknown specialist bot key.' });
      return;
    }
    const result = startSpecialistBot(botKey);
    if (!result.ok) {
      res.status(400).json({ ...result, bots: getAllSpecialistSnapshots() });
      return;
    }
    res.json({ ...result, bots: getAllSpecialistSnapshots() });
  });

  app.post('/api/protected/bots/specialists/:botKey/stop', requireAuth, async (req, res) => {
    const botKey = String(req.params.botKey || '').trim().toLowerCase();
    if (!isSpecialistBotKey(botKey)) {
      res.status(404).json({ error: 'Unknown specialist bot key.' });
      return;
    }
    const bot = await stopSpecialistBot(botKey);
    res.json({ ok: true, bot, bots: getAllSpecialistSnapshots() });
  });

  app.post('/api/protected/bots/specialists/:botKey/restart', requireAuth, async (req, res) => {
    const botKey = String(req.params.botKey || '').trim().toLowerCase();
    if (!isSpecialistBotKey(botKey)) {
      res.status(404).json({ error: 'Unknown specialist bot key.' });
      return;
    }
    const result = await restartSpecialistBot(botKey);
    if (!result.ok) {
      res.status(400).json({ ...result, bots: getAllSpecialistSnapshots() });
      return;
    }
    res.json({ ...result, bots: getAllSpecialistSnapshots() });
  });

  app.post('/api/protected/bots/specialists/:botKey/clear-logs', requireAuth, (req, res) => {
    const botKey = String(req.params.botKey || '').trim().toLowerCase();
    if (!isSpecialistBotKey(botKey)) {
      res.status(404).json({ error: 'Unknown specialist bot key.' });
      return;
    }
    specialistBots[botKey].logs.length = 0;
    res.json({
      ok: true,
      bot: getSpecialistBotSnapshot(botKey),
      bots: getAllSpecialistSnapshots(),
    });
  });

  // Catch-all for unknown /api/* routes so they don't fall through to SPA HTML
  app.all('/api/{*splat}', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  await loadRuntimePreferences();

  const server = app.listen(PORT, HOST, () => {
    console.info(`[ZeroAuth Web] Listening on http://${HOST}:${PORT}`);
    startAntiSleepLoop();
    if (botAntiSleepEnabled) {
      setTimeout(() => {
        void runAntiSleepTick();
      }, 2500);
    }
    if (botDesiredRunning && hasRequiredBotSecrets().ok) {
      pushBotLog(
        'system',
        'Headless mode active: auto-starting Discord bot on server boot...',
      );
      startManagedBot({ fromAutoStart: true });
    }
    if (botDesiredRunning) {
      for (const specKey of ['security', 'support', 'community', 'ai'] as SpecialistBotKey[]) {
        const spec = specialistBots[specKey];
        if (process.env[spec.descriptor.tokenEnvKey]?.trim()) {
          startSpecialistBot(specKey, { fromAutoStart: true });
        }
      }
    }
  });

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearPendingAutoRestart();
    clearHealthyTimer();
    if (antiSleepTimer) {
      clearInterval(antiSleepTimer);
      antiSleepTimer = null;
    }

    const activeChildren: ChildProcess[] = [];
    if (botProcess && botProcess.exitCode === null) {
      botStoppingRequested = true;
      activeChildren.push(botProcess);
    }
    for (const specKey of ['security', 'support', 'community', 'ai'] as SpecialistBotKey[]) {
      const spec = specialistBots[specKey];
      if (spec.restartTimer) {
        clearTimeout(spec.restartTimer);
        spec.restartTimer = null;
      }
      if (spec.healthyTimer) {
        clearTimeout(spec.healthyTimer);
        spec.healthyTimer = null;
      }
      if (spec.process && spec.process.exitCode === null) {
        spec.stoppingRequested = true;
        activeChildren.push(spec.process);
      }
    }

    if (activeChildren.length > 0) {
      let finished = false;
      let remaining = activeChildren.length;
      const finalize = () => {
        if (finished) return;
        finished = true;
        server.close(() => process.exit(0));
      };
      const forceKillTimer = setTimeout(() => {
        for (const proc of activeChildren) {
          try {
            if (proc.exitCode === null) {
              proc.kill('SIGKILL');
            }
          } catch {
            // Ignore
          }
        }
        finalize();
      }, 1_500);
      for (const proc of activeChildren) {
        proc.once('exit', () => {
          remaining -= 1;
          if (remaining <= 0) {
            clearTimeout(forceKillTimer);
            finalize();
          }
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          remaining -= 1;
          if (remaining <= 0) {
            clearTimeout(forceKillTimer);
            finalize();
          }
        }
      }
      return;
    }
    server.close(() => process.exit(0));
  };

  process.on('exit', () => {
    if (botProcess && botProcess.exitCode === null) {
      try {
        botProcess.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
    for (const specKey of ['security', 'support', 'community', 'ai'] as SpecialistBotKey[]) {
      const proc = specialistBots[specKey].process;
      if (proc && proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
  });
  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);
}

startServer().catch((err) => {
  const msg = redactSensitiveText(err instanceof Error ? err.message : 'Server boot error');
  console.error(`[ZeroAuth Web] Failed to start: ${msg}`);
  process.exit(1);
});
