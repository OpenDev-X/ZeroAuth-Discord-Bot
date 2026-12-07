import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type TextChannel,
} from 'discord.js';
import {
  ANIMATED_BANNER_ATTACHMENT_URL,
  ANIMATED_ORB_ATTACHMENT_URL,
} from './animated-banner';
import {
  EMBED_COLORS,
  buildAnimatedCommandStageEmbed,
  createAnimatedBannerAttachment,
  createAnimatedOrbAttachment,
} from './embeds';
import { redactSensitiveText } from './config';
import { resolveTextChannel } from './official-systems';
import { getOfficialSystemsConfig } from './official-systems';

export interface WeaoExecutorRecord {
  title?: string;
  version?: string;
  updatedDate?: string;
  updateStatus?: boolean; // true = updated for current Roblox version
  detected?: boolean;
  free?: boolean;
  keysystem?: boolean;
  cost?: string;
  platform?: string;
  extype?: string;
  uncPercentage?: number;
  suncPercentage?: number;
  decompiler?: boolean;
  multiInject?: boolean;
  websitelink?: string;
  discordlink?: string;
  purchaselink?: string;
}

export interface ScriptBloxRecord {
  title?: string;
  slug?: string;
  game?: { name?: string; imageUrl?: string };
  verified?: boolean;
  key?: boolean;
  isUniversal?: boolean;
  isPatched?: boolean;
  views?: number;
  script?: string;
  createdAt?: string;
}

