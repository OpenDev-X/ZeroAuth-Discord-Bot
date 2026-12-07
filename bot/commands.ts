import {
  ApplicationIntegrationType,
  ChannelType,
  InteractionContextType,
  SlashCommandBuilder,
} from 'discord.js';

export const verifySlashCommand = new SlashCommandBuilder()
  .setName('verify')
  .setDescription('Pair your Discord account with ZeroAuth and receive your 6-digit OTP via DM')
  .setIntegrationTypes(
    ApplicationIntegrationType.GuildInstall,
    ApplicationIntegrationType.UserInstall,
  )
  .setContexts(
    InteractionContextType.Guild,
    InteractionContextType.BotDM,
    InteractionContextType.PrivateChannel,
  )
  .addStringOption((opt) =>
    opt
      .setName('pair_code')
      .setDescription('Your one-time ZeroAuth pairing code (e.g. ZA-JTYW4X)')
      .setRequired(true)
      .setMinLength(4)
      .setMaxLength(64),
  )
  .toJSON();

const guildUserSlashCommands = [
  new SlashCommandBuilder()
    .setName('redeem')
    .setDescription('Redeem a ZeroAuth license key and link it to your Discord account')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('key')
        .setDescription('Your ZeroAuth license key')
        .setRequired(true)
        .setMinLength(4)
        .setMaxLength(128),
    ),

  new SlashCommandBuilder()
    .setName('getscript')
    .setDescription('Get your personalized 1-line Roblox loadstring loader')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('script_id')
        .setDescription('Optional script ID if the hub hosts multiple scripts')
        .setRequired(false)
        .setMaxLength(64),
    ),

  new SlashCommandBuilder()
    .setName('resethwid')
    .setDescription('Reset your bound HWID devices within project cooldown rules')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('getkey')
    .setDescription('Open the ZeroAuth Get-Key checkpoint portal for this hub')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('mykey')
    .setDescription('Inspect your linked ZeroAuth key expiration and device quota')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('help')
    .setDescription('List available ZeroAuth commands and usage details')
    .setDMPermission(false),
].map((cmd) => cmd.toJSON());

export const userSlashCommands = [verifySlashCommand, ...guildUserSlashCommands];

export const serverOnlySlashCommands = [
  new SlashCommandBuilder()
    .setName('panel')
    .setDescription('[Server Owner Only] Post or refresh the interactive ZeroAuth control panel')
    .setDMPermission(false)
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Target text channel (defaults to configured panel_channel or current channel)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false),
    ),

  new SlashCommandBuilder()
    .setName('genkey')
    .setDescription('[Server Owner Only] Mint ZeroAuth license key(s)')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('type')
        .setDescription('License key type (default: timed)')
        .setRequired(false)
        .addChoices(
          { name: 'Permanent', value: 'permanent' },
          { name: 'Timed', value: 'timed' },
          { name: 'Subscription', value: 'subscription' },
        ),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('count')
        .setDescription('Number of keys to mint (1-10, default: 1)')
        .setMinValue(1)
        .setMaxValue(10)
        .setRequired(false),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('duration_days')
        .setDescription('Optional duration in days (default: 30 if hours not set)')
        .setMinValue(1)
        .setMaxValue(3650)
        .setRequired(false),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('max_devices')
        .setDescription('Maximum HWID devices allowed per key (1-25)')
        .setMinValue(1)
        .setMaxValue(25)
        .setRequired(false),
    )
    .addUserOption((opt) =>
      opt
        .setName('user')
        .setDescription('Optional Discord user to bind the key and grant buyer_role')
        .setRequired(false),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('hours')
        .setDescription('Optional duration in hours (for timed/subscription keys)')
        .setMinValue(1)
        .setMaxValue(87600)
        .setRequired(false),
    )
    .addStringOption((opt) =>
      opt
        .setName('prefix')
        .setDescription('Key prefix (default: ZA)')
        .setMinLength(1)
        .setMaxLength(16)
        .setRequired(false),
    )
    .addBooleanOption((opt) =>
      opt
        .setName('dm_user')
        .setDescription('DM the minted key and /redeem instructions to user')
        .setRequired(false),
    ),

  new SlashCommandBuilder()
    .setName('revoke')
    .setDescription('[Server Owner Only] Immediately revoke a license key (ZA_KEY_REVOKED)')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('key')
        .setDescription('Exact license key to revoke')
        .setRequired(true)
        .setMinLength(4)
        .setMaxLength(128),
    ),

  new SlashCommandBuilder()
    .setName('lookup')
    .setDescription('[Server Owner Only] Inspect any license key or Discord user and HWID bindings')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('key')
        .setDescription('License key to inspect')
        .setRequired(false),
    )
    .addUserOption((opt) =>
      opt
        .setName('user')
        .setDescription('Discord user to inspect')
        .setRequired(false),
    ),

  new SlashCommandBuilder()
    .setName('adminresethwid')
    .setDescription('[Server Owner Only] Reset HWID bindings bypassing cooldowns')
    .setDMPermission(false)
    .addUserOption((opt) =>
      opt
        .setName('user')
        .setDescription('Discord user whose HWID should be cleared')
        .setRequired(false),
    )
    .addStringOption((opt) =>
      opt
        .setName('key')
        .setDescription('License key whose HWID should be cleared')
        .setRequired(false),
    ),

  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('[Server Owner Only] Configure ZeroAuth buyer role, panel channel & verified roles')
    .setDMPermission(false)
    .addRoleOption((opt) =>
      opt
        .setName('buyer_role')
        .setDescription('Buyer role assigned when a member redeems or receives a license key')
        .setRequired(false),
    )
    .addChannelOption((opt) =>
      opt
        .setName('panel_channel')
        .setDescription('Default text channel where /panel posts the interactive hub embed')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false),
    )
    .addRoleOption((opt) =>
      opt
        .setName('verified_role')
        .setDescription('Optional verified role assigned on redemption')
        .setRequired(false),
    )
    .addBooleanOption((opt) =>
      opt
        .setName('auto_create')
        .setDescription('Automatically create & bind default ZeroAuth Member and Verified roles')
        .setRequired(false),
    ),

  new SlashCommandBuilder()
    .setName('botstatus')
    .setDescription('[Server Owner Only] Fetch live ZeroAuth metrics, uptime, and API health')
    .setDMPermission(false),
].map((cmd) => cmd.toJSON());

