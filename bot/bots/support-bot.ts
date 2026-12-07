import {
  ActivityType,
  Client,
  Events,
  MessageFlags,
} from 'discord.js';
import { supportBotSlashCommands } from '../commands';
import { redactSensitiveText } from '../config';
import {
  BUTTON_IDS,
  MODAL_IDS,
  buildErrorEmbed,
} from '../embeds';
import {
  SUPPORT_EXTRA_PREFIX_COMMANDS,
  handleExtraButtonInteraction,
  handleExtraPrefixMessage,
  loadExtraFeatures,
  startSupportTicketsWorker,
  syncMemberZeroAuthRoles,
} from '../extra-features';
import { loadGuildSettings } from '../guild-settings';
import {
  buildRedeemModal,
  executeRedeem,
  replyEphemeralError,
} from '../handlers';
import {
  OFFICIAL_IDS,
  executeBuildServerSlashCommand,
  executeOfficialAuditSlashCommand,
  executeOfficialBotStatusSlashCommand,
  executeOfficialSetupSlashCommand,
  executeOfficialTicketSlashCommand,
  executeOfficialWelcomePanelSlashCommand,
  grantOfficialVerifiedRoleAndAudit,
  handleOfficialButton,
  handleOfficialModalSubmit,
  handleOfficialPrefixMessage,
  handleOfficialSelectMenu,
  handleVerifyChannelMessageAutoPurge,
  isVerifyChannel,
  loadOfficialSystems,
  syncVerifyChannelsOnStartup,
  touchTicketActivity,
} from '../official-systems';
import {
  isDiscordAccountAlreadyRegistered,
  loadPairedAccounts,
  markDiscordAccountConnected,
} from '../paired-accounts';
import { isPersonalServerGuildId, maskLicenseKey } from '../permissions';
import { globalRateLimiter } from '../rate-limiter';
import { zeroAuthClient } from '../zeroauth-client';
import {
  acquireNamedBotLock,
  attachGatewayWatchdog,
  claimEventOnce,
  deployGuildOnlySlashCommands,
  enforceHomeGuildMembership,
  loginWithIntentFallback,
  releaseNamedBotLockSync,
} from '../shared-runner';

const BOT_KEY = 'support';
const BOT_LABEL = 'ZeroAuth Support Bot';
const ENTRY_MARKER = 'bot/bots/support-bot.ts';

