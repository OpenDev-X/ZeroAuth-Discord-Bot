import {
  ActivityType,
  Client,
  Events,
  MessageFlags,
} from 'discord.js';
import { communityBotSlashCommands } from '../commands';
import { redactSensitiveText } from '../config';
import { buildErrorEmbed } from '../embeds';
import {
  COMMUNITY_PREFIX_COMMANDS,
  executeGiveawaySlashCommand,
  executePublishSlashCommand,
  executeScriptsSlashCommand,
  executeSyncRolesSlashCommand,
  handleExtraButtonInteraction,
  handleExtraPrefixMessage,
  loadExtraFeatures,
  startCommunityFeaturesWorker,
  syncMemberZeroAuthRoles,
} from '../extra-features';
import {
  executeExecutorsSlashCommand,
  executeSearchScriptsSlashCommand,
} from '../executors-api';
import { loadGuildSettings } from '../guild-settings';
import {
  handleOfficialMemberJoin,
  loadOfficialSystems,
} from '../official-systems';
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

const BOT_KEY = 'community';
const BOT_LABEL = 'ZeroAuth Community Bot';
const ENTRY_MARKER = 'bot/bots/community-bot.ts';

async function bootstrap(): Promise<void> {
  const token = process.env.COMMUNITY_BOT_TOKEN?.trim() || '';
  if (!token) {
    throw new Error(
      'Missing COMMUNITY_BOT_TOKEN. Set your Community, Status & Events Discord bot token in environment secrets.',
    );
  }

  await acquireNamedBotLock(BOT_KEY, ENTRY_MARKER, BOT_LABEL);
  await Promise.all([loadGuildSettings(), loadOfficialSystems(), loadExtraFeatures()]);

  let activeClient: Client | null = null;
  let stopWatchdog: (() => void) | null = null;
  let stopCommunityWorker: (() => void) | null = null;

  const client = await loginWithIntentFallback({
    token,
    botLabel: BOT_LABEL,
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
              process.env.COMMUNITY_BOT_CLIENT_ID?.trim() || readyClient.user.id;
            const res = await deployGuildOnlySlashCommands({
              token,
              clientId,
              commands: communityBotSlashCommands,
              botLabel: BOT_LABEL,
            });
            console.info(
              `[${BOT_LABEL}] Deployed ${res.count} Main-Server-Only slash command(s) to ${res.guildIds.length} home guild(s).`,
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
              name: 'ZeroAuth Status & Events',
              type: ActivityType.Watching,
            },
          ],
        });

        stopCommunityWorker = startCommunityFeaturesWorker(readyClient);
        console.info(
          `[${BOT_LABEL}] Live status board & timed giveaway monitor started.`,
        );
      });

      instance.on(Events.GuildCreate, async (guild) => {
        if (!isPersonalServerGuildId(guild.id)) {
          await enforceHomeGuildMembership(instance, BOT_LABEL, guild);
        }
      });

      instance.on(Events.InteractionCreate, async (interaction) => {
        if (!claimEventOnce(`community:interaction:${interaction.id}`, 60_000)) {
          return;
        }

        try {
          globalRateLimiter.assertUserInteraction(interaction.user.id);

          if (!interaction.inGuild() || !isPersonalServerGuildId(interaction.guildId)) {
            if (interaction.isRepliable()) {
              await interaction.reply({
                content:
                  '🎉 Community, Status & Events Bot operates exclusively inside the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
            }
            return;
          }

          if (interaction.isButton()) {
            if (await handleExtraButtonInteraction(interaction, 'community')) {
              return;
            }
            await interaction.reply({
              content: 'This button belongs to another ZeroAuth bot.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          if (interaction.isChatInputCommand()) {
            switch (interaction.commandName) {
              case 'scripts':
                await executeScriptsSlashCommand(interaction);
                return;
              case 'executors':
                await executeExecutorsSlashCommand(interaction);
                return;
              case 'searchscripts':
                await executeSearchScriptsSlashCommand(interaction);
                return;
              case 'syncroles':
                await executeSyncRolesSlashCommand(interaction);
                return;
              case 'publish':
                await executePublishSlashCommand(interaction);
                return;
              case 'giveaway':
                await executeGiveawaySlashCommand(interaction);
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
        if (!claimEventOnce(`community:msgCreate:${message.id}`, 30_000)) {
          return;
        }
        if (!message.inGuild() || !isPersonalServerGuildId(message.guildId)) {
          return;
        }
        try {
          if (profile.messageContent) {
            await handleExtraPrefixMessage(message, COMMUNITY_PREFIX_COMMANDS);
          }
        } catch (error) {
          const msg = redactSensitiveText(
            error instanceof Error ? error.message : 'Community message handler error',
          );
          console.warn(`[${BOT_LABEL}] MessageCreate warning: ${msg}`);
        }
      });

      if (profile.guildMembers) {
        instance.on(Events.GuildMemberAdd, async (member) => {
          if (!claimEventOnce(`community:memberJoin:${member.guild.id}:${member.id}`, 15_000)) {
            return;
          }
          if (!isPersonalServerGuildId(member.guild.id)) {
            return;
          }
          await handleOfficialMemberJoin(member).catch(() => undefined);
          await syncMemberZeroAuthRoles({
            client: instance,
            guildId: member.guild.id,
            userId: member.id,
          }).catch(() => undefined);
        });
      }
    },
  });

  activeClient = client;

  const shutdown = (signal: string) => {
    console.info(`[${BOT_LABEL}] Received ${signal}. Shutting down cleanly...`);
    if (stopWatchdog) {
      stopWatchdog();
      stopWatchdog = null;
    }
    if (stopCommunityWorker) {
      stopCommunityWorker();
      stopCommunityWorker = null;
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