// =============================================================================
// MAIN-SERVER-ONLY SPECIALIST BOT SLASH COMMANDS (GUILD-SCOPED TO HOME SERVER)
// =============================================================================

export const supportBotSlashCommands = [
  new SlashCommandBuilder()
    .setName('buildserver')
    .setDescription('[Owner Only] Build Official ZeroAuth server: Welcome, Rules & Roles, Website Links, Verify & Tickets')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('officialsetup')
    .setDescription('[Owner Only] Alias for /buildserver — provision Official ZeroAuth server channels & panels')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('audit')
    .setDescription('[Owner / Staff] View live system audit of channels, roles, tickets & setups')
    .setDMPermission(false)
    .addIntegerOption((opt) =>
      opt
        .setName('limit')
        .setDescription('Number of recent audit events to fetch (1-10, default 5)')
        .setMinValue(1)
        .setMaxValue(10)
        .setRequired(false),
    ),

  new SlashCommandBuilder()
    .setName('botstatus')
    .setDescription('[Owner / Staff] Fetch live ZeroAuth metrics, uptime, API health, and failover status')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('[Staff / Members] Support ticket actions & controls')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('panel')
        .setDescription('[Staff Only] Deploy or refresh the interactive ticket launcher panel')
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('Optional text channel override (defaults to current)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('claim').setDescription('Claim the current support ticket'),
    )
    .addSubcommand((sub) =>
      sub.setName('close').setDescription('Close and archive the current support ticket'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Add a member to the current support ticket')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('User to add').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Remove a member from the current support ticket')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('User to remove').setRequired(true),
        ),
    ),

  new SlashCommandBuilder()
    .setName('welcomepanel')
    .setDescription('[Owner / Staff] Refresh Welcome Lounge, Rules & Ping-Roles, Website Links & Verify portals')
    .setDMPermission(false),
].map((cmd) => cmd.toJSON());