async function bootstrap(): Promise<void> {
  const token = process.env.SUPPORT_BOT_TOKEN?.trim() || '';
  if (!token) {
    throw new Error(
      'Missing SUPPORT_BOT_TOKEN. Set your Support, Tickets & Setup Discord bot token in environment secrets.',
    );
  }

  await acquireNamedBotLock(BOT_KEY, ENTRY_MARKER, BOT_LABEL);
  await Promise.all([loadGuildSettings(), loadOfficialSystems(), loadExtraFeatures()]);

  let activeClient: Client | null = null;
  let stopWatchdog: (() => void) | null = null;
  let stopTicketsWorker: (() => void) | null = null;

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
              process.env.SUPPORT_BOT_CLIENT_ID?.trim() || readyClient.user.id;
            const res = await deployGuildOnlySlashCommands({
              token,
              clientId,
              commands: supportBotSlashCommands,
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
              name: 'ZeroAuth Support • .setup',
              type: ActivityType.Watching,
            },
          ],
        });

        await syncVerifyChannelsOnStartup(readyClient).catch(() => undefined);
        stopTicketsWorker = startSupportTicketsWorker(readyClient);
        console.info(
          `[${BOT_LABEL}] Ticket inactivity & #verify channel guard worker started.`,
        );
      });

      instance.on(Events.GuildCreate, async (guild) => {
        if (!isPersonalServerGuildId(guild.id)) {
          await enforceHomeGuildMembership(instance, BOT_LABEL, guild);
          return;
        }
        if (instance.isReady()) {
          await syncVerifyChannelsOnStartup(instance).catch(() => undefined);
        }
      });

      instance.on(Events.InteractionCreate, async (interaction) => {
        if (!claimEventOnce(`support:interaction:${interaction.id}`, 60_000)) {
          return;
        }

        try {
          globalRateLimiter.assertUserInteraction(interaction.user.id);

          if (interaction.isButton()) {
            // Supports DM & guild 1-5 star ticket rating buttons
            if (await handleExtraButtonInteraction(interaction, 'support')) {
              return;
            }
            if (!interaction.inGuild() || !isPersonalServerGuildId(interaction.guildId)) {
              await interaction.reply({
                content:
                  '🎫 Support & Tickets Bot only operates inside the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            if (interaction.customId === OFFICIAL_IDS.VERIFY_SYNC) {
              await interaction.deferReply({ flags: MessageFlags.Ephemeral });
              await loadPairedAccounts();
              let isVerified = isDiscordAccountAlreadyRegistered(interaction.user.id);
              const lookup = await zeroAuthClient
                .lookupKey({ discordUserId: interaction.user.id }, 'worker')
                .catch(() => null);
              const hasGatewayMatch = Boolean(
                lookup?.discordLink?.discordUserId === interaction.user.id ||
                  lookup?.key ||
                  lookup?.linkedKey,
              );
              if (hasGatewayMatch) {
                isVerified = true;
                await markDiscordAccountConnected({
                  discordUserId: interaction.user.id,
                  source: 'support_verify_sync',
                }).catch(() => undefined);
              }

              if (!isVerified) {
                await interaction.editReply({
                  content:
                    '🔐 Your Discord account is not paired with ZeroAuth yet. Run `/verify ZA-XXXXXX` with the one-time code from ZeroAuth, or click **Redeem Key** if you have a license key.',
                });
                return;
              }

              await grantOfficialVerifiedRoleAndAudit({
                client: interaction.client,
                user: interaction.user,
                source: 'verify',
                details: 'synced verified Discord status from `#verify`.',
                guildId: interaction.guildId,
              }).catch(() => undefined);

              const roleSync = await syncMemberZeroAuthRoles({
                client: interaction.client,
                guildId: interaction.guildId,
                userId: interaction.user.id,
              }).catch(() => ({ synced: false, addedRoles: [], removedRoles: [], note: 'Verified role granted.' }));

              await interaction.editReply({
                content: `✅ Verification confirmed! Your **@Verified Dev** access is synced. ${roleSync.note}`,
              });
              return;
            }
            if (await handleOfficialButton(interaction)) {
              return;
            }
            if (
              interaction.customId === BUTTON_IDS.REDEEM ||
              interaction.customId === 'btn_redeem'
            ) {
              await interaction.showModal(buildRedeemModal());
              return;
            }
            await interaction.reply({
              content: 'This button belongs to another ZeroAuth bot.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          if (interaction.isStringSelectMenu()) {
            if (!interaction.inGuild() || !isPersonalServerGuildId(interaction.guildId)) {
              await interaction.reply({
                content:
                  '🎫 Support & Tickets Bot only operates inside the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            await handleOfficialSelectMenu(interaction);
            return;
          }

          if (interaction.isModalSubmit()) {
            if (!interaction.inGuild() || !isPersonalServerGuildId(interaction.guildId)) {
              await interaction.reply({
                content:
                  '🎫 Support & Tickets Bot only operates inside the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            if (await handleOfficialModalSubmit(interaction)) {
              return;
            }
            if (interaction.customId === MODAL_IDS.REDEEM_KEY) {
              const key = interaction.fields.getTextInputValue(MODAL_IDS.REDEEM_KEY_INPUT);
              const channelName =
                interaction.channel && 'name' in interaction.channel
                  ? interaction.channel.name
                  : null;
              await executeRedeem(interaction, key, {
                ephemeral: isVerifyChannel({
                  id: interaction.channelId ?? '',
                  guildId: interaction.guildId ?? undefined,
                  name: channelName,
                }),
                onSuccess: async ({ licenseKey }) => {
                  await grantOfficialVerifiedRoleAndAudit({
                    client: interaction.client,
                    user: interaction.user,
                    source: 'redeem',
                    details: `redeemed license key \`${maskLicenseKey(licenseKey)}\`.`,
                    guildId: interaction.guildId,
                  });
                  await syncMemberZeroAuthRoles({
                    client: interaction.client,
                    guildId: interaction.guildId,
                    userId: interaction.user.id,
                  });
                },
              });
              return;
            }
            return;
          }

          if (interaction.isChatInputCommand()) {
            if (!interaction.inGuild() || !isPersonalServerGuildId(interaction.guildId)) {
              await interaction.reply({
                content:
                  '🎫 Support & Tickets Bot slash commands are locked exclusively to the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }

            switch (interaction.commandName) {
              case 'buildserver':
                await executeBuildServerSlashCommand(interaction);
                return;
              case 'officialsetup':
                await executeOfficialSetupSlashCommand(interaction);
                return;
              case 'audit':
                await executeOfficialAuditSlashCommand(interaction);
                return;
              case 'botstatus':
                await executeOfficialBotStatusSlashCommand(interaction);
                return;
              case 'ticket':
                await executeOfficialTicketSlashCommand(interaction);
                return;
              case 'welcomepanel':
                await executeOfficialWelcomePanelSlashCommand(interaction);
                return;
              default:
                return;
            }
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unhandled interaction error';
          console.error(`[${BOT_LABEL}] Interaction error: ${redactSensitiveText(msg)}`);
          if (interaction.isRepliable()) {
            await replyEphemeralError(interaction, error).catch(() => {
              const embed = buildErrorEmbed(error);
              return interaction
                .reply({ embeds: [embed], flags: MessageFlags.Ephemeral })
                .catch(() => undefined);
            });
          }
        }
      });

      instance.on(Events.MessageCreate, async (message) => {
        if (!claimEventOnce(`support:msgCreate:${message.id}`, 30_000)) {
          return;
        }
        if (!message.inGuild() || !isPersonalServerGuildId(message.guildId)) {
          return;
        }
        try {
          if (!message.author.bot) {
            void touchTicketActivity(message.channelId);
          }
          if (await handleVerifyChannelMessageAutoPurge(message)) {
            return;
          }
          if (profile.messageContent) {
            const handledOfficial = await handleOfficialPrefixMessage(message);
            if (handledOfficial) {
              return;
            }
            const handledSupportExtra = await handleExtraPrefixMessage(
              message,
              SUPPORT_EXTRA_PREFIX_COMMANDS,
            );
            if (handledSupportExtra) {
              return;
            }
          }
        } catch (error) {
          const msg = redactSensitiveText(
            error instanceof Error ? error.message : 'Support message handler error',
          );
          console.warn(`[${BOT_LABEL}] MessageCreate warning: ${msg}`);
        }
      });

      instance.on(Events.MessageUpdate, async (_oldMessage, newMessage) => {
        const editKey = `support:msgUpdate:${newMessage.id}:${newMessage.editedTimestamp ?? 0}`;
        if (!claimEventOnce(editKey, 30_000)) {
          return;
        }
        if (!newMessage.inGuild() || !isPersonalServerGuildId(newMessage.guildId)) {
          return;
        }
        try {
          if (!newMessage.partial) {
            await handleVerifyChannelMessageAutoPurge(newMessage);
          }
        } catch (error) {
          const msg = redactSensitiveText(
            error instanceof Error ? error.message : 'MessageUpdate verify guard warning',
          );
          console.warn(`[${BOT_LABEL}] MessageUpdate warning: ${msg}`);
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
    if (stopTicketsWorker) {
      stopTicketsWorker();
      stopTicketsWorker = null;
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
