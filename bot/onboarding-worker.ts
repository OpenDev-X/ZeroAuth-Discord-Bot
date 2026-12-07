import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  Events,
  type Client,
  type Guild,
} from 'discord.js';
import {
  getBotConfig,
  isValidSnowflake,
  redactSensitiveText,
} from './config';
import {
  ACCOUNT_ALREADY_REGISTERED_ERROR_MESSAGE,
  EMBED_COLORS,
  buildAccountAlreadyRegisteredEmbed,
  buildOtpDmEmbed,
} from './embeds';
import { recordKnownLicensedUser } from './expiry-worker';
import { getGuildRoleConfig } from './guild-settings';
import {
  getPairedAccountRecord,
  isDiscordAccountAlreadyRegistered,
  loadPairedAccounts,
  markDiscordAccountConnected,
} from './paired-accounts';
import { isAuthorizedGuildId, sanitizeSafeHttpsUrl } from './permissions';
import type { PendingOtpItem, PendingServerJoinItem } from './types';
import { zeroAuthClient } from './zeroauth-client';

let mainGuildDeletedReported = false;
const TASK_DEDUPE_TTL_MS = 5 * 60 * 1000;
const processedOtpIds = new Map<string, number>();
const processedJoinTaskIds = new Map<string, number>();

function claimTaskOnce(cache: Map<string, number>, id: string | undefined): boolean {
  if (!id) {
    return true;
  }
  const now = Date.now();
  if (cache.size > 1000) {
    for (const [key, expiresAt] of cache.entries()) {
      if (expiresAt <= now) {
        cache.delete(key);
      }
    }
  }
  const existingExpiry = cache.get(id);
  if (existingExpiry && existingExpiry > now) {
    return false;
  }
  cache.set(id, now + TASK_DEDUPE_TTL_MS);
  return true;
}

export function isUnknownGuildError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as {
    code?: unknown;
    status?: unknown;
    rawError?: { code?: unknown };
  };
  const errCode = candidate.code ?? candidate.rawError?.code;
  return errCode === 10004 || errCode === 50001 || candidate.status === 404;
}

export async function reportMainGuildFailure(reason: string): Promise<void> {
  if (mainGuildDeletedReported) {
    return;
  }
  mainGuildDeletedReported = true;

  try {
    const res = await zeroAuthClient.reportMainGuildDeleted(reason);
    console.warn(
      `[ZeroAuth Failover] Reported main guild unavailable (${reason}). Active slot: ${res.activeSlot ?? 'backup'}.`,
    );
  } catch (error) {
    // Allow retry on next cycle if ZeroAuth API failed temporarily
    mainGuildDeletedReported = false;
    const msg = error instanceof Error ? error.message : 'Failover report failed';
    console.error(`[ZeroAuth Failover] Failed to report main guild deletion: ${msg}`);
  }
}

async function checkDiscordAlreadyConnectedInGateway(
  discordUserId: string,
): Promise<boolean> {
  try {
    const lookup = await zeroAuthClient.lookupKey({ discordUserId }, 'worker');
    return Boolean(
      lookup?.discordLink?.discordUserId === discordUserId ||
        lookup?.key ||
        lookup?.linkedKey,
    );
  } catch {
    return false;
  }
}