export async function fetchExecutorsFromWeao(): Promise<WeaoExecutorRecord[]> {
  try {
    const res = await fetch('https://www.executors.online/api/executors', {
      headers: { 'User-Agent': 'ZeroAuth-Bot/2.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`WEAO API responded with status ${res.status}`);
    }
    const data = (await res.json()) as WeaoExecutorRecord[];
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.warn(`[WEAO] Failed to fetch executors: ${redactSensitiveText(error instanceof Error ? error.message : 'Unknown error')}`);
    return [];
  }
}

export async function fetchScriptBlox(query?: string, page = 1): Promise<{ totalPages: number; scripts: ScriptBloxRecord[] }> {
  try {
    const url = new URL('https://www.executors.online/api/scripts');
    if (query) url.searchParams.set('q', query);
    url.searchParams.set('page', String(page));
    url.searchParams.set('max', '10');

    const res = await fetch(url.toString(), {
      headers: { 'User-Agent': 'ZeroAuth-Bot/2.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`ScriptBlox API responded with status ${res.status}`);
    }
    const data = (await res.json()) as { result?: { totalPages?: number; scripts?: ScriptBloxRecord[] } };
    return {
      totalPages: data.result?.totalPages ?? 1,
      scripts: Array.isArray(data.result?.scripts) ? data.result.scripts : [],
    };
  } catch (error) {
    console.warn(`[ScriptBlox] Failed to fetch scripts: ${redactSensitiveText(error instanceof Error ? error.message : 'Unknown error')}`);
    return { totalPages: 1, scripts: [] };
  }
}

export async function executeExecutorsSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: '⚡ Fetching Live Executor Status (WEAO)...',
            subtitle: 'Querying live Roblox executor updates, UNC percentages & detection states...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const executors = await fetchExecutorsFromWeao();
    if (executors.length === 0) {
      throw new Error('Unable to fetch live executor status from executors.online right now.');
    }

    const working = executors.filter((e) => e.updateStatus === true);
    const lines = executors.slice(0, 12).map((e) => {
      const updated = e.updateStatus ? '🟢 Updated' : '🔴 Patched';
      const detected = e.detected ? ' ⚠️ *[Detected]*' : ' ✅ *[Safe]*';
      const type = e.free ? '🆓 Free' : `💰 ${e.cost || 'Paid'}`;
      const unc = typeof e.uncPercentage === 'number' ? ` · UNC: \`${e.uncPercentage}%\`` : '';
      const ver = e.version ? ` \`v${e.version}\`` : '';
      const platform = e.platform ? ` [\`${e.platform}\`]` : '';
      return `• **${e.title || 'Executor'}**${ver}${platform} — ${updated}${detected} (${type})${unc}`;
    });

    const embed = new EmbedBuilder()
      .setColor(EMBED_COLORS.PURPLE)
      .setAuthor({ name: 'ZEROAUTH COMMUNITY • LIVE EXECUTOR STATUS (WEAO)' })
      .setTitle(`⚡ Roblox Executor Status Matrix (${working.length}/${executors.length} Working)`)
      .setDescription(lines.join('\n') || 'No executors reported.')
      .addFields({
        name: '📌 Powered By',
        value: 'Data provided by [WhatExpsAre.Online](https://www.executors.online) API. Cached & updated in real-time.',
        inline: false,
      })
      .setImage(ANIMATED_BANNER_ATTACHMENT_URL)
      .setFooter({ text: 'ZeroAuth Community Bot • Powered by WEAO & ScriptBlox' })
      .setTimestamp();

    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedBannerAttachment()],
    });
  } catch (error) {
    const msg = redactSensitiveText(error instanceof Error ? error.message : 'Failed to fetch executors.');
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Executor Status Unavailable')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}

export async function executeSearchScriptsSlashCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const query = interaction.options.getString('query', true);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await interaction
      .editReply({
        embeds: [
          buildAnimatedCommandStageEmbed({
            title: `🔍 Searching ScriptBlox for "${query}"...`,
            subtitle: 'Querying public ScriptBlox community library...',
            step: 1,
          }),
        ],
        files: [createAnimatedOrbAttachment()],
      })
      .catch(() => undefined);

    const { scripts } = await fetchScriptBlox(query);
    if (scripts.length === 0) {
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(EMBED_COLORS.AMBER)
            .setTitle(`🔍 No Scripts Found for "${query}"`)
            .setDescription('Try searching with a different game name or keyword.')
            .setTimestamp(),
        ],
        files: [],
      });
      return;
    }

    const lines = scripts.slice(0, 8).map((s) => {
      const verified = s.verified ? ' ✅ **[Verified]**' : '';
      const keySys = s.key ? ' 🔑 *[Key System]*' : ' ⚡ *[Keyless]*';
      const game = s.game?.name ? ` in *${s.game.name}*` : '';
      const views = typeof s.views === 'number' ? ` · 👁️ \`${s.views.toLocaleString()}\`` : '';
      return `• **${s.title || 'Script'}**${game}${verified}${keySys}${views}\n  \`loadstring(game:HttpGet('${s.slug ? `https://scriptblox.com/raw/${s.slug}` : ''}'))()\`\n`;
    });

    const embed = new EmbedBuilder()
      .setColor(EMBED_COLORS.PURPLE)
      .setAuthor({ name: 'ZEROAUTH COMMUNITY • SCRIPTBLOX SEARCH' })
      .setTitle(`🔍 Script Search: "${query}"`)
      .setDescription(lines.join('\n').slice(0, 3900))
      .addFields({
        name: '📌 Powered By',
        value: 'Powered by [ScriptBlox](https://scriptblox.com) via executors.online API.',
        inline: false,
      })
      .setThumbnail(ANIMATED_ORB_ATTACHMENT_URL)
      .setFooter({ text: 'ZeroAuth Community Bot • ScriptBlox Search' })
      .setTimestamp();

    await interaction.editReply({
      embeds: [embed],
      files: [createAnimatedOrbAttachment()],
    });
  } catch (error) {
    const msg = redactSensitiveText(error instanceof Error ? error.message : 'Search failed.');
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(EMBED_COLORS.CRIMSON)
          .setTitle('⚠️ Script Search Failed')
          .setDescription(msg)
          .setTimestamp(),
      ],
      files: [],
    });
  }
}
