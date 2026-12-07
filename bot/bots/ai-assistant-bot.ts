import {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
} from 'discord.js';
import { aiBotSlashCommands } from '../commands';
import { redactSensitiveText } from '../config';
import { buildErrorEmbed } from '../embeds';
import {
  executeAiChannelSlashCommand,
  handleAiAssistantMessage,
} from '../ai-assistant-handler';
import { isPersonalServerGuildId } from '../permissions';
import { globalRateLimiter } from '../rate-limiter';
import {
  acquireNamedBotLock,
  attachGatewayWatchdog,
  claimEventOnce,
  deployGuildOnlySlashCommands,
  enforceHomeGuildMembership,
  loginWithIntentFallback,
  releaseNamedBotLockSync,
} from '../shared-runner';

const BOT_KEY = 'ai';
const BOT_LABEL = 'ZeroAuth AI Assistant Bot';
const ENTRY_MARKER = 'bot/bots/ai-assistant-bot.ts';

async function bootstrap(): Promise<void> {
  const token = process.env.AI_BOT_TOKEN?.trim() || '';
  if (!token) {
    throw new Error(
      'Missing AI_BOT_TOKEN. Set your AI Assistant Discord bot token in environment secrets.',
    );
  }

  await acquireNamedBotLock(BOT_KEY, ENTRY_MARKER, BOT_LABEL);

  let activeClient: Client | null = null;
  let stopWatchdog: (() => void) | null = null;

  const client = await loginWithIntentFallback({
    token,
    botLabel: BOT_LABEL,
    extraIntents: [GatewayIntentBits.MessageContent],
    wireEvents: (instance, profile) => {
      stopWatchdog = attachGatewayWatchdog({
        client: instance,
        botLabel: BOT_LABEL,
        isCurrentClient: () => activeClient === instance,
      });

      instance.once(Events.ClientReady, async (readyClient) => {
        console.info(
          `[${BOT_LABEL}] Logged in as ${readyClient.user.tag} (${profile.label})`,
        );

        await enforceHomeGuildMembership(readyClient, BOT_LABEL);

        if (process.env.AUTO_DEPLOY_COMMANDS !== 'false') {
          try {
            const clientId =
              process.env.AI_BOT_CLIENT_ID?.trim() || readyClient.user.id;
            const res = await deployGuildOnlySlashCommands({
              token,
              clientId,
              commands: aiBotSlashCommands,
              botLabel: BOT_LABEL,
            });
            console.info(
              `[${BOT_LABEL}] Deployed ${res.count} AI slash command(s) to ${res.guildIds.length} home guild(s).`,
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Command deploy failed';
            console.warn(`[${BOT_LABEL}] Guild slash command sync warning: ${msg}`);
          }
        }

        readyClient.user.setPresence({
          status: 'online',
          activities: [
            {
              name: 'ZeroAuth X ModelDock • /ai',
              type: ActivityType.Watching,
            },
          ],
        });
      });

      instance.on(Events.GuildCreate, async (guild) => {
        if (!isPersonalServerGuildId(guild.id)) {
          await enforceHomeGuildMembership(instance, BOT_LABEL, guild);
        }
      });

      instance.on(Events.InteractionCreate, async (interaction) => {
        if (!claimEventOnce(`ai:interaction:${interaction.id}`, 60_000)) {
          return;
        }

        try {
          globalRateLimiter.assertUserInteraction(interaction.user.id);

          if (!interaction.inGuild() || !isPersonalServerGuildId(interaction.guildId)) {
            if (interaction.isRepliable()) {
              await interaction.reply({
                content:
                  '🧠 ZeroAuth AI Assistant operates exclusively inside the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
            }
            return;
          }

          if (interaction.isChatInputCommand()) {
            if (interaction.commandName === 'aichannel') {
              await executeAiChannelSlashCommand(interaction);
              return;
            }
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unhandled interaction error';
          console.error(`[${BOT_LABEL}] Interaction error: ${redactSensitiveText(msg)}`);
          if (interaction.isRepliable()) {
            const embed = buildErrorEmbed(error);
            if (interaction.deferred || interaction.replied) {
              await interaction
                .editReply({ embeds: [embed], components: [] })
                .catch(() => undefined);
            } else {
              await interaction
                .reply({ embeds: [embed], flags: MessageFlags.Ephemeral })
                .catch(() => undefined);
            }
          }
        }
      });

      instance.on(Events.MessageCreate, async (message) => {
        if (!claimEventOnce(`ai:msgCreate:${message.id}`, 30_000)) {
          return;
        }
        if (!message.inGuild() || !isPersonalServerGuildId(message.guildId)) {
          return;
        }
        try {
          if (profile.messageContent) {
            await handleAiAssistantMessage(message);
          }
        } catch (error) {
          const msg = redactSensitiveText(
            error instanceof Error ? error.message : 'AI message handler error',
          );
          console.warn(`[${BOT_LABEL}] MessageCreate warning: ${msg}`);
        }
      });
    },
  });

  activeClient = client;

  const shutdown = (signal: string) => {
    console.info(`[${BOT_LABEL}] Received ${signal}. Shutting down cleanly...`);
    if (stopWatchdog) {
      stopWatchdog();
      stopWatchdog = null;
    }
    if (activeClient) {
      activeClient.destroy();
      activeClient = null;
    }
    releaseNamedBotLockSync(BOT_KEY);
    process.exit(0);
  };

  process.on('exit', () => releaseNamedBotLockSync(BOT_KEY));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((error) => {
  const msg = redactSensitiveText(
    error instanceof Error ? error.message : 'Fatal startup failure',
  );
  console.error(`[${BOT_LABEL}] Startup aborted: ${msg}`);
  process.exit(1);
});