async function processPendingOtp(
  client: Client,
  item: PendingOtpItem,
): Promise<void> {
  if (!claimTaskOnce(processedOtpIds, item.requestId)) {
    return;
  }
  if (!isValidSnowflake(item.discordUserId)) {
    await zeroAuthClient
      .confirmOtpDm({
        requestId: item.requestId,
        success: false,
        errorMessage: 'Invalid discordUserId snowflake format.',
      })
      .catch(() => undefined);
    return;
  }

  await loadPairedAccounts();

  const upstreamFlagged =
    item.alreadyRegistered === true ||
    item.alreadyConnected === true ||
    item.alreadyLinked === true ||
    item.errorCode === 'ZA_DISCORD_ALREADY_REGISTERED' ||
    item.errorCode === 'ZA_DISCORD_ALREADY_LINKED' ||
    item.errorCode === 'ZA_ACCOUNT_ALREADY_REGISTERED' ||
    item.errorCode === 'ZA_ALREADY_REGISTERED';

  let alreadyConnected =
    upstreamFlagged ||
    isDiscordAccountAlreadyRegistered(item.discordUserId, {
      emailPreview: item.emailPreview,
      accountId: item.accountId,
    });

  if (!alreadyConnected) {
    alreadyConnected = await checkDiscordAlreadyConnectedInGateway(item.discordUserId);
  }

  if (alreadyConnected) {
    await markDiscordAccountConnected({
      discordUserId: item.discordUserId,
      emailPreview: item.emailPreview,
      accountId: item.accountId,
      source: 'duplicate_blocked',
    });

    const existingRecord = getPairedAccountRecord(item.discordUserId);
    try {
      const user = await client.users.fetch(item.discordUserId);
      const errEmbed = buildAccountAlreadyRegisteredEmbed({
        emailPreview: existingRecord?.emailPreview || item.emailPreview,
        context: 'dm',
      });
      await user.send({ embeds: [errEmbed] });
    } catch (dmErr) {
      const dmReason = redactSensitiveText(
        dmErr instanceof Error ? dmErr.message : 'DMs closed',
      );
      console.warn(
        `[ZeroAuth Onboarding] Could not DM already-registered notice to ${item.discordUserId}: ${dmReason}`,
      );
    }

    await zeroAuthClient
      .confirmOtpDm({
        requestId: item.requestId,
        discordUserId: item.discordUserId,
        success: false,
        errorCode: 'ZA_DISCORD_ALREADY_REGISTERED',
        errorMessage:
          item.errorMessage?.trim() || ACCOUNT_ALREADY_REGISTERED_ERROR_MESSAGE,
      })
      .catch((confirmErr) => {
        const msg = redactSensitiveText(
          confirmErr instanceof Error ? confirmErr.message : 'Confirm failed',
        );
        console.error(`[ZeroAuth Onboarding] confirm_otp_dm error: ${msg}`);
      });
    return;
  }

  try {
    const user = await client.users.fetch(item.discordUserId);
    const { embed, components } = buildOtpDmEmbed(item);
    await user.send({ embeds: [embed], components });

    await zeroAuthClient.confirmOtpDm({
      requestId: item.requestId,
      discordUserId: item.discordUserId,
      success: true,
    });
  } catch (error) {
    const reason = redactSensitiveText(
      error instanceof Error
        ? error.message
        : 'Unable to deliver OTP via Discord DM (DMs may be closed).',
    );
    console.warn(
      `[ZeroAuth Onboarding] OTP DM failed for user ${item.discordUserId}: ${reason}`,
    );

    await zeroAuthClient
      .confirmOtpDm({
        requestId: item.requestId,
        discordUserId: item.discordUserId,
        success: false,
        errorMessage: reason,
      })
      .catch((confirmErr) => {
        const msg = redactSensitiveText(
          confirmErr instanceof Error ? confirmErr.message : 'Confirm failed',
        );
        console.error(`[ZeroAuth Onboarding] confirm_otp_dm error: ${msg}`);
      });
  }
}

