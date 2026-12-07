import {
  ActivityType,
  Client,
  Events,
  MessageFlags,
} from 'discord.js';
import { getBotConfig, redactSensitiveText } from './config';
import { registerSlashCommands } from './deploy-commands';
import { buildErrorEmbed } from './embeds';
import { startLicenseExpiryWorker } from './expiry-worker';
import { loadGuildSettings } from './guild-settings';
import {
  handleButtonInteraction,
  handleChatInputCommand,
  handleModalSubmit,
  handleRoleSelectMenu,
} from './handlers';
import { startOnboardingWorker } from './onboarding-worker';
import { loadPairedAccounts } from './paired-accounts';
import {
  acquireNamedBotLock,
  attachGatewayWatchdog,
  claimEventOnce,
  loginWithIntentFallback,
  releaseNamedBotLockSync,
  type IntentProfile,
} from './shared-runner';
import { zeroAuthClient } from './zeroauth-client';

const MAIN_INTENT_PROFILES: IntentProfile[] = [
  {
    guildMembers: true,
    messageContent: false,
    label: 'Server Members Intent active (licensing & expiry monitor)',
  },
  {
    guildMembers: false,
    messageContent: false,
    label: 'standard intents mode (slash commands & onboarding worker)',
  },
];

async function bootstrap(): Promise<void> {
  await acquireNamedBotLock('main', 'bot/index.ts', 'ZeroAuth Bot');
  const config = getBotConfig();
  await Promise.all([loadGuildSettings(), loadPairedAccounts()]);

  let stopWorker: (() => void) | null = null;
  let stopExpiryWorker: (() => void) | null = null;
  let stopWatchdog: (() => void) | null = null;
  let activeClient: Client | null = null;

  const client = await loginWithIntentFallback({
    token: config.discordToken,
    botLabel: 'ZeroAuth Bot',
    profiles: MAIN_INTENT_PROFILES,
    wireEvents: (instance, profile) => {
      stopWatchdog = attachGatewayWatchdog({
        client: instance,
        botLabel: 'ZeroAuth Bot',
        isCurrentClient: () => activeClient === instance,
      });

      instance.once(Events.ClientReady, async (readyClient) => {
        console.info(
          `[ZeroAuth Bot] Logged in as ${readyClient.user.tag} (${profile.label})`,
        );

        if (config.autoDeployCommands) {
          try {
            const res = await registerSlashCommands(readyClient.user.id);
            console.info(
              `[ZeroAuth Bot] Synced ${res.count} public slash commands (${res.scope} scope).`,
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Command sync failed';
            console.error(`[ZeroAuth Bot] Slash command sync warning: ${msg}`);
          }
        }

        try {
          const status = await zeroAuthClient.getStatus(true);
          const hubName = status.project?.name?.trim() || 'ZeroAuth Hub';
          readyClient.user.setPresence({
            status: 'online',
            activities: [
              {
                name: `${hubName} • ZeroAuth`,
                type: ActivityType.Watching,
              },
            ],
          });
          console.info(
            `[ZeroAuth Bot] Connected to ZeroAuth project "${hubName}" (${status.project?.slug || 'global'}).`,
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Project hydration warning';
          console.warn(`[ZeroAuth Bot] Initial ZeroAuth status check failed: ${msg}`);
        }

        for (const guild of readyClient.guilds.cache.values()) {
          void zeroAuthClient.syncGuild(guild).catch((err) => {
            const msg = err instanceof Error ? err.message : 'sync_guild failed';
            console.warn(`[ZeroAuth Bot] Startup sync_guild warning (${guild.id}): ${msg}`);
          });
        }

        stopWorker = startOnboardingWorker(readyClient);
        console.info(
          `[ZeroAuth Onboarding] ${Math.round(config.otpPollIntervalMs / 1000)}-second OTP & failover worker started.`,
        );

        stopExpiryWorker = startLicenseExpiryWorker(readyClient);
        console.info(
          `[ZeroAuth Expiry] License expiration monitor started (warning window: ${config.expiryWarningHours}h).`,
        );
      });

      instance.on(Events.GuildCreate, (guild) => {
        void zeroAuthClient.syncGuild(guild).catch((err) => {
          const msg = err instanceof Error ? err.message : 'sync_guild failed';
          console.warn(`[ZeroAuth Bot] guildCreate sync warning (${guild.id}): ${msg}`);
        });
      });

      instance.on(Events.GuildUpdate, (oldGuild, newGuild) => {
        if (
          oldGuild.name !== newGuild.name ||
          oldGuild.icon !== newGuild.icon ||
          oldGuild.ownerId !== newGuild.ownerId
        ) {
          void zeroAuthClient.syncGuild(newGuild).catch((err) => {
            const msg = err instanceof Error ? err.message : 'sync_guild failed';
            console.warn(`[ZeroAuth Bot] guildUpdate sync warning (${newGuild.id}): ${msg}`);
          });
        }
      });

      instance.on(Events.GuildDelete, (guild) => {
        if (guild.available !== false) {
          void zeroAuthClient.unlinkGuild(guild.id).catch((err) => {
            const msg = err instanceof Error ? err.message : 'unlink_guild failed';
            console.warn(`[ZeroAuth Bot] guildDelete unlink warning (${guild.id}): ${msg}`);
          });
        }
      });

      instance.on(Events.InteractionCreate, async (interaction) => {
        if (!claimEventOnce(`interaction:${interaction.id}`, 60_000)) {
          return;
        }
        try {
          if (interaction.isChatInputCommand()) {
            await handleChatInputCommand(interaction);
          } else if (interaction.isButton()) {
            await handleButtonInteraction(interaction);
          } else if (interaction.isRoleSelectMenu()) {
            await handleRoleSelectMenu(interaction);
          } else if (interaction.isModalSubmit()) {
            await handleModalSubmit(interaction);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unhandled interaction error';
          console.error(`[ZeroAuth Bot] Interaction error: ${msg}`);

          if (interaction.isRepliable()) {
            const embed = buildErrorEmbed(error);
            try {
              if (interaction.deferred || interaction.replied) {
                await interaction.editReply({ embeds: [embed], components: [] });
              } else {
                await interaction.reply({
                  embeds: [embed],
                  flags: MessageFlags.Ephemeral,
                });
              }
            } catch {
              // Ignore secondary Discord reply failure on expired interactions
            }
          }
        }
      });
    },
  });

  activeClient = client;

  const shutdown = (signal: string) => {
    console.info(`[ZeroAuth Bot] Received ${signal}. Shutting down cleanly...`);
    if (stopWatchdog) {
      stopWatchdog();
      stopWatchdog = null;
    }
    if (stopWorker) {
      stopWorker();
      stopWorker = null;
    }
    if (stopExpiryWorker) {
      stopExpiryWorker();
      stopExpiryWorker = null;
    }
    if (activeClient) {
      activeClient.destroy();
      activeClient = null;
    }
    releaseNamedBotLockSync('main');
    process.exit(0);
  };

  process.on('exit', () => releaseNamedBotLockSync('main'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

process.on('unhandledRejection', (reason) => {
  const raw = reason instanceof Error ? reason.stack || reason.message : String(reason);
  console.error(`[ZeroAuth Bot] Unhandled rejection: ${redactSensitiveText(raw)}`);
});

process.on('uncaughtException', (error) => {
  const raw = error instanceof Error ? error.stack || error.message : String(error);
  console.error(`[ZeroAuth Bot] Uncaught exception: ${redactSensitiveText(raw)}`);
  releaseNamedBotLockSync('main');
  process.exit(1);
});

bootstrap().catch((error) => {
  const msg = redactSensitiveText(
    error instanceof Error ? error.stack || error.message : 'Fatal startup failure',
  );
  console.error(`[ZeroAuth Bot] Startup aborted: ${msg}`);
  process.exit(1);
});
