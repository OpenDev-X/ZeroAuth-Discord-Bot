import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type ModalSubmitInteraction,
  type RepliableInteraction,
  type Role,
  type RoleSelectMenuInteraction,
} from 'discord.js';
import { ANIMATED_ORB_ATTACHMENT_URL } from './animated-banner';
import { getCommandCatalog } from './commands';
import { getBotConfig } from './config';
import {
  ACCOUNT_ALREADY_REGISTERED_ERROR_MESSAGE,
  BUTTON_IDS,
  EMBED_COLORS,
  MODAL_IDS,
  SETUP_IDS,
  buildAccountAlreadyRegisteredEmbed,
  buildAnimatedCommandStageEmbed,
  buildBotStatusEmbed,
  buildControlPanelEmbed,
  buildErrorEmbed,
  buildGetKeyEmbed,
  buildHelpEmbed,
  buildLoaderEmbed,
  buildLookupEmbed,
  buildMintKeysEmbed,
  buildMintedKeyRecipientDmEmbed,
  buildOtpDmEmbed,
  buildPanelBootEmbed,
  buildPanelComponents,
  buildRedeemSuccessEmbed,
  buildResetHwidSuccessEmbed,
  buildRevokeSuccessEmbed,
  buildSetupRolesPanel,
  buildVerifyPairingEmbed,
  createAnimatedBannerAttachment,
  createAnimatedOrbAttachment,
  extractMintedKeys,
  resolveGetKeyUrl,
} from './embeds';
import { recordKnownLicensedUser } from './expiry-worker';
import {
  clearGuildProjectApiKey,
  clearGuildRoleConfig,
  getGuildRoleConfig,
  loadGuildSettings,
  setGuildProjectApiKey,
  updateGuildRoleConfig,
  type GuildRoleSettings,
} from './guild-settings';
import {
  isUnknownGuildError,
  reportMainGuildFailure,
  triggerImmediateOnboardingPoll,
} from './onboarding-worker';
import {
  getPairedAccountRecord,
  isDiscordAccountAlreadyRegistered,
  loadPairedAccounts,
  markDiscordAccountConnected,
  recordPendingDiscordPairing,
} from './paired-accounts';
import {
  assignBuyerRole,
  assignBuyerRoleToMember,
  getActorGuildContext,
  isHomeGuildId,
  isServerOwnerInteraction,
  maskLicenseKey,
  normalizeLicenseKey,
  normalizePairCode,
  normalizeScriptId,
} from './permissions';
import { globalRateLimiter } from './rate-limiter';
import type { BotStatusResponse, ZeroAuthKeyType } from './types';
import { ZeroAuthApiError, zeroAuthClient } from './zeroauth-client';

export function buildRedeemModal(): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(MODAL_IDS.REDEEM_KEY)
    .setTitle('Redeem ZeroAuth License Key');

  const keyInput = new TextInputBuilder()
    .setCustomId(MODAL_IDS.REDEEM_KEY_INPUT)
    .setLabel('Enter your ZeroAuth license key')
    .setPlaceholder('ZA-XXXX-XXXX-XXXX')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(4)
    .setMaxLength(128);

  const row = new ActionRowBuilder<TextInputBuilder>().addComponents(keyInput);
  modal.addComponents(row);
  return modal;
}

export function buildProjectKeyModal(): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(MODAL_IDS.SET_PROJECT_KEY)
    .setTitle('Set Server ZeroAuth Project API Key');

  const keyInput = new TextInputBuilder()
    .setCustomId(MODAL_IDS.SET_PROJECT_KEY_INPUT)
    .setLabel('ZeroAuth Project API Key (from Deploy & SDK)')
    .setPlaceholder('za_live_...')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(8)
    .setMaxLength(256);

  const row = new ActionRowBuilder<TextInputBuilder>().addComponents(keyInput);
  modal.addComponents(row);
  return modal;
}