async function processPendingServerJoin(
  client: Client,
  task: PendingServerJoinItem,
): Promise<void> {
  if (!claimTaskOnce(processedJoinTaskIds, task.taskId)) {
    return;
  }
  const config = getBotConfig();
  const targetGuildId =
    task.guildId ||
    (task.targetSlot === 'backup' ? config.backupGuildId : config.mainGuildId);

  if (!isValidSnowflake(task.discordUserId)) {
    await zeroAuthClient
      .confirmOtpDm({
        taskId: task.taskId,
        success: false,
        errorMessage: 'Invalid discordUserId snowflake in onboarding task.',
      })
      .catch(() => undefined);
    return;
  }

  if (!targetGuildId || !isValidSnowflake(targetGuildId) || !isAuthorizedGuildId(targetGuildId)) {
    await zeroAuthClient
      .confirmOtpDm({
        taskId: task.taskId,
        success: false,
        errorMessage: 'Target guildId is missing, invalid, or not an authorized server.',
      })
      .catch(() => undefined);
    return;
  }

  const guildRoles = getGuildRoleConfig(targetGuildId);
  const candidateRole =
    task.roleId ||
    task.verifiedRoleId ||
    guildRoles.verifiedRoleId ||
    guildRoles.buyerRoleId;
  const roleToAssign = isValidSnowflake(candidateRole) ? candidateRole : undefined;
  const isBackup = task.targetSlot === 'backup' || Boolean(task.isFailover);

  let guild: Guild | null = null;
  try {
    guild = await client.guilds.fetch(targetGuildId);
  } catch (error) {
    if (isUnknownGuildError(error) && targetGuildId === config.mainGuildId) {
      await reportMainGuildFailure(
        'Main server deleted or inaccessible during onboarding join (10004 Unknown Guild)',
      );
    }

    const msg =
      error instanceof Error ? error.message : 'Target guild is inaccessible.';
    await zeroAuthClient
      .confirmOtpDm({
        taskId: task.taskId,
        success: false,
        errorMessage: msg,
      })
      .catch(() => undefined);
    return;
  }

  const guildName = task.guildName?.trim() || guild.name;

  try {
    let member = await guild.members.fetch(task.discordUserId).catch((err) => {
      if (isUnknownGuildError(err) && guild.id === config.mainGuildId) {
        void reportMainGuildFailure('Main server deleted during member lookup (10004)');
      }
      return null;
    });

    if (!member && task.accessToken) {
      try {
        member = await guild.members.add(task.discordUserId, {
          accessToken: task.accessToken,
          ...(roleToAssign ? { roles: [roleToAssign] } : {}),
        });
      } catch (addErr) {
        if (isUnknownGuildError(addErr) && guild.id === config.mainGuildId) {
          await reportMainGuildFailure('Main server deleted during member add (10004)');
        }
      }
    }

    if (member) {
      if (roleToAssign && !member.roles.cache.has(roleToAssign)) {
        await member.roles
          .add(roleToAssign, 'ZeroAuth OTP onboarding verified')
          .catch(() => undefined);
      }

      const welcomeEmbed = new EmbedBuilder()
        .setColor(isBackup ? EMBED_COLORS.AMBER : EMBED_COLORS.ROYAL_PURPLE)
        .setTitle(`✅ Verified in ${guildName}`)
        .setDescription(
          isBackup
            ? `Your ZeroAuth verification is complete and you are verified in our Backup Server (**${guildName}**).`
            : `Your ZeroAuth verification is complete and you are verified in **${guildName}**.`,
        )
        .setTimestamp();

      await member.user.send({ embeds: [welcomeEmbed] }).catch(() => undefined);

      recordKnownLicensedUser(task.discordUserId);
      await markDiscordAccountConnected({
        discordUserId: task.discordUserId,
        source: 'onboarding_join',
      });
      await zeroAuthClient.confirmOtpDm({
        taskId: task.taskId,
        discordUserId: task.discordUserId,
        success: true,
      });
      return;
    }

    // User not yet in server: DM inviteUrl so they can join
    const safeInviteUrl = sanitizeSafeHttpsUrl(task.inviteUrl);
    if (!safeInviteUrl) {
      throw new Error('User is not in the server and no valid HTTPS inviteUrl was provided.');
    }

    const user = await client.users.fetch(task.discordUserId);
    const safeGuildName = guildName.replace(/[\[\]()\r\n]/g, '');
    const joinEmbed = new EmbedBuilder()
      .setColor(isBackup ? EMBED_COLORS.AMBER : EMBED_COLORS.PURPLE)
      .setTitle(`🎟️ Join ${safeGuildName}`)
      .setDescription(
        isBackup
          ? `Your ZeroAuth OTP is verified! You are being routed to our **Backup Server** (**${safeGuildName}**). Join via the invite below to receive your verified access.`
          : `Your ZeroAuth OTP is verified! Join **${safeGuildName}** via the invite below to complete onboarding.`,
      )
      .setTimestamp();

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setLabel(`Join ${safeGuildName}`.slice(0, 80))
        .setStyle(ButtonStyle.Link)
        .setURL(safeInviteUrl),
    );

    await user.send({ embeds: [joinEmbed], components: [row] });

    recordKnownLicensedUser(task.discordUserId);
    await markDiscordAccountConnected({
      discordUserId: task.discordUserId,
      source: 'onboarding_invite',
    });
    await zeroAuthClient.confirmOtpDm({
      taskId: task.taskId,
      discordUserId: task.discordUserId,
      success: true,
    });
  } catch (error) {
    const reason = redactSensitiveText(
      error instanceof Error
        ? error.message
        : 'Failed to onboard member or send server invite DM.',
    );
    console.warn(
      `[ZeroAuth Onboarding] Server join task failed for user ${task.discordUserId}: ${reason}`,
    );

    await zeroAuthClient
      .confirmOtpDm({
        taskId: task.taskId,
        success: false,
        errorMessage: reason,
      })
      .catch(() => undefined);
  }
}

