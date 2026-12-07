import { REST, Routes } from 'discord.js';
import { pathToFileURL } from 'node:url';
import {
  aiBotSlashCommands,
  communityBotSlashCommands,
  securityBotSlashCommands,
  slashCommands,
  supportBotSlashCommands,
} from './commands';
import { getBotConfig, getHomeGuildIds } from './config';
import { deployGuildOnlySlashCommands } from './shared-runner';

export async function registerSlashCommands(clientIdOverride?: string): Promise<{
  scope: 'global';
  guildIds: string[];
  count: number;
}> {
  const { discordToken, discordClientId } = getBotConfig();
  const { all: homeGuilds } = getHomeGuildIds();
  const clientId = clientIdOverride || discordClientId;

  if (!clientId) {
    throw new Error(
      'DISCORD_CLIENT_ID is required when deploying commands outside an active client session.',
    );
  }

  const rest = new REST({ version: '10' }).setToken(discordToken);

  // Clear legacy guild-scoped duplicates if any exist, then deploy ONLY the 14 public Main Bot commands globally
  // so Server Owners can bind their Project API Key & roles via /setup without Main-Server-Only clutter.
  for (const guildId of homeGuilds) {
    await rest
      .put(Routes.applicationGuildCommands(clientId, guildId), {
        body: [],
      })
      .catch(() => undefined);
  }

  await rest.put(Routes.applicationCommands(clientId), {
    body: slashCommands,
  });
  return { scope: 'global', guildIds: [], count: slashCommands.length };
}

export async function registerSpecialistBotCommands(): Promise<
  Array<{
    bot: 'security' | 'support' | 'community' | 'ai';
    status: 'deployed' | 'skipped';
    count: number;
    guildIds: string[];
    reason?: string;
  }>
> {
  const specs = [
    {
      bot: 'security' as const,
      label: 'ZeroAuth Security Bot',
      token: process.env.SECURITY_BOT_TOKEN?.trim(),
      clientId: process.env.SECURITY_BOT_CLIENT_ID?.trim(),
      commands: securityBotSlashCommands,
    },
    {
      bot: 'support' as const,
      label: 'ZeroAuth Support Bot',
      token: process.env.SUPPORT_BOT_TOKEN?.trim(),
      clientId: process.env.SUPPORT_BOT_CLIENT_ID?.trim(),
      commands: supportBotSlashCommands,
    },
    {
      bot: 'community' as const,
      label: 'ZeroAuth Community Bot',
      token: process.env.COMMUNITY_BOT_TOKEN?.trim(),
      clientId: process.env.COMMUNITY_BOT_CLIENT_ID?.trim(),
      commands: communityBotSlashCommands,
    },
    {
      bot: 'ai' as const,
      label: 'ZeroAuth AI Assistant Bot',
      token: process.env.AI_BOT_TOKEN?.trim(),
      clientId: process.env.AI_BOT_CLIENT_ID?.trim(),
      commands: aiBotSlashCommands,
    },
  ];

  const results: Array<{
    bot: 'security' | 'support' | 'community' | 'ai';
    status: 'deployed' | 'skipped';
    count: number;
    guildIds: string[];
    reason?: string;
  }> = [];

  for (const spec of specs) {
    if (!spec.token) {
      results.push({
        bot: spec.bot,
        status: 'skipped',
        count: 0,
        guildIds: [],
        reason: 'token not configured',
      });
      continue;
    }
    if (!spec.clientId) {
      results.push({
        bot: spec.bot,
        status: 'skipped',
        count: 0,
        guildIds: [],
        reason: 'client ID not set (auto-deploys on specialist login)',
      });
      continue;
    }
    const res = await deployGuildOnlySlashCommands({
      token: spec.token,
      clientId: spec.clientId,
      commands: spec.commands,
      botLabel: spec.label,
    });
    results.push({
      bot: spec.bot,
      status: 'deployed',
      count: res.count,
      guildIds: res.guildIds,
    });
  }

  return results;
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  Promise.all([registerSlashCommands(), registerSpecialistBotCommands()])
    .then(([res, specialists]) => {
      console.info(
        `[ZeroAuth Bot] Registered ${res.count} Main Bot slash commands (${res.scope}).`,
      );
      for (const spec of specialists) {
        if (spec.status === 'deployed') {
          console.info(
            `[ZeroAuth ${spec.bot}] Registered ${spec.count} Main-Server-Only command(s) in ${spec.guildIds.length} guild(s).`,
          );
        }
      }
      process.exit(0);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : 'Unknown registration error';
      console.error(`[ZeroAuth Bot] Failed to register slash commands: ${msg}`);
      process.exit(1);
    });
}