export async function replyEphemeralError(
  interaction: RepliableInteraction,
  error: unknown,
  components: ActionRowBuilder<ButtonBuilder>[] = [],
): Promise<void> {
  if (isUnknownGuildError(error)) {
    const { mainGuildId } = getBotConfig();
    if (mainGuildId && interaction.guildId === mainGuildId) {
      await reportMainGuildFailure('Main server deleted or inaccessible (10004)');
    }
  }

  const embed = buildErrorEmbed(error);
  if (interaction.deferred || interaction.replied) {
    if (!interaction.ephemeral) {
      await interaction.deleteReply().catch(() => undefined);
      await interaction.followUp({
        embeds: [embed],
        components,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.editReply({ embeds: [embed], components, files: [] });
  } else {
    await interaction.reply({
      embeds: [embed],
      components,
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function requireServerOwner(
  interaction:
    | ChatInputCommandInteraction
    | ButtonInteraction
    | RoleSelectMenuInteraction
    | ModalSubmitInteraction,
): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await replyEphemeralError(
      interaction,
      new Error('This command can only be executed inside a Discord server.'),
    );
    return false;
  }

  if (await isServerOwnerInteraction(interaction)) {
    return true;
  }

  const denied = new EmbedBuilder()
    .setColor(EMBED_COLORS.CRIMSON)
    .setTitle('👑 Server Owner Only')
    .setDescription(
      'Only the **Discord Server Owner** can configure ZeroAuth server roles, panel settings, or owner commands.',
    )
    .setTimestamp();

  await interaction.reply({
    embeds: [denied],
    flags: MessageFlags.Ephemeral,
  });
  return false;
}

function isAlreadyRegisteredApiError(error: unknown): boolean {
  if (error instanceof ZeroAuthApiError) {
    if (
      error.code === 'ZA_DISCORD_ALREADY_REGISTERED' ||
      error.code === 'ZA_DISCORD_ALREADY_LINKED' ||
      error.code === 'ZA_ACCOUNT_ALREADY_REGISTERED' ||
      error.code === 'ZA_ALREADY_REGISTERED'
    ) {
      return true;
    }
    return /already\s*(registered|connected|linked)/i.test(error.message);
  }
  return false;
}

async function sendAlreadyRegisteredDmIfNeeded(
  interaction: ChatInputCommandInteraction,
  emailPreview?: string | null,
): Promise<void> {
  if (interaction.channel?.isDMBased()) {
    return;
  }
  const dmEmbed = buildAccountAlreadyRegisteredEmbed({
    emailPreview,
    context: 'dm',
  });
  await interaction.user.send({ embeds: [dmEmbed] }).catch(() => undefined);
}

async function executeVerify(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  // Strictly private ephemeral response so OTP/pairing info never leaks in any chat or server
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await loadPairedAccounts();
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🔐 Claiming ZeroAuth Pairing Code...',
            subtitle: 'Validating pairing session with ZeroAuth Gateway...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const rawPairCode =
      interaction.options.getString('pair_code') ??
      interaction.options.getString('code');
    if (!rawPairCode) {
      throw new Error('Provide your ZeroAuth pairing code (e.g. ZA-XXXXXX).');
    }
    const pairCode = normalizePairCode(rawPairCode);
    const displayName =
      interaction.user.globalName?.trim() ||
      interaction.user.displayName?.trim() ||
      interaction.user.username;

    const knownConnected = isDiscordAccountAlreadyRegistered(interaction.user.id);

    const result = await zeroAuthClient.claimBotAttach({
      pairCode,
      discordUserId: interaction.user.id,
      discordUsername: interaction.user.username,
      displayName,
    });

    const upstreamAlreadyRegistered =
      result.alreadyRegistered === true ||
      result.alreadyConnected === true ||
      result.alreadyLinked === true ||
      result.errorCode === 'ZA_DISCORD_ALREADY_REGISTERED' ||
      result.errorCode === 'ZA_DISCORD_ALREADY_LINKED' ||
      result.errorCode === 'ZA_ACCOUNT_ALREADY_REGISTERED' ||
      result.errorCode === 'ZA_ALREADY_REGISTERED';

    const alreadyConnected =
      knownConnected ||
      upstreamAlreadyRegistered ||
      isDiscordAccountAlreadyRegistered(interaction.user.id, {
        emailPreview: result.emailPreview,
        accountId: result.accountId,
      });

    if (alreadyConnected) {
      await markDiscordAccountConnected({
        discordUserId: interaction.user.id,
        emailPreview: result.emailPreview,
        accountId: result.accountId,
        source: 'duplicate_verify_blocked',
      });

      if (result.requestId) {
        await zeroAuthClient
          .confirmOtpDm({
            requestId: result.requestId,
            discordUserId: interaction.user.id,
            success: false,
            errorCode: 'ZA_DISCORD_ALREADY_REGISTERED',
            errorMessage: ACCOUNT_ALREADY_REGISTERED_ERROR_MESSAGE,
          })
          .catch(() => undefined);
      }

      const existingRecord = getPairedAccountRecord(interaction.user.id);
      const emailHint = existingRecord?.emailPreview || result.emailPreview;

      await sendAlreadyRegisteredDmIfNeeded(interaction, emailHint);

      const errEmbed = buildAccountAlreadyRegisteredEmbed({
        emailPreview: emailHint,
        context: interaction.channel?.isDMBased() ? 'dm' : 'command',
      });
      await interaction.editReply({
        embeds: [errEmbed],
        components: [],
        files: [],
      });
      return;
    }

    const normalizedStatus = result.status?.trim().toLowerCase();
    if (
      normalizedStatus === 'connected' ||
      normalizedStatus === 'linked' ||
      normalizedStatus === 'verified' ||
      normalizedStatus === 'completed'
    ) {
      await markDiscordAccountConnected({
        discordUserId: interaction.user.id,
        emailPreview: result.emailPreview,
        accountId: result.accountId,
        source: 'verify_completed',
      });
    } else {
      await recordPendingDiscordPairing({
        discordUserId: interaction.user.id,
        emailPreview: result.emailPreview,
        accountId: result.accountId,
        pairCode,
        requestId: result.requestId,
      });
    }

    let dmDelivered = false;
    let dmError: string | undefined;

    if (result.otpCode) {
      await interaction
        .editReply({
          embeds: [
            buildAnimatedCommandStageEmbed({
              title: '📬 Delivering 6-Digit DM OTP...',
              subtitle: 'Opening encrypted Discord DM channel for one-time code delivery...',
              step: 2,
            }),
          ],
        })
        .catch(() => undefined);

      const { embed: dmEmbed, components: dmComponents } = buildOtpDmEmbed({
        requestId: result.requestId || `verify_${Date.now()}`,
        discordUserId: interaction.user.id,
        otpCode: result.otpCode,
        displayName,
        discordUsername: result.discordUsername || interaction.user.username,
        emailPreview: result.emailPreview,
        expiresAt: result.expiresAt,
        activeInviteUrl:
          result.activeInviteUrl ?? result.guildStatus?.activeInviteUrl,
        activeGuildName:
          result.activeGuildName ?? result.guildStatus?.activeGuildName,
        isFailover: result.isFailover ?? result.guildStatus?.isFailover,
      });

      try {
        await interaction.user.send({ embeds: [dmEmbed], components: dmComponents });
        dmDelivered = true;
      } catch (err) {
        dmError =
          err instanceof Error
            ? err.message
            : 'Unable to open Discord DM (DMs may be closed).';
      }

      if (result.requestId) {
        await zeroAuthClient
          .confirmOtpDm({
            requestId: result.requestId,
            discordUserId: interaction.user.id,
            success: dmDelivered,
            ...(dmDelivered ? {} : { errorMessage: dmError }),
          })
          .catch(() => undefined);
      }
    } else {
      // Backend queued the OTP in fetch_pending_otps; trigger an immediate poll so DM arrives right away
      triggerImmediateOnboardingPoll();
    }

    const { embed, components } = buildVerifyPairingEmbed({
      discordUserId: interaction.user.id,
      pairCode,
      result,
      dmDelivered,
    });

    await interaction.editReply({
      embeds: [embed],
      components,
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    if (isAlreadyRegisteredApiError(error)) {
      await markDiscordAccountConnected({
        discordUserId: interaction.user.id,
        source: 'gateway_rejected_duplicate',
      }).catch(() => undefined);
      const existingRecord = getPairedAccountRecord(interaction.user.id);
      await sendAlreadyRegisteredDmIfNeeded(interaction, existingRecord?.emailPreview);
    }
    await replyEphemeralError(interaction, error);
  }
}

export interface ExecuteRedeemOptions {
  ephemeral?: boolean;
  onSuccess?: (info: { licenseKey: string }) => Promise<void> | void;
}

export async function executeRedeem(
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
  rawKey: string,
  options?: ExecuteRedeemOptions,
): Promise<void> {
  await loadGuildSettings();
  const useEphemeral = options?.ephemeral ?? true;

  // Always keep license key redemptions private (ephemeral)
  await interaction.deferReply(
    useEphemeral ? { flags: MessageFlags.Ephemeral } : undefined,
  );

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🔑 Activating ZeroAuth License...',
            subtitle: 'Linking license key to your Discord identity and syncing access roles...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const licenseKey = normalizeLicenseKey(rawKey);
    const result = await zeroAuthClient.linkDiscord({
      licenseKey,
      discordUserId: interaction.user.id,
      discordUsername: interaction.user.username,
      context,
    });

    const roleResult = await assignBuyerRole(interaction);
    recordKnownLicensedUser(interaction.user.id);
    await markDiscordAccountConnected({
      discordUserId: interaction.user.id,
      source: 'redeem',
    }).catch(() => undefined);
    const embed = buildRedeemSuccessEmbed({
      result,
      discordUserId: interaction.user.id,
      maskedKey: maskLicenseKey(licenseKey),
      roleAssigned: roleResult.assigned,
      assignedRoleIds: roleResult.assignedRoleIds,
      roleNote: roleResult.note,
    });

    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
    if (options?.onSuccess) {
      void Promise.resolve(options.onSuccess({ licenseKey })).catch(() => undefined);
    }
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeGetScript(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  rawScriptId?: string | null,
): Promise<void> {
  // Sensitive personalized loader stays private to the requesting user
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let context: Awaited<ReturnType<typeof getActorGuildContext>> | undefined;

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '📜 Generating Personalized Loader...',
            subtitle: 'Signing your user-bound Roblox Luau loadstring...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    context = await getActorGuildContext(interaction);
    const scriptId = normalizeScriptId(rawScriptId);
    const loader = await zeroAuthClient.getLoader({
      discordUserId: interaction.user.id,
      scriptId,
      context,
    });
    recordKnownLicensedUser(interaction.user.id);

    const embed = buildLoaderEmbed(loader);
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    const components: ActionRowBuilder<ButtonBuilder>[] = [];
    const directUrl =
      error instanceof ZeroAuthApiError ? resolveGetKeyUrl(null, error.getKeyUrl) : null;
    let portalUrl = directUrl;
    if (!portalUrl && context) {
      const status = await zeroAuthClient.getPanelInfo(false, context).catch(() => null);
      portalUrl = resolveGetKeyUrl(status);
    }
    if (portalUrl) {
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setLabel('Get Free Key Portal')
            .setEmoji('✨')
            .setStyle(ButtonStyle.Link)
            .setURL(portalUrl),
        ),
      );
    }
    await replyEphemeralError(interaction, error, components);
  }
}

async function executeUserResetHwid(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🔄 Resetting Hardware Bindings...',
            subtitle: 'Clearing bound executor HWID signatures and checking cooldown...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const result = await zeroAuthClient.resetHwid({
      discordUserId: interaction.user.id,
      bypassCooldown: false,
      context,
    });
    recordKnownLicensedUser(interaction.user.id);

    const embed = buildResetHwidSuccessEmbed(result, false);
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeMyKey(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
): Promise<void> {
  // Sensitive personal license & device quota stays private to the requesting user
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🪪 Inspecting Your License Profile...',
            subtitle: 'Querying active keys, HWID bindings, and expiration telemetry...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const data = await zeroAuthClient.lookupKey({
      discordUserId: interaction.user.id,
      context,
    });
    if (data.key || data.linkedKey) {
      recordKnownLicensedUser(interaction.user.id);
    }
    const embed = buildLookupEmbed(data, false);
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeGetKey(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🌐 Resolving Get-Key Portal...',
            subtitle: 'Fetching live checkpoint gateway URL for this hub...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const status = await zeroAuthClient.getStatus(false, context);
    const hubName = status.project?.name || 'ZeroAuth Hub';
    const url = resolveGetKeyUrl(status);
    const { embed, components } = buildGetKeyEmbed(hubName, url);
    await interaction.editReply({
      embeds: [embed],
      components,
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executePanel(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireServerOwner(interaction))) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await loadGuildSettings();
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '⚡ Deploying Animated Control Panel...',
            subtitle: 'Syncing hub configuration and rendering neon-violet panel banner...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const status = await zeroAuthClient.getPanelInfo(true, context);
    const guildCfg = getGuildRoleConfig(interaction.guildId);

    const targetOption = interaction.options.getChannel('channel');
    const configuredChannelId =
      guildCfg.panelChannelId?.trim() || status.panel?.channelId?.trim();
    const targetChannel = targetOption
      ? await interaction.guild?.channels.fetch(targetOption.id)
      : configuredChannelId
        ? await interaction.guild?.channels
            .fetch(configuredChannelId)
            .catch(() => interaction.channel)
        : interaction.channel;

    if (
      !targetChannel ||
      !('send' in targetChannel) ||
      typeof targetChannel.send !== 'function'
    ) {
      throw new Error('Selected channel cannot receive panel messages.');
    }

    const hubName = status.project?.name?.trim() || 'ZeroAuth Script Hub';
    const getKeyUrl = resolveGetKeyUrl(status);
    const embed = buildControlPanelEmbed(status);
    const components = buildPanelComponents(getKeyUrl);
    const banner = createAnimatedBannerAttachment();

    const postedMessage = await targetChannel.send({
      embeds: [buildPanelBootEmbed(hubName, 1)],
      files: [banner],
    });

    await new Promise((resolve) => setTimeout(resolve, 650));
    await postedMessage.edit({
      embeds: [buildPanelBootEmbed(hubName, 2)],
    }).catch(() => undefined);

    await new Promise((resolve) => setTimeout(resolve, 650));
    await postedMessage.edit({
      embeds: [embed],
      components,
    });

    const confirm = new EmbedBuilder()
      .setColor(EMBED_COLORS.ROYAL_PURPLE)
      .setTitle('✅ Animated Control Panel Posted')
      .setDescription(`Posted the ZeroAuth interactive panel in <#${targetChannel.id}>.`)
      .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
      .setTimestamp();

    await interaction.editReply({
      embeds: [confirm],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeGenKey(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireServerOwner(interaction))) return;
  // Sensitive minted raw keys stay private to the generating Server Owner
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await loadGuildSettings();
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '⚡ Minting ZeroAuth License Key(s)...',
            subtitle: 'Generating cryptographically signed license records...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const type = (interaction.options.getString('type') ?? 'timed') as ZeroAuthKeyType;
    const count =
      interaction.options.getInteger('count') ??
      interaction.options.getInteger('amount') ??
      1;
    const hours = interaction.options.getInteger('hours') ?? undefined;
    const explicitDays =
      interaction.options.getInteger('duration_days') ??
      interaction.options.getInteger('days') ??
      undefined;
    const durationDays =
      type === 'permanent'
        ? undefined
        : typeof hours === 'number'
          ? explicitDays
          : (explicitDays ?? 30);
    const maxDevices = interaction.options.getInteger('max_devices') ?? 1;
    const rawPrefix = (interaction.options.getString('prefix') ?? 'ZA').trim();
    const targetUser =
      interaction.options.getUser('user') ??
      interaction.options.getUser('target_user');
    const dmUser = interaction.options.getBoolean('dm_user') ?? false;

    if (!/^[A-Za-z0-9_-]{1,16}$/.test(rawPrefix)) {
      throw new Error(
        'Key prefix must be 1-16 alphanumeric, dash, or underscore characters.',
      );
    }

    const result = await zeroAuthClient.mintKey({
      count,
      amount: count,
      type,
      ...(type !== 'permanent' && typeof hours === 'number'
        ? { durationHours: hours, hours }
        : {}),
      ...(type !== 'permanent' && typeof durationDays === 'number'
        ? { durationDays }
        : {}),
      maxDevices,
      prefix: rawPrefix.toUpperCase(),
      discordUserId: targetUser?.id,
      context,
    });

    const notes: string[] = [];
    if (targetUser && interaction.guild) {
      const roleRes = await assignBuyerRoleToMember(interaction.guild, targetUser.id);
      if (roleRes.assigned && roleRes.assignedRoleIds?.length) {
        notes.push(
          `Bound & granted ${roleRes.assignedRoleIds.map((id) => `<@&${id}>`).join(' ')} to <@${targetUser.id}>`,
        );
      } else if (roleRes.note) {
        notes.push(roleRes.note);
      }
    }

    if (dmUser && targetUser) {
      const keys = extractMintedKeys(result);
      if (keys.length > 0) {
        const status = await zeroAuthClient.getStatus(false, context).catch(() => null);
        const dmEmbed = buildMintedKeyRecipientDmEmbed({
          keys,
          type,
          durationHours: type === 'permanent' ? undefined : hours,
          durationDays,
          hubName: status?.project?.name,
        });
        try {
          await targetUser.send({ embeds: [dmEmbed] });
          notes.push(`Sent via DM to <@${targetUser.id}>`);
        } catch {
          notes.push(`Could not DM <@${targetUser.id}> (DMs closed)`);
        }
      }
    }

    const normalizedResult = {
      ...result,
      ...(typeof result.durationHours !== 'number' && typeof hours === 'number'
        ? { durationHours: hours }
        : {}),
    };
    const embed = buildMintKeysEmbed(
      normalizedResult,
      notes.length > 0 ? notes.join(' • ') : undefined,
    );
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeLookup(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireServerOwner(interaction))) return;
  // Sensitive full license key & HWID inspection stays private
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🔍 Querying License Registry...',
            subtitle: 'Retrieving license status, owner binding, and HWID slots...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const targetUser = interaction.options.getUser('user');
    const rawKey =
      interaction.options.getString('key') ??
      interaction.options.getString('license_key');

    if (!targetUser && !rawKey) {
      throw new Error('Provide either a `key` or a Discord `user` to inspect.');
    }

    const data = await zeroAuthClient.lookupKey({
      discordUserId: targetUser?.id,
      licenseKey: rawKey ? normalizeLicenseKey(rawKey) : undefined,
      context,
    });

    const embed = buildLookupEmbed(data, true);
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeAdminResetHwid(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireServerOwner(interaction))) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🛠️ Executing Owner HWID Reset...',
            subtitle: 'Clearing bound hardware devices with cooldown bypass...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const targetUser = interaction.options.getUser('user');
    const rawKey =
      interaction.options.getString('key') ??
      interaction.options.getString('license_key');

    if (!targetUser && !rawKey) {
      throw new Error('Provide either a Discord `user` or a `key` to reset.');
    }

    const result = await zeroAuthClient.resetHwid({
      discordUserId: targetUser?.id,
      licenseKey: rawKey ? normalizeLicenseKey(rawKey) : undefined,
      bypassCooldown: true,
      context,
    });

    const embed = buildResetHwidSuccessEmbed(result, true);
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeRevoke(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireServerOwner(interaction))) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '🚫 Revoking License Key...',
            subtitle: 'Invalidating license signature and cutting executor access...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const rawKey =
      interaction.options.getString('key') ??
      interaction.options.getString('license_key');
    if (!rawKey) {
      throw new Error('Provide the exact license `key` to revoke.');
    }
    const licenseKey = normalizeLicenseKey(rawKey);
    const result = await zeroAuthClient.revokeKey(licenseKey, context);
    const embed = buildRevokeSuccessEmbed(result, licenseKey);
    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeBotStatus(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireServerOwner(interaction))) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '📡 Polling ZeroAuth Gateway Telemetry...',
            subtitle: 'Measuring API latency, failover routing, and bot health...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction);
    const startedAt = performance.now();
    const [status, failover] = await Promise.all([
      zeroAuthClient.getStatus(true, context),
      zeroAuthClient.getGuildFailoverStatus(true, context).catch(() => null),
    ]);
    const apiLatencyMs = Math.round(performance.now() - startedAt);
    const embed = buildBotStatusEmbed(status, {
      uptimeMs: interaction.client.uptime ?? Math.round(process.uptime() * 1000),
      apiLatencyMs,
      gatewayPingMs: interaction.client.ws.ping,
      failover,
      rateLimit: globalRateLimiter.getSnapshot(),
    });
    await interaction.editReply({
      embeds: [embed],
      attachments: [],
      files: [createAnimatedBannerAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function executeHelp(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
): Promise<void> {
  // Non-sensitive command guide stays permanent & visible to everyone
  await interaction.deferReply();

  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '⚡ Loading ZeroAuth Command Matrix...',
            subtitle: 'Preparing personalized command index for your server role...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const context = await getActorGuildContext(interaction).catch(() => undefined);
    const status = await zeroAuthClient.getStatus(false, context).catch(() => null);
    const { userCommands, adminCommands } = getCommandCatalog();
    const isHomeGuild = isHomeGuildId(interaction.guildId);
    const isAdmin = await isServerOwnerInteraction(interaction);
    const embed = buildHelpEmbed({
      hubName: status?.project?.name,
      isAdmin,
      isHomeGuild,
      userCommands,
      adminCommands,
    });

    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

async function findOrCreateDefaultRole(
  guild: Guild,
  name: string,
  color: number,
  reason: string,
  aliases: string[] = [],
): Promise<Role> {
  const targetNames = [name, ...aliases].map((item) => item.toLowerCase());
  const existing = guild.roles.cache.find(
    (role) => targetNames.includes(role.name.toLowerCase()) && !role.managed,
  );
  if (existing) {
    return existing;
  }
  return guild.roles.create({
    name,
    colors: { primaryColor: color },
    reason,
  });
}

function validateAssignableRoles(
  guildId: string,
  roles: Array<{ id: string; managed?: boolean; name?: string }>,
): string[] {
  const validIds: string[] = [];
  for (const role of roles) {
    if (role.id === guildId) {
      throw new Error('The `@everyone` role cannot be assigned as a ZeroAuth role.');
    }
    if (role.managed) {
      throw new Error(
        `Managed integration role **${role.name || role.id}** cannot be assigned manually.`,
      );
    }
    validIds.push(role.id);
  }
  return Array.from(new Set(validIds));
}

async function executeSetup(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!(await requireServerOwner(interaction))) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await loadGuildSettings();
    const guild =
      interaction.guild ??
      (await interaction.client.guilds.fetch(interaction.guildId!));
    const context = await getActorGuildContext(interaction);

    const buyerOption = interaction.options.getRole('buyer_role');
    const panelChannelOption = interaction.options.getChannel('panel_channel');
    const verifiedOption = interaction.options.getRole('verified_role');
    const certifiedOption =
      interaction.options.getRole('certified_role') ??
      interaction.options.getRole('keygen_role');
    const autoCreate = interaction.options.getBoolean('auto_create') ?? false;

    const patch: Partial<GuildRoleSettings> = {
      ownerDiscordUserId: guild.ownerId,
    };
    const notices: string[] = ['Configured roles & panel settings successfully.'];

    if (buyerOption) {
      const [id] = validateAssignableRoles(guild.id, [buyerOption]);
      patch.buyerRoleId = id;
    }
    if (panelChannelOption) {
      patch.panelChannelId = panelChannelOption.id;
    }
    if (verifiedOption) {
      const [id] = validateAssignableRoles(guild.id, [verifiedOption]);
      patch.verifiedRoleId = id;
    }
    if (certifiedOption) {
      const [id] = validateAssignableRoles(guild.id, [certifiedOption]);
      const current = getGuildRoleConfig(guild.id);
      patch.allowedKeyGenRoleIds = Array.from(
        new Set([...current.allowedKeyGenRoleIds, id]),
      );
    }

    if (autoCreate) {
      await guild.roles.fetch().catch(() => undefined);
      const current = getGuildRoleConfig(guild.id);
      if (!patch.buyerRoleId && !current.buyerRoleId) {
        const createdBuyer = await findOrCreateDefaultRole(
          guild,
          'ZeroAuth Member',
          EMBED_COLORS.PURPLE,
          'ZeroAuth /setup auto-create Member access role',
          ['ZeroAuth Buyer'],
        );
        patch.buyerRoleId = createdBuyer.id;
      }
      if (!patch.verifiedRoleId && !current.verifiedRoleId) {
        const createdVerified = await findOrCreateDefaultRole(
          guild,
          'ZeroAuth Verified',
          EMBED_COLORS.EMERALD,
          'ZeroAuth /setup auto-create Verified role',
        );
        patch.verifiedRoleId = createdVerified.id;
      }
      notices.push('Auto-created and linked default ZeroAuth roles.');
    }

    const updated = await updateGuildRoleConfig(guild.id, patch, interaction.user.id);

    await zeroAuthClient.syncGuild(guild).catch(() => undefined);

    const validatedStatus = await zeroAuthClient.getStatus(true, context).catch(() => null);

    if (validatedStatus) {
      const hubName = validatedStatus.project?.name || 'ZeroAuth Hub';
      const scripts = validatedStatus.activeScripts ?? validatedStatus.scripts ?? [];
      const activeCount = scripts.filter(
        (s) => s.active !== false && s.isActive !== false,
      ).length;
      const portalUrl = resolveGetKeyUrl(validatedStatus);
      notices.push(
        `Project Health: 🟢 Online (**${hubName}**, \`${activeCount}\` active script(s))${portalUrl ? ` • Portal: ${portalUrl}` : ''}`,
      );
    } else if (notices.length === 0) {
      notices.push('Updated server configuration.');
    }

    const panel = buildSetupRolesPanel({
      guildName: guild.name,
      settings: updated,
      notice: notices.join('\n> '),
      hubName: validatedStatus?.project?.name,
    });

    await interaction.editReply({
      embeds: [panel.embed],
      components: panel.components,
      files: [createAnimatedBannerAttachment()],
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

export async function handleChatInputCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  try {
    globalRateLimiter.assertUserInteraction(interaction.user.id);
    if (interaction.commandName === 'verify') {
      await executeVerify(interaction);
      return;
    }
    if (!interaction.inGuild() || !interaction.guildId) {
      throw new Error('This command can only be used inside a Discord server.');
    }
  } catch (error) {
    await replyEphemeralError(interaction, error);
    return;
  }

  switch (interaction.commandName) {
    case 'redeem':
      await executeRedeem(
        interaction,
        interaction.options.getString('key', true),
      );
      break;
    case 'getscript':
      await executeGetScript(
        interaction,
        interaction.options.getString('script_id'),
      );
      break;
    case 'resethwid':
      await executeUserResetHwid(interaction);
      break;
    case 'getkey':
      await executeGetKey(interaction);
      break;
    case 'mykey':
      await executeMyKey(interaction);
      break;
    case 'help':
      await executeHelp(interaction);
      break;
    case 'panel':
      await executePanel(interaction);
      break;
    case 'genkey':
      await executeGenKey(interaction);
      break;
    case 'lookup':
      await executeLookup(interaction);
      break;
    case 'adminresethwid':
      await executeAdminResetHwid(interaction);
      break;
    case 'revoke':
      await executeRevoke(interaction);
      break;
    case 'setup':
      await executeSetup(interaction);
      break;
    case 'botstatus':
      await executeBotStatus(interaction);
      break;
    default:
      await replyEphemeralError(
        interaction,
        new Error(`Unknown command: ${interaction.commandName}`),
      );
  }
}

export async function handleButtonInteraction(
  interaction: ButtonInteraction,
): Promise<void> {
  try {
    globalRateLimiter.assertUserInteraction(interaction.user.id);
    if (!interaction.inGuild() || !interaction.guildId) {
      throw new Error('This action can only be used inside a Discord server.');
    }
  } catch (error) {
    await replyEphemeralError(interaction, error);
    return;
  }

  switch (interaction.customId) {
    case BUTTON_IDS.GET_KEY:
      await executeGetKey(interaction);
      break;
    case BUTTON_IDS.REDEEM:
    case 'btn_redeem':
      await interaction.showModal(buildRedeemModal());
      break;
    case BUTTON_IDS.GET_SCRIPT:
    case 'btn_get_script':
      await executeGetScript(interaction);
      break;
    case BUTTON_IDS.RESET_HWID:
    case 'btn_reset_hwid':
      await executeUserResetHwid(interaction);
      break;
    case BUTTON_IDS.MY_KEY:
    case 'btn_my_key':
      await executeMyKey(interaction);
      break;
    case BUTTON_IDS.QUICK_GUIDE:
      await executeHelp(interaction);
      break;
    case BUTTON_IDS.REFRESH_PANEL: {
      if (!(await requireServerOwner(interaction))) return;
      await interaction.deferUpdate();
      try {
        const context = await getActorGuildContext(interaction);
        const status = await zeroAuthClient.getPanelInfo(true, context);
        const getKeyUrl = resolveGetKeyUrl(status);
        await interaction.editReply({
          embeds: [buildControlPanelEmbed(status)],
          components: buildPanelComponents(getKeyUrl),
          attachments: [],
          files: [createAnimatedBannerAttachment()],
        });
      } catch (error) {
        await replyEphemeralError(interaction, error);
      }
      break;
    }
    case SETUP_IDS.BTN_SET_PROJECT_KEY: {
      if (!(await requireServerOwner(interaction))) return;
      await interaction.showModal(buildProjectKeyModal());
      break;
    }
    case SETUP_IDS.BTN_CLEAR_PROJECT_KEY: {
      if (!(await requireServerOwner(interaction))) return;
      await interaction.deferUpdate();
      try {
        const guild =
          interaction.guild ??
          (await interaction.client.guilds.fetch(interaction.guildId));
        const updated = await clearGuildProjectApiKey(guild.id, interaction.user.id);
        zeroAuthClient.invalidateStatusCache(guild.id);
        const panel = buildSetupRolesPanel({
          guildName: guild.name,
          settings: updated,
          notice: 'Cleared custom ZeroAuth Project API Key for this server.',
        });
        await interaction.editReply({
          embeds: [panel.embed],
          components: panel.components,
        });
      } catch (error) {
        await replyEphemeralError(interaction, error);
      }
      break;
    }
    case SETUP_IDS.BTN_AUTO_CREATE: {
      if (!(await requireServerOwner(interaction))) return;
      await interaction.deferUpdate();
      try {
        const guild =
          interaction.guild ??
          (await interaction.client.guilds.fetch(interaction.guildId));
        await guild.roles.fetch().catch(() => undefined);
        const buyerRole = await findOrCreateDefaultRole(
          guild,
          'ZeroAuth Member',
          EMBED_COLORS.PURPLE,
          'ZeroAuth /setup auto-create Member access role',
          ['ZeroAuth Buyer'],
        );
        const verifiedRole = await findOrCreateDefaultRole(
          guild,
          'ZeroAuth Verified',
          EMBED_COLORS.EMERALD,
          'ZeroAuth /setup auto-create Verified role',
        );
        const updated = await updateGuildRoleConfig(
          guild.id,
          { buyerRoleId: buyerRole.id, verifiedRoleId: verifiedRole.id },
          interaction.user.id,
        );
        void zeroAuthClient
          .syncGuild(guild)
          .catch(() => undefined);
        const panel = buildSetupRolesPanel({
          guildName: guild.name,
          settings: updated,
          notice: `Ready: <@&${buyerRole.id}> & <@&${verifiedRole.id}> configured.`,
        });
        await interaction.editReply({
          embeds: [panel.embed],
          components: panel.components,
        });
      } catch (error) {
        await replyEphemeralError(interaction, error);
      }
      break;
    }
    case SETUP_IDS.BTN_CLEAR: {
      if (!(await requireServerOwner(interaction))) return;
      await interaction.deferUpdate();
      try {
        const guild =
          interaction.guild ??
          (await interaction.client.guilds.fetch(interaction.guildId));
        const cleared = await clearGuildRoleConfig(guild.id, interaction.user.id);
        void zeroAuthClient
          .syncGuild(guild)
          .catch(() => undefined);
        const panel = buildSetupRolesPanel({
          guildName: guild.name,
          settings: cleared,
          notice: 'Cleared all saved role assignments for this server.',
        });
        await interaction.editReply({
          embeds: [panel.embed],
          components: panel.components,
        });
      } catch (error) {
        await replyEphemeralError(interaction, error);
      }
      break;
    }
    default:
      await replyEphemeralError(
        interaction,
        new Error('Unrecognized panel button interaction.'),
      );
  }
}

export async function handleRoleSelectMenu(
  interaction: RoleSelectMenuInteraction,
): Promise<void> {
  try {
    if (!interaction.inGuild() || !interaction.guildId) {
      throw new Error('Role selection can only be used inside a Discord server.');
    }
    globalRateLimiter.assertUserInteraction(interaction.user.id);
  } catch (error) {
    await replyEphemeralError(interaction, error);
    return;
  }

  if (!(await requireServerOwner(interaction))) return;
  await interaction.deferUpdate();

  try {
    const guild =
      interaction.guild ??
      (await interaction.client.guilds.fetch(interaction.guildId));
    const selectedRoles = Array.from(interaction.roles.values());
    const validIds = validateAssignableRoles(guild.id, selectedRoles);

    let updated: GuildRoleSettings;
    let notice: string;

    switch (interaction.customId) {
      case SETUP_IDS.SELECT_BUYER:
        updated = await updateGuildRoleConfig(
          guild.id,
          { buyerRoleId: validIds[0] ?? null },
          interaction.user.id,
        );
        notice = validIds[0]
          ? `Script User Role set to <@&${validIds[0]}>.`
          : 'Script User Role cleared.';
        break;
      case SETUP_IDS.SELECT_VERIFIED:
        updated = await updateGuildRoleConfig(
          guild.id,
          { verifiedRoleId: validIds[0] ?? null },
          interaction.user.id,
        );
        notice = validIds[0]
          ? `Verified Role set to <@&${validIds[0]}>.`
          : 'Verified Role cleared.';
        break;
      case SETUP_IDS.SELECT_KEYGEN:
        updated = await updateGuildRoleConfig(
          guild.id,
          { allowedKeyGenRoleIds: validIds },
          interaction.user.id,
        );
        notice =
          validIds.length > 0
            ? `Certified Staff Roles updated (${validIds.map((id) => `<@&${id}>`).join(', ')}).`
            : 'Certified Staff Roles cleared (Server Owner only).';
        break;
      default:
        throw new Error('Unrecognized role setup selector.');
    }

    void zeroAuthClient
      .syncGuild(guild)
      .catch(() => undefined);

    const panel = buildSetupRolesPanel({
      guildName: guild.name,
      settings: updated,
      notice,
    });
    await interaction.editReply({
      embeds: [panel.embed],
      components: panel.components,
    });
  } catch (error) {
    await replyEphemeralError(interaction, error);
  }
}

export async function handleModalSubmit(
  interaction: ModalSubmitInteraction,
): Promise<void> {
  try {
    if (!interaction.inGuild() || !interaction.guildId) {
      throw new Error('This modal can only be submitted inside a Discord server.');
    }
    globalRateLimiter.assertUserInteraction(interaction.user.id);
  } catch (error) {
    await replyEphemeralError(interaction, error);
    return;
  }

  if (interaction.customId === MODAL_IDS.REDEEM_KEY) {
    const key = interaction.fields.getTextInputValue(MODAL_IDS.REDEEM_KEY_INPUT);
    await executeRedeem(interaction, key);
    return;
  }

  if (interaction.customId === MODAL_IDS.SET_PROJECT_KEY) {
    if (!(await requireServerOwner(interaction))) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const guild =
        interaction.guild ??
        (await interaction.client.guilds.fetch(interaction.guildId));
      const context = await getActorGuildContext(interaction);
      const rawKey = interaction.fields.getTextInputValue(MODAL_IDS.SET_PROJECT_KEY_INPUT).trim();
      const status = await zeroAuthClient.getStatus(true, context, rawKey);
      await setGuildProjectApiKey(guild.id, rawKey, interaction.user.id);
      const updated = await updateGuildRoleConfig(
        guild.id,
        { ownerDiscordUserId: guild.ownerId },
        interaction.user.id,
      );
      zeroAuthClient.invalidateStatusCache(guild.id);
      await zeroAuthClient.syncGuild(guild, rawKey).catch(() => undefined);
      const hubName = status.project?.name || 'ZeroAuth Hub';
      const panel = buildSetupRolesPanel({
        guildName: guild.name,
        settings: updated,
        notice: `Project API Key verified (**${hubName}**) and saved encrypted (${updated.projectApiKeyHint}).`,
      });
      await interaction.editReply({
        embeds: [panel.embed],
        components: panel.components,
        files: [createAnimatedBannerAttachment()],
      });
    } catch (error) {
      await replyEphemeralError(interaction, error);
    }
    return;
  }

  await replyEphemeralError(
    interaction,
    new Error('Unrecognized modal submission.'),
  );
}
