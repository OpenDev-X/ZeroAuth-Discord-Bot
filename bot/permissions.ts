import {
  GuildMember,
  GuildMemberRoleManager,
  type Guild,
  type Interaction,
} from 'discord.js';
import { getHomeGuildIds, getPersonalServerGuildIds } from './config';
import { getGuildRoleConfig } from './guild-settings';
import type { ActorGuildContext } from './types';
import { ZeroAuthApiError } from './zeroauth-client';

export function isHomeGuildId(guildId: string | null | undefined): boolean {
  if (!guildId) {
    return false;
  }
  const { all } = getHomeGuildIds();
  if (all.length === 0) {
    return true;
  }
  return all.includes(guildId);
}

export function isPersonalServerGuildId(guildId: string | null | undefined): boolean {
  if (!guildId) {
    return false;
  }
  return getPersonalServerGuildIds().all.includes(guildId);
}

// Alias preserved for onboarding worker guild checks
export const isAuthorizedGuildId = isHomeGuildId;

export function assertHomeGuild(interaction: Interaction): void {
  if (!interaction.inGuild() || !interaction.guildId) {
    throw new ZeroAuthApiError({
      message: 'This command must be run inside the official ZeroAuth hub server.',
      status: 403,
      code: 'ZA_WRONG_GUILD',
    });
  }

  if (!isHomeGuildId(interaction.guildId)) {
    throw new ZeroAuthApiError({
      message:
        'This server-management command only works in the official hub server. External servers can only use self-service user commands (`/redeem`, `/getscript`, `/resethwid`, `/mykey`, `/getkey`, `/help`).',
      status: 403,
      code: 'ZA_WRONG_GUILD',
    });
  }
}

export function sanitizeSafeHttpsUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    const isLocal =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function getActorGuildContext(
  interaction: Interaction,
): Promise<ActorGuildContext> {
  if (!interaction.inGuild() || !interaction.guildId) {
    throw new Error('This command can only be used inside a Discord server.');
  }

  const guild =
    interaction.guild ??
    (await interaction.client.guilds.fetch(interaction.guildId));

  return {
    actorDiscordId: interaction.user.id,
    callerDiscordId: interaction.user.id,
    guildId: guild.id,
    guildOwnerId: guild.ownerId,
    ownerDiscordUserId: guild.ownerId,
    guildName: guild.name,
    guildIconUrl: guild.iconURL({ size: 128 }) || '',
  };
}

export async function isServerOwnerInteraction(
  interaction: Interaction,
): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) {
    return false;
  }

  const guild =
    interaction.guild ??
    (await interaction.client.guilds.fetch(interaction.guildId).catch(() => null));

  if (!guild) {
    return false;
  }

  return interaction.user.id === guild.ownerId;
}

export async function isCertifiedOrOwnerInteraction(
  interaction: Interaction,
): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) {
    return false;
  }

  if (await isServerOwnerInteraction(interaction)) {
    return true;
  }

  const { allowedKeyGenRoleIds } = getGuildRoleConfig(interaction.guildId);
  if (allowedKeyGenRoleIds.length === 0) {
    return false;
  }

  const member = interaction.member;
  if (!member) {
    return false;
  }

  if (member instanceof GuildMember) {
    return allowedKeyGenRoleIds.some((roleId) => member.roles.cache.has(roleId));
  }

  const roles = member.roles;
  if (roles instanceof GuildMemberRoleManager) {
    return allowedKeyGenRoleIds.some((roleId) => roles.cache.has(roleId));
  }

  if (Array.isArray(roles)) {
    return allowedKeyGenRoleIds.some((roleId) => roles.includes(roleId));
  }

  return false;
}

export const isKeyGenAuthorized = isCertifiedOrOwnerInteraction;

export interface RoleAssignmentResult {
  assigned: boolean;
  alreadyHadRole?: boolean;
  assignedRoleIds?: string[];
  note?: string;
}

export async function assignBuyerRoleToMember(
  guild: Guild,
  userId: string,
): Promise<RoleAssignmentResult> {
  const { buyerRoleId, verifiedRoleId } = getGuildRoleConfig(guild.id);
  const roleIdsToAssign = Array.from(
    new Set([buyerRoleId, verifiedRoleId].filter((id): id is string => Boolean(id))),
  );

  if (roleIdsToAssign.length === 0) {
    return {
      assigned: false,
      note: 'No buyer or verified role configured yet. Server Owner can configure roles with `/setup`.',
    };
  }

  try {
    const member = await guild.members.fetch(userId);
    const missingRoles = roleIdsToAssign.filter((id) => !member.roles.cache.has(id));
    if (missingRoles.length === 0) {
      return {
        assigned: true,
        alreadyHadRole: true,
        assignedRoleIds: roleIdsToAssign,
      };
    }

    await member.roles.add(missingRoles, 'ZeroAuth license granted');
    return {
      assigned: true,
      alreadyHadRole: false,
      assignedRoleIds: roleIdsToAssign,
    };
  } catch {
    return {
      assigned: false,
      note: 'Key linked, but the bot lacks Manage Roles permission or role hierarchy to assign the configured role(s).',
    };
  }
}

export async function assignBuyerRole(
  interaction: Interaction,
): Promise<RoleAssignmentResult> {
  if (!interaction.inGuild() || !interaction.guild) {
    return { assigned: false, note: 'Role assignment is only available inside a server.' };
  }
  return assignBuyerRoleToMember(interaction.guild, interaction.user.id);
}

export function normalizeLicenseKey(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) {
    throw new Error('Please provide a valid license key.');
  }
  if (cleaned.length < 4 || cleaned.length > 128) {
    throw new Error('License key length must be between 4 and 128 characters.');
  }
  if (/[\r\n\t\s]/.test(cleaned)) {
    throw new Error('License key cannot contain spaces or line breaks.');
  }
  return cleaned;
}

export function normalizeScriptId(raw: string | null | undefined): string | undefined {
  const cleaned = raw?.trim();
  if (!cleaned) {
    return undefined;
  }
  if (cleaned.length > 64 || /[\r\n\s]/.test(cleaned)) {
    throw new Error('Script ID contains invalid characters.');
  }
  return cleaned;
}

export function normalizePairCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned) {
    throw new Error('Please provide your ZeroAuth pairing code (for example `ZA-XXXXXX`).');
  }
  if (!/^[A-Z0-9][A-Z0-9_-]{3,63}$/.test(cleaned)) {
    throw new Error(
      'Invalid pairing code format. Copy the exact code from ZeroAuth (for example `ZA-XXXXXX`).',
    );
  }
  return cleaned;
}

export function maskLicenseKey(key: string | null | undefined): string {
  if (!key) {
    return 'N/A';
  }
  const trimmed = key.trim();
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 6)}••••${trimmed.slice(-4)}`;
}