export const securityBotSlashCommands = [
  new SlashCommandBuilder()
    .setName('mod')
    .setDescription('[Owner / Staff] Moderation, warnings, purge, and channel lockdown tools')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('warn')
        .setDescription('Issue a logged warning to a member')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Member to warn').setRequired(true),
        )
        .addStringOption((opt) =>
          opt.setName('reason').setDescription('Warning reason').setRequired(true).setMaxLength(400),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('warnings')
        .setDescription('View warning history for a member')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Member to inspect').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('clearwarns')
        .setDescription('Clear all recorded warnings for a member')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Member to clear').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('timeout')
        .setDescription('Timeout a member (e.g. 10m, 1h, 1d)')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Member to timeout').setRequired(true),
        )
        .addStringOption((opt) =>
          opt.setName('duration').setDescription('Duration (e.g. 10m, 2h, 1d)').setRequired(true),
        )
        .addStringOption((opt) =>
          opt.setName('reason').setDescription('Reason for timeout').setRequired(false).setMaxLength(400),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('kick')
        .setDescription('Kick a member from the server')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Member to kick').setRequired(true),
        )
        .addStringOption((opt) =>
          opt.setName('reason').setDescription('Reason for kick').setRequired(false).setMaxLength(400),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('ban')
        .setDescription('Ban a user from the server')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('User to ban').setRequired(true),
        )
        .addStringOption((opt) =>
          opt.setName('reason').setDescription('Reason for ban').setRequired(false).setMaxLength(400),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('unban')
        .setDescription('Unban a user by Discord ID')
        .addStringOption((opt) =>
          opt.setName('user_id').setDescription('Discord user ID to unban').setRequired(true),
        )
        .addStringOption((opt) =>
          opt.setName('reason').setDescription('Reason for unban').setRequired(false).setMaxLength(400),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('purge')
        .setDescription('Bulk-delete 1 to 100 recent messages in this channel')
        .addIntegerOption((opt) =>
          opt.setName('count').setDescription('Number of messages (1-100)').setMinValue(1).setMaxValue(100).setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('lock')
        .setDescription('Lock the current channel for @everyone')
        .addStringOption((opt) =>
          opt.setName('reason').setDescription('Lockdown reason').setRequired(false).setMaxLength(300),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('unlock').setDescription('Unlock the current channel for @everyone'),
    ),

  new SlashCommandBuilder()
    .setName('antinuke')
    .setDescription('[Owner / Staff] Anti-Nuke auto-defense, pre-nuke snapshots & server recovery')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('status')
        .setDescription('View Anti-Nuke protection status, clean snapshot history, and incidents'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('snapshot')
        .setDescription('Save a fresh clean pre-nuke snapshot of roles, channels & permissions now'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('restore')
        .setDescription('[Owner Only] Restore server roles, categories, channels & settings from a clean snapshot')
        .addStringOption((opt) =>
          opt
            .setName('snapshot_id')
            .setDescription('Optional specific snapshot ID (defaults to latest clean snapshot)')
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('toggle')
        .setDescription('[Owner Only] Enable or pause autonomous Anti-Nuke defense & auto-restore')
        .addBooleanOption((opt) =>
          opt.setName('enabled').setDescription('Enable Anti-Nuke defense').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('mode')
        .setDescription('[Owner Only] Choose how detected nukers are neutralized')
        .addStringOption((opt) =>
          opt
            .setName('punish_mode')
            .setDescription('Punishment mode')
            .setRequired(true)
            .addChoices(
              { name: 'Strip Roles + Ban Nuker (Recommended)', value: 'ban' },
              { name: 'Strip Roles + Quarantine / Timeout', value: 'quarantine' },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('whitelist')
        .setDescription('[Owner Only] Manage trusted admins/bots exempt from Anti-Nuke triggers')
        .addStringOption((opt) =>
          opt
            .setName('action')
            .setDescription('Whitelist action')
            .setRequired(true)
            .addChoices(
              { name: 'Add Trusted User/Bot', value: 'add' },
              { name: 'Remove User/Bot', value: 'remove' },
              { name: 'List Whitelisted', value: 'list' },
            ),
        )
        .addUserOption((opt) =>
          opt.setName('user').setDescription('User or Bot to add/remove').setRequired(false),
        ),
    ),
].map((cmd) => cmd.toJSON());

export const communityBotSlashCommands = [
  new SlashCommandBuilder()
    .setName('scripts')
    .setDescription('View supported Roblox scripts & status in this ZeroAuth hub')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('executors')
    .setDescription('View live Roblox executor status, UNC scores & versions (WEAO API)')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('searchscripts')
    .setDescription('Search community Roblox scripts from ScriptBlox library')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt.setName('query').setDescription('Search keywords or game name').setRequired(true).setMaxLength(80),
    ),

  new SlashCommandBuilder()
    .setName('syncroles')
    .setDescription('Sync your ZeroAuth Verified & Script User roles from your active license')
    .setDMPermission(false)
    .addUserOption((opt) =>
      opt
        .setName('user')
        .setDescription('[Staff Only] Optional member to sync roles for')
        .setRequired(false),
    ),

  new SlashCommandBuilder()
    .setName('publish')
    .setDescription('[Owner / Staff] Publish ZeroAuth announcements, changelogs, status, or script catalog')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('announce')
        .setDescription('Publish a formatted announcement to #announcements')
        .addStringOption((opt) =>
          opt.setName('title').setDescription('Announcement headline').setRequired(true).setMaxLength(150),
        )
        .addStringOption((opt) =>
          opt.setName('message').setDescription('Announcement body').setRequired(true).setMaxLength(1800),
        )
        .addBooleanOption((opt) =>
          opt.setName('ping_alerts').setDescription('Ping @Status Alerts role').setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('changelog')
        .setDescription('Publish release notes to #changelogs')
        .addStringOption((opt) =>
          opt.setName('version').setDescription('Version tag (e.g. v2.4.0)').setRequired(true).setMaxLength(48),
        )
        .addStringOption((opt) =>
          opt.setName('notes').setDescription('Changes (separate lines with | )').setRequired(true).setMaxLength(1800),
        )
        .addBooleanOption((opt) =>
          opt.setName('ping').setDescription('Ping @Changelog Pings role (default true)').setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('status').setDescription('Post or refresh the live #status-and-uptime board'),
    )
    .addSubcommand((sub) =>
      sub.setName('scripts').setDescription('Post or refresh the dedicated #script-catalog showcase'),
    ),

  new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('[Owner / Staff] Run ZeroAuth license key giveaways and instant flash drops')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('drop')
        .setDescription('Post an instant first-click ZeroAuth license key drop in #giveaways-and-drops')
        .addIntegerOption((opt) =>
          opt.setName('days').setDescription('Key duration in days (default 30)').setMinValue(1).setMaxValue(365).setRequired(false),
        )
        .addStringOption((opt) =>
          opt
            .setName('type')
            .setDescription('Key type (default timed)')
            .setRequired(false)
            .addChoices(
              { name: 'Timed', value: 'timed' },
              { name: 'Permanent', value: 'permanent' },
              { name: 'Subscription', value: 'subscription' },
            ),
        )
        .addStringOption((opt) =>
          opt.setName('prize').setDescription('Custom prize title').setRequired(false).setMaxLength(120),
        )
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('Optional override channel (defaults to #giveaways-and-drops)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('start')
        .setDescription('Start a timed ZeroAuth license key giveaway in #giveaways-and-drops')
        .addStringOption((opt) =>
          opt.setName('duration').setDescription('Duration (e.g. 10m, 2h, 1d)').setRequired(true),
        )
        .addIntegerOption((opt) =>
          opt.setName('winners').setDescription('Number of winners (1-10)').setMinValue(1).setMaxValue(10).setRequired(false),
        )
        .addIntegerOption((opt) =>
          opt.setName('days').setDescription('Key duration in days (default 30)').setMinValue(1).setMaxValue(365).setRequired(false),
        )
        .addStringOption((opt) =>
          opt.setName('prize').setDescription('Prize label').setRequired(false).setMaxLength(120),
        )
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('Optional override channel (defaults to #giveaways-and-drops)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('end')
        .setDescription('End an active giveaway early and pick winner(s)')
        .addStringOption((opt) =>
          opt.setName('message_id').setDescription('Giveaway message ID').setRequired(true),
        ),
    ),
].map((cmd) => cmd.toJSON());

// Public / Multi-Server Main ZeroAuth Bot commands ONLY (clean for external hubs)
export const slashCommands = [...userSlashCommands, ...serverOnlySlashCommands];

export interface CommandHelpItem {
  name: string;
  usage: string;
  description: string;
  category: 'user' | 'admin';
}

export function getCommandCatalog(): {
  userCommands: CommandHelpItem[];
  adminCommands: CommandHelpItem[];
} {
  const formatEntries = (
    list: typeof slashCommands,
    category: 'user' | 'admin',
  ): CommandHelpItem[] =>
    list.map((cmd) => {
      const rawDescription = cmd.description ?? '';
      const cleanDescription = rawDescription.replace(
        /^\[(Admin|Owner Only|Server Owner Only|Owner \/ Allowed Role|Owner \/ Certified Role)\]\s*/,
        '',
      );
      const optionsUsage = (cmd.options ?? [])
        .map((opt) => ('required' in opt && opt.required ? `<${opt.name}>` : `[${opt.name}]`))
        .join(' ');
      const usage = optionsUsage ? `/${cmd.name} ${optionsUsage}` : `/${cmd.name}`;

      return {
        name: cmd.name,
        usage,
        description: cleanDescription,
        category,
      };
    });

  return {
    userCommands: formatEntries(userSlashCommands, 'user'),
    adminCommands: formatEntries(serverOnlySlashCommands, 'admin'),
  };
}

export const aiBotSlashCommands = [
  new SlashCommandBuilder()
    .setName('aichannel')
    .setDescription('[Server Owner Only] Enable or disable automatic AI responses in a specific channel')
    .setDMPermission(false)
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Target text channel')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true),
    )
    .addBooleanOption((opt) =>
      opt
        .setName('enabled')
        .setDescription('True to enable AI replies in this channel, false to disable')
        .setRequired(true),
    ),
].map((cmd) => cmd.toJSON());
