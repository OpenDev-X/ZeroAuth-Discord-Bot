import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { getPersonalServerGuildIds, redactSensitiveText } from './config';
import { isPersonalServerGuildId } from './permissions';

const claimedGatewayEvents = new Map<string, number>();

export function claimEventOnce(key: string, ttlMs: number): boolean {
  const now = Date.now();
  if (claimedGatewayEvents.size > 2000) {
    for (const [entryKey, expiresAt] of claimedGatewayEvents.entries()) {
      if (expiresAt <= now) {
        claimedGatewayEvents.delete(entryKey);
      }
    }
  }
  const existingExpiry = claimedGatewayEvents.get(key);
  if (existingExpiry && existingExpiry > now) {
    return false;
  }
  claimedGatewayEvents.set(key, now + ttlMs);
  return true;
}

function getLockFilePath(botKey: string): string {
  const filename =
    botKey === 'main' ? '.zeroauth-bot.pid' : `.zeroauth-${botKey}-bot.pid`;
  return path.resolve(process.cwd(), filename);
}

async function isBotProcessRunning(pid: number, entryMarker: string): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  try {
    const cmdline = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
    return cmdline.includes(entryMarker) || cmdline.includes(entryMarker.replace(/\//g, '\\'));
  } catch {
    return true;
  }
}

export async function acquireNamedBotLock(
  botKey: string,
  entryMarker: string,
  botLabel: string,
): Promise<void> {
  const pidFile = getLockFilePath(botKey);
  try {
    const raw = await fs.readFile(pidFile, 'utf8');
    const existingPid = Number.parseInt(raw.trim(), 10);
    if (await isBotProcessRunning(existingPid, entryMarker)) {
      console.warn(
        `[${botLabel}] Detected existing process (PID ${existingPid}); terminating stale instance before startup...`,
      );
      try {
        process.kill(existingPid, 'SIGTERM');
      } catch {
        // Ignore
      }

      const deadline = Date.now() + 1_200;
      while (Date.now() < deadline && (await isBotProcessRunning(existingPid, entryMarker))) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      if (await isBotProcessRunning(existingPid, entryMarker)) {
        try {
          process.kill(existingPid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
  } catch {
    // No existing PID file
  }

  await fs.writeFile(pidFile, `${process.pid}\n`, 'utf8');
}

export function releaseNamedBotLockSync(botKey: string): void {
  const pidFile = getLockFilePath(botKey);
  try {
    if (!fsSync.existsSync(pidFile)) {
      return;
    }
    const content = fsSync.readFileSync(pidFile, 'utf8').trim();
    if (content === String(process.pid)) {
      fsSync.unlinkSync(pidFile);
    }
  } catch {
    // Ignore cleanup errors
  }
}

export interface IntentProfile {
  guildMembers: boolean;
  messageContent: boolean;
  label: string;
}

export const FULL_INTENT_FALLBACK_ORDER: IntentProfile[] = [
  {
    guildMembers: true,
    messageContent: true,
    label: 'full intents (Server Members + Message Content)',
  },
  {
    guildMembers: true,
    messageContent: false,
    label: 'without Message Content Intent',
  },
  {
    guildMembers: false,
    messageContent: true,
    label: 'without Server Members Intent',
  },
  {
    guildMembers: false,
    messageContent: false,
    label: 'standard intents mode',
  },
];

export function isDisallowedIntentsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { message?: unknown; code?: unknown };
  const msg =
    typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  return candidate.code === 4014 || msg.includes('disallowed intents');
}

export function createDiscordClientForProfile(
  profile: IntentProfile,
  extraIntents: GatewayIntentBits[] = [],
): Client {
  const intents = new Set<GatewayIntentBits>([
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    ...extraIntents,
  ]);
  if (profile.guildMembers) {
    intents.add(GatewayIntentBits.GuildMembers);
  }
  if (profile.messageContent) {
    intents.add(GatewayIntentBits.MessageContent);
  }

  return new Client({
    intents: Array.from(intents),
    partials: [Partials.Channel, Partials.Message],
  });
}

export async function loginWithIntentFallback(params: {
  token: string;
  botLabel: string;
  profiles?: IntentProfile[];
  extraIntents?: GatewayIntentBits[];
  wireEvents: (client: Client, profile: IntentProfile) => void;
}): Promise<Client> {
  const profiles = params.profiles ?? FULL_INTENT_FALLBACK_ORDER;

  for (let i = 0; i < profiles.length; i++) {
    const profile = profiles[i];
    const client = createDiscordClientForProfile(profile, params.extraIntents);
    params.wireEvents(client, profile);

    try {
      await client.login(params.token);
      return client;
    } catch (error) {
      client.destroy();
      if (!isDisallowedIntentsError(error) || i === profiles.length - 1) {
        throw error;
      }
      const next = profiles[i + 1];
      console.warn(
        `[${params.botLabel}] Privileged intent rejected (4014 Disallowed Intents). Retrying ${next.label}. Enable Server Members & Message Content intents in Discord Developer Portal if needed.`,
      );
    }
  }

  throw new Error(`[${params.botLabel}] Unable to establish Discord gateway session.`);
}

export function attachGatewayWatchdog(params: {
  client: Client;
  botLabel: string;
  isCurrentClient: () => boolean;
}): () => void {
  let disconnectedSince: number | null = null;

  params.client.on(Events.Error, (err) => {
    console.error(
      `[${params.botLabel}] Discord client error: ${redactSensitiveText(err.message || 'Unknown client error')}`,
    );
  });

  params.client.on(Events.ShardError, (err, shardId) => {
    console.warn(
      `[${params.botLabel}] Shard ${shardId} error: ${redactSensitiveText(err.message || 'WebSocket error')}`,
    );
  });

  params.client.on(Events.ShardDisconnect, (closeEvent, shardId) => {
    if (disconnectedSince === null) {
      disconnectedSince = Date.now();
    }
    console.warn(
      `[${params.botLabel}] Shard ${shardId} disconnected (code ${closeEvent.code}). Waiting for automatic reconnect...`,
    );
  });

  params.client.on(Events.ShardReconnecting, (shardId) => {
    console.info(`[${params.botLabel}] Shard ${shardId} reconnecting to Discord gateway...`);
  });

  params.client.on(Events.ShardResume, (shardId) => {
    disconnectedSince = null;
    console.info(`[${params.botLabel}] Shard ${shardId} resumed Discord gateway session.`);
  });

  const timer = setInterval(() => {
    if (!params.isCurrentClient()) {
      return;
    }
    if (params.client.ws.status === 0) {
      disconnectedSince = null;
      return;
    }
    if (disconnectedSince === null) {
      disconnectedSince = Date.now();
      return;
    }
    if (Date.now() - disconnectedSince > 120_000) {
      console.error(
        `[${params.botLabel}] Gateway remained disconnected for over 120s; exiting for clean supervisor restart.`,
      );
      process.exit(1);
    }
  }, 30_000);

  return () => clearInterval(timer);
}

export async function deployGuildOnlySlashCommands(params: {
  token: string;
  clientId: string;
  commands: RESTPostAPIChatInputApplicationCommandsJSONBody[];
  botLabel: string;
}): Promise<{ guildIds: string[]; count: number }> {
  const { all: personalGuilds } = getPersonalServerGuildIds();

  const rest = new REST({ version: '10' }).setToken(params.token);

  // Never leak Main-Server-Only specialist commands globally
  await rest
    .put(Routes.applicationCommands(params.clientId), {
      body: [],
    })
    .catch(() => undefined);

  for (const guildId of personalGuilds) {
    await rest.put(Routes.applicationGuildCommands(params.clientId, guildId), {
      body: params.commands,
    });
  }

  return { guildIds: personalGuilds, count: params.commands.length };
}

export function hasExplicitHomeGuildConfig(): boolean {
  return getPersonalServerGuildIds().all.length > 0;
}

export async function enforceHomeGuildMembership(
  client: Client,
  botLabel: string,
  newlyJoinedGuild?: { id: string; name: string; leave: () => Promise<unknown> },
): Promise<void> {
  const allowedMainId = getPersonalServerGuildIds().mainGuildId;
  if (newlyJoinedGuild && !isPersonalServerGuildId(newlyJoinedGuild.id)) {
    console.warn(
      `[${botLabel}] Leaving unauthorized external guild "${newlyJoinedGuild.name}" (${newlyJoinedGuild.id}) — this personal server bot is locked exclusively to guild ${allowedMainId}.`,
    );
    await newlyJoinedGuild.leave().catch(() => undefined);
  }
  for (const guild of client.guilds.cache.values()) {
    if (!isPersonalServerGuildId(guild.id)) {
      console.warn(
        `[${botLabel}] Leaving unauthorized external guild "${guild.name}" (${guild.id}) — this personal server bot is locked exclusively to guild ${allowedMainId}.`,
      );
      await guild.leave().catch(() => undefined);
    }
  }
}
