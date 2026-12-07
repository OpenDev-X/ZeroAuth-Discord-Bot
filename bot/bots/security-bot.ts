import {
  ActivityType,
  AuditLogEvent,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
} from 'discord.js';
import {
  captureServerSnapshot,
  handleAntiNukeAuditLogEntry,
  handleAntiNukeFallbackAuditCheck,
  loadAntiNukeState,
  startAntiNukeWorker,
} from '../anti-nuke';
import {
  bootstrapAutonomousAutoMod,
  bootstrapGuildAutonomousAutoMod,
  handleAutonomousMemberAutoMod,
  handleAutonomousMessageAutoMod,
  handleAutonomousMessageUpdateAutoMod,
} from '../automod';
import { securityBotSlashCommands } from '../commands';
import { redactSensitiveText } from '../config';
import { buildErrorEmbed } from '../embeds';
import {
  SECURITY_PREFIX_COMMANDS,
  executeAntiNukeSlashCommand,
  executeModSlashCommand,
  handleExtraButtonInteraction,
  handleExtraMemberJoinAltCheck,
  handleExtraPrefixMessage,
  loadExtraFeatures,
} from '../extra-features';
import { loadGuildSettings } from '../guild-settings';
import {
  handleOfficialAutoModExecution,
  handleOfficialBanEvent,
  handleOfficialMemberLeave,
  handleOfficialMessageDelete,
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

const BOT_KEY = 'security';
const BOT_LABEL = 'ZeroAuth Security Bot';
const ENTRY_MARKER = 'bot/bots/security-bot.ts';

async function bootstrap(): Promise<void> {
  const token = process.env.SECURITY_BOT_TOKEN?.trim() || '';
  if (!token) {
    throw new Error(
      'Missing SECURITY_BOT_TOKEN. Set your Security & AutoMod Discord bot token in environment secrets.',
    );
  }

  await acquireNamedBotLock(BOT_KEY, ENTRY_MARKER, BOT_LABEL);
  await Promise.all([
    loadGuildSettings(),
    loadOfficialSystems(),
    loadExtraFeatures(),
    loadAntiNukeState(),
  ]);

  let activeClient: Client | null = null;
  let stopWatchdog: (() => void) | null = null;
  let stopAntiNukeWorker: (() => void) | null = null;

  const client = await loginWithIntentFallback({
    token,
    botLabel: BOT_LABEL,
    extraIntents: [
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.AutoModerationExecution,
      GatewayIntentBits.GuildWebhooks,
    ],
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
              process.env.SECURITY_BOT_CLIENT_ID?.trim() || readyClient.user.id;
            const res = await deployGuildOnlySlashCommands({
              token,
              clientId,
              commands: securityBotSlashCommands,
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
              name: 'ZeroAuth Anti-Nuke • /antinuke',
              type: ActivityType.Watching,
            },
          ],
        });

        await bootstrapAutonomousAutoMod(readyClient, profile.messageContent);
        stopAntiNukeWorker = await startAntiNukeWorker(readyClient);
      });

      instance.on(Events.GuildCreate, async (guild) => {
        if (!isPersonalServerGuildId(guild.id)) {
          await enforceHomeGuildMembership(instance, BOT_LABEL, guild);
          return;
        }
        await bootstrapGuildAutonomousAutoMod(guild, profile.messageContent).catch(
          () => undefined,
        );
        await captureServerSnapshot(guild, {
          force: false,
          createdBy: 'auto',
          label: 'Startup Clean Baseline',
        }).catch(() => undefined);
      });

      instance.on(Events.InteractionCreate, async (interaction) => {
        if (!claimEventOnce(`security:interaction:${interaction.id}`, 60_000)) {
          return;
        }

        try {
          globalRateLimiter.assertUserInteraction(interaction.user.id);

          if (interaction.isButton()) {
            // Supports DM quarantine appeal buttons + guild unquarantine buttons
            if (interaction.inGuild() && !isPersonalServerGuildId(interaction.guildId)) {
              await interaction.reply({
                content:
                  '🛡️ Security Bot only operates inside the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            if (await handleExtraButtonInteraction(interaction, 'security')) {
              return;
            }
            await interaction.reply({
              content: 'This button is handled by another ZeroAuth specialist bot.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          if (interaction.isChatInputCommand()) {
            if (!interaction.inGuild() || !isPersonalServerGuildId(interaction.guildId)) {
              await interaction.reply({
                content:
                  '🛡️ This Security & AutoMod command is locked exclusively to the official ZeroAuth server.',
                flags: MessageFlags.Ephemeral,
              });
              return;
            }

            if (interaction.commandName === 'mod') {
              await executeModSlashCommand(interaction);
              return;
            }
            if (interaction.commandName === 'antinuke') {
              await executeAntiNukeSlashCommand(interaction);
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
        if (!claimEventOnce(`security:msgCreate:${message.id}`, 30_000)) {
          return;
        }
        if (!message.inGuild() || !isPersonalServerGuildId(message.guildId)) {
          return;
        }
        try {
          if (profile.messageContent) {
            const handledPrefix = await handleExtraPrefixMessage(
              message,
              SECURITY_PREFIX_COMMANDS,
            );
            if (handledPrefix) {
              return;
            }
          }
          await handleAutonomousMessageAutoMod(message);
        } catch (error) {
          const msg = redactSensitiveText(
            error instanceof Error ? error.message : 'Message AutoMod error',
          );
          console.warn(`[${BOT_LABEL}] MessageCreate warning: ${msg}`);
        }
      });

      instance.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
        const editKey = `security:msgUpdate:${newMessage.id}:${newMessage.editedTimestamp ?? 0}`;
        if (!claimEventOnce(editKey, 30_000)) {
          return;
        }
        if (!newMessage.inGuild() || !isPersonalServerGuildId(newMessage.guildId)) {
          return;
        }
        try {
          await handleAutonomousMessageUpdateAutoMod(oldMessage, newMessage);
        } catch (error) {
          const msg = redactSensitiveText(
            error instanceof Error ? error.message : 'MessageUpdate AutoMod error',
          );
          console.warn(`[${BOT_LABEL}] MessageUpdate warning: ${msg}`);
        }
      });

      instance.on(Events.MessageDelete, async (message) => {
        if (!claimEventOnce(`security:msgDelete:${message.id}`, 30_000)) {
          return;
        }
        if (!message.guildId || !isPersonalServerGuildId(message.guildId)) {
          return;
        }
        await handleOfficialMessageDelete(message).catch(() => undefined);
      });

      instance.on(Events.GuildBanAdd, async (ban) => {
        if (!isPersonalServerGuildId(ban.guild.id)) return;
        await handleOfficialBanEvent(ban, true).catch(() => undefined);
        await handleAntiNukeFallbackAuditCheck(ban.guild, AuditLogEvent.MemberBanAdd).catch(
          () => undefined,
        );
      });

      instance.on(Events.GuildBanRemove, async (ban) => {
        if (!isPersonalServerGuildId(ban.guild.id)) return;
        await handleOfficialBanEvent(ban, false).catch(() => undefined);
      });

      instance.on(Events.AutoModerationActionExecution, async (execution) => {
        if (!isPersonalServerGuildId(execution.guild.id)) return;
        await handleOfficialAutoModExecution(execution).catch(() => undefined);
      });

      // Autonomous Anti-Nuke Real-Time Detectors (Primary Audit Log + Resource Event Fallbacks)
      instance.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
        if (!isPersonalServerGuildId(guild.id)) return;
        await handleAntiNukeAuditLogEntry(guild, entry).catch((error) => {
          const msg = redactSensitiveText(
            error instanceof Error ? error.message : 'Anti-Nuke audit error',
          );
          console.warn(`[${BOT_LABEL}] Anti-Nuke audit warning: ${msg}`);
        });
      });

      instance.on(Events.ChannelDelete, async (channel) => {
        if (channel.isDMBased() || !isPersonalServerGuildId(channel.guildId)) return;
        await handleAntiNukeFallbackAuditCheck(
          channel.guild,
          AuditLogEvent.ChannelDelete,
        ).catch(() => undefined);
      });

      instance.on(Events.ChannelCreate, async (channel) => {
        if (!isPersonalServerGuildId(channel.guildId)) return;
        await handleAntiNukeFallbackAuditCheck(
          channel.guild,
          AuditLogEvent.ChannelCreate,
        ).catch(() => undefined);
      });

      instance.on(Events.GuildRoleDelete, async (role) => {
        if (!isPersonalServerGuildId(role.guild.id)) return;
        await handleAntiNukeFallbackAuditCheck(role.guild, AuditLogEvent.RoleDelete).catch(
          () => undefined,
        );
      });

      instance.on(Events.GuildRoleCreate, async (role) => {
        if (!isPersonalServerGuildId(role.guild.id)) return;
        await handleAntiNukeFallbackAuditCheck(role.guild, AuditLogEvent.RoleCreate).catch(
          () => undefined,
        );
      });

      instance.on(Events.GuildUpdate, async (_oldGuild, newGuild) => {
        if (!isPersonalServerGuildId(newGuild.id)) return;
        await handleAntiNukeFallbackAuditCheck(newGuild, AuditLogEvent.GuildUpdate).catch(
          () => undefined,
        );
      });

      instance.on(Events.WebhooksUpdate, async (channel) => {
        if (!isPersonalServerGuildId(channel.guild.id)) return;
        await handleAntiNukeFallbackAuditCheck(
          channel.guild,
          AuditLogEvent.WebhookCreate,
        ).catch(() => undefined);
      });

      if (profile.guildMembers) {
        instance.on(Events.GuildMemberAdd, async (member) => {
          if (!claimEventOnce(`security:memberJoin:${member.guild.id}:${member.id}`, 15_000)) {
            return;
          }
          if (!isPersonalServerGuildId(member.guild.id)) {
            return;
          }
          try {
            await handleAutonomousMemberAutoMod(member);
            await handleExtraMemberJoinAltCheck(member);
          } catch (error) {
            const msg = redactSensitiveText(
              error instanceof Error ? error.message : 'Member join security error',
            );
            console.warn(`[${BOT_LABEL}] GuildMemberAdd warning: ${msg}`);
          }
        });

        instance.on(Events.GuildMemberRemove, async (member) => {
          if (!isPersonalServerGuildId(member.guild.id)) return;
          await handleOfficialMemberLeave(member).catch(() => undefined);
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
    if (stopAntiNukeWorker) {
      stopAntiNukeWorker();
      stopAntiNukeWorker = null;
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