export async function probeMainGuildHealth(client: Client): Promise<void> {
  const { mainGuildId } = getBotConfig();
  if (!mainGuildId) {
    return;
  }

  try {
    const guild = await client.guilds.fetch(mainGuildId);
    if (guild.available) {
      mainGuildDeletedReported = false;
    }
  } catch (error) {
    if (isUnknownGuildError(error)) {
      await reportMainGuildFailure(
        'Main server deleted or bot removed (10004 Unknown Guild)',
      );
    }
  }
}

let triggerPollHook: (() => void) | null = null;

export function triggerImmediateOnboardingPoll(): void {
  triggerPollHook?.();
}

export function startOnboardingWorker(client: Client): () => void {
  const { mainGuildId, otpPollIntervalMs } = getBotConfig();
  let stopped = false;
  let running = false;
  let timer: NodeJS.Timeout | null = null;
  let healthTimer: NodeJS.Timeout | null = null;

  const onGuildDelete = (guild: Guild) => {
    if (mainGuildId && guild.id === mainGuildId && guild.available !== false) {
      void reportMainGuildFailure('Main server deleted or bot removed (guildDelete)');
    }
  };

  client.on(Events.GuildDelete, onGuildDelete);

  const tick = async () => {
    if (stopped || running) {
      return;
    }
    running = true;

    try {
      const response = await zeroAuthClient.fetchPendingOtps(20);

      for (const otp of response.pendingOtps ?? []) {
        if (stopped) break;
        await processPendingOtp(client, otp);
      }

      for (const joinTask of response.pendingServerJoins ?? []) {
        if (stopped) break;
        await processPendingServerJoin(client, joinTask);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Worker poll failed';
      console.warn(`[ZeroAuth Onboarding] Poll tick error: ${msg}`);
    } finally {
      running = false;
      if (!stopped) {
        if (timer) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {
          void tick();
        }, otpPollIntervalMs);
      }
    }
  };

  triggerPollHook = () => {
    if (stopped || running) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    void tick();
  };

  void probeMainGuildHealth(client);
  healthTimer = setInterval(() => {
    if (!stopped) {
      void probeMainGuildHealth(client);
    }
  }, 30_000);
  timer = setTimeout(() => {
    void tick();
  }, 1_500);

  return () => {
    stopped = true;
    triggerPollHook = null;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
    client.off(Events.GuildDelete, onGuildDelete);
  };
}
