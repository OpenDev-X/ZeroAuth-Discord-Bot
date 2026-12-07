# ZeroAuth Discord Bot Suite

Official Discord.js v14 TypeScript multi-bot architecture connecting your Roblox script hub and official community servers (`MAIN_GUILD_ID` & `BACKUP_GUILD_ID`) to the **100% Free Forever** ZeroAuth Gateway API (`POST https://api.zeroauth.dpdns.org/api/v1/bot`).

## 4-Bot Separation Architecture

1. **Main Licensing & Verification Bot (`DISCORD_BOT_TOKEN`, `bot/index.ts`) — Public / Multi-Server + User Install**
   - Clean public command suite (14 commands only): `/verify`, `/redeem`, `/getscript`, `/resethwid`, `/mykey`, `/getkey`, `/help`, `/panel`, `/genkey`, `/lookup`, `/adminresethwid`, `/revoke`, `/setup`, `/botstatus`.
   - Background workers: 5-second OTP & failover worker + license expiration DM monitor + new member `/redeem` welcome DM.
   - Zero main-server clutter: does not load AutoMod, prefix commands, support tickets, giveaways, or channel purgers into external users' servers.

2. **Security & AutoMod Bot (`SECURITY_BOT_TOKEN`, `bot/bots/security-bot.ts`) — Main Server Only**
   - Strictly guild-scoped to `MAIN_GUILD_ID` / `BACKUP_GUILD_ID` (auto-leaves unauthorized external guilds).
   - Slash & prefix moderation: `/mod`, `.warn`, `.warnings`, `.clearwarns`, `.timeout`, `.mute`, `.kick`, `.ban`, `.unban`, `.purge`, `.clear`, `.lock`, `.unlock`, `.quarantine`, `.unquarantine`, `.altshield`.
   - Autonomous AutoMod (`automod.ts`), Alt-Account Join Shield, Quarantine appeals, and real-time Mod/Audit/Security alerts.

3. **Support, Tickets & Official Setup Bot (`SUPPORT_BOT_TOKEN`, `bot/bots/support-bot.ts`) — Main Server Only**
   - Strictly guild-scoped to `MAIN_GUILD_ID` / `BACKUP_GUILD_ID`.
   - Server provisioning & panels: `/officialsetup`, `.setup`, `.ticketpanel`, `.welcomepanel`, `.close`, `.claim`, `.add`, `.remove`, `.help`.
   - Runs `#verify` message auto-purge, Welcome + Ping-Role panels, 4-Category Support Tickets with `.txt` transcripts, 1–5★ feedback ratings, and 24h ticket inactivity monitor.

4. **Community, Status & Events Bot (`COMMUNITY_BOT_TOKEN`, `bot/bots/community-bot.ts`) — Main Server Only**
   - Strictly guild-scoped to `MAIN_GUILD_ID` / `BACKUP_GUILD_ID`.
   - Commands: `/scripts`, `/publish`, `/giveaway`, `.scripts`, `.syncroles`, `.statuspost`, `.announce`, `.changelog`, `.drop`, `.giveaway`, `.gend`.
   - Runs live `#status-and-uptime` auto-refresh, flash key drops, timed giveaways, and `#welcome-and-rules` join cards.

---

## Standalone Extraction & CLI Commands

Copy `bot/` and `.env.example` (renamed to `.env`), install dependencies (`discord.js`, `dotenv`, `tsx`), and run any bot independently:

```bash
npm install
npm run bot:deploy      # Deploy Main Bot global commands + any configured specialist guild commands
npm run bot:start       # Start Public Main Licensing Bot
npm run bot:security    # Start Main-Server Security & AutoMod Bot
npm run bot:support     # Start Main-Server Support, Tickets & Setup Bot
npm run bot:community   # Start Main-Server Community, Status & Events Bot
```

> **Privileged Intents**: Enable **Server Members Intent** + **Message Content Intent** in the Discord Developer Portal -> Bot for your specialist bots so `.` prefix commands, AutoMod, and welcome cards work cleanly.
