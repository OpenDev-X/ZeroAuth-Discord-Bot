import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Cpu,
  Download,
  Eraser,
  HardDrive,
  KeyRound,
  Lock,
  Menu,
  Power,
  PowerOff,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Shield,
  Terminal,
  Trash2,
  UploadCloud,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import communityBotIcon from '../assets/images/community_bot_icon_1796396196735.jpg';
import securityBotIcon from '../assets/images/security_bot_icon_1796396196740.jpg';
import supportBotIcon from '../assets/images/support_bot_icon_1796396197809.jpg';
import aiBotIcon from '../assets/images/zeroauth_ai_bot_logo_1796527561686.jpg';
import type {
  BotRuntimeState,
  DashboardSummary,
  GatewayProbeResult,
  ProtectedOverview,
  SpecialistBotKey,
  SpecialistBotRuntimeState,
} from '../types';

type ConsoleTab = 'overview' | 'guilds' | 'commands' | 'workers';

const MAIN_BOT_ICON_SRC = '/assets/aistudio/Futuristic_terminal_icon_on_black_2b9e05af.png';
const SPECIALIST_BOT_ICONS: Record<SpecialistBotKey, { src: string; filename: string }> = {
  security: { src: securityBotIcon, filename: 'zeroauth-security-bot-icon.jpg' },
  support: { src: supportBotIcon, filename: 'zeroauth-support-bot-icon.jpg' },
  community: { src: communityBotIcon, filename: 'zeroauth-community-bot-icon.jpg' },
  ai: { src: aiBotIcon, filename: 'zeroauth-ai-bot-icon.jpg' },
};

function formatUptime(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(safe / 86400);
  const hours = Math.floor((safe % 86400) / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return days > 0 ? `${days}d ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

interface OperatorConsoleProps {
  token: string;
  overview: ProtectedOverview;
  onRefreshOverview: () => Promise<void>;
  onLock: () => void;
  onUnauthorized: () => void;
}

export function OperatorConsole({
  token,
  overview,
  onRefreshOverview,
  onLock,
  onUnauthorized,
}: OperatorConsoleProps) {
  const [activeTab, setActiveTab] = useState<ConsoleTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Gateway probe state
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<GatewayProbeResult | null>(null);

  // Guild Settings editor state
  const [guildIdInput, setGuildIdInput] = useState(
    overview.configuredGuildIds.mainGuildId || '',
  );
  const [buyerRoleInput, setBuyerRoleInput] = useState('');
  const [verifiedRoleInput, setVerifiedRoleInput] = useState('');
  const [keyGenRolesInput, setKeyGenRolesInput] = useState('');
  const [guildProjectKeyInput, setGuildProjectKeyInput] = useState('');
  const [guildSaving, setGuildSaving] = useState(false);
  const [guildFeedback, setGuildFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Command catalog filter state
  const [commandSearch, setCommandSearch] = useState('');
  const [commandCategory, setCommandCategory] = useState<'all' | 'user' | 'admin'>('all');

  // Copy helper state
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Dashboard Summary state
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // Direct Bot Runtime CLI state
  const [runtimeState, setRuntimeState] = useState<BotRuntimeState | null>(null);
  const [runtimeActionPending, setRuntimeActionPending] = useState<
    'start' | 'stop' | 'restart' | 'deploy' | 'clear' | 'auto-restart' | 'anti-sleep' | null
  >(null);
  const [runtimeFeedback, setRuntimeFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Main-Server Specialist Bots state
  const [specialistBots, setSpecialistBots] = useState<SpecialistBotRuntimeState[]>([]);
  const [specialistPending, setSpecialistPending] = useState<
    Partial<Record<SpecialistBotKey, 'start' | 'stop' | 'restart' | 'clear-logs'>>
  >({});
  const [specialistOpenLogs, setSpecialistOpenLogs] = useState<
    Partial<Record<SpecialistBotKey, boolean>>
  >({});

  // Floating Action Button Group state
  const prefersReducedMotion = useReducedMotion();
  const [fabExpanded, setFabExpanded] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  );
  const [fabPending, setFabPending] = useState<
    'refresh' | 'cache' | 'restart' | null
  >(null);
  const [fabToast, setFabToast] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const authHeaders = useMemo(
    () => ({
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }),
    [token],
  );

  const fetchDashboardSummary = useCallback(
    async (force = false) => {
      setSummaryLoading(true);
      setSummaryError(null);
      try {
        const res = await fetch(
          force ? '/api/protected/bot/summary?force=1' : '/api/protected/bot/summary',
          {
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          setSummaryError(`Summary endpoint returned HTTP ${res.status}.`);
          return;
        }
        const data = (await res.json()) as DashboardSummary;
        setSummary(data);
      } catch {
        setSummaryError('Unable to load dashboard summary.');
      } finally {
        setSummaryLoading(false);
      }
    },
    [token, onUnauthorized],
  );

  const fetchRuntimeState = useCallback(async () => {
    try {
      const res = await fetch('/api/protected/bot/runtime', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as BotRuntimeState;
        setRuntimeState(data);
      }
    } catch {
      // Keep last known runtime state if network temporarily drops
    }
  }, [token, onUnauthorized]);

  const fetchSpecialistBots = useCallback(async () => {
    try {
      const res = await fetch('/api/protected/bots/specialists', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as { bots?: SpecialistBotRuntimeState[] };
        if (Array.isArray(data.bots)) {
          setSpecialistBots(data.bots);
        }
      }
    } catch {
      // Keep last known specialist states
    }
  }, [token, onUnauthorized]);

  useEffect(() => {
    void fetchRuntimeState();
    void fetchSpecialistBots();
    void fetchDashboardSummary(false);
  }, [fetchRuntimeState, fetchSpecialistBots, fetchDashboardSummary]);

  const anySpecialistActive = useMemo(
    () => specialistBots.some((b) => b.status === 'starting' || b.status === 'running'),
    [specialistBots],
  );

  useEffect(() => {
    if (
      runtimeState?.status !== 'starting' &&
      runtimeState?.status !== 'running' &&
      !runtimeState?.nextRestartAt &&
      !anySpecialistActive
    ) {
      return;
    }
    const interval = window.setInterval(() => {
      void fetchRuntimeState();
      void fetchSpecialistBots();
    }, 2500);
    return () => window.clearInterval(interval);
  }, [
    runtimeState?.status,
    runtimeState?.nextRestartAt,
    anySpecialistActive,
    fetchRuntimeState,
    fetchSpecialistBots,
  ]);

  const filteredCommands = useMemo(() => {
    const query = commandSearch.trim().toLowerCase();
    return overview.commands.filter((cmd) => {
      if (commandCategory !== 'all' && cmd.category !== commandCategory) {
        return false;
      }
      if (!query) return true;
      return (
        cmd.name.toLowerCase().includes(query) ||
        cmd.description.toLowerCase().includes(query) ||
        cmd.usage.toLowerCase().includes(query)
      );
    });
  }, [overview.commands, commandSearch, commandCategory]);

  const guildEntries = useMemo(
    () => Object.entries(overview.guildSettings),
    [overview.guildSettings],
  );

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(id);
      setTimeout(() => setCopiedKey((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  const handleTestGateway = async () => {
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await fetch('/api/protected/bot/test-gateway', {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as GatewayProbeResult | null;
      setProbeResult(
        data ?? { ok: false, error: 'Empty response from gateway probe endpoint.' },
      );
      void fetchDashboardSummary(false);
    } catch {
      setProbeResult({ ok: false, error: 'Network error contacting backend server.' });
    } finally {
      setProbing(false);
    }
  };

  const isBotActive =
    runtimeState?.status === 'running' || runtimeState?.status === 'starting';

  const handleToggleBotRuntime = async () => {
    const action = isBotActive ? 'stop' : 'start';
    setRuntimeActionPending(action);
    setRuntimeFeedback(null);
    try {
      const res = await fetch(`/api/protected/bot/${action}`, {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        runtime?: BotRuntimeState;
      } | null;

      if (data?.runtime) {
        setRuntimeState(data.runtime);
      }
      if (!res.ok || data?.ok === false) {
        setRuntimeFeedback({
          type: 'error',
          message: data?.error || `Failed to ${action} Discord bot runtime.`,
        });
        return;
      }
      setRuntimeFeedback({
        type: 'success',
        message:
          action === 'start'
            ? 'Discord bot runtime started.'
            : 'Discord bot runtime stopped.',
      });
    } catch {
      setRuntimeFeedback({
        type: 'error',
        message: `Unable to reach server to ${action} Discord bot.`,
      });
    } finally {
      setRuntimeActionPending(null);
    }
  };

  const handleDeployCommands = async () => {
    setRuntimeActionPending('deploy');
    setRuntimeFeedback(null);
    try {
      const res = await fetch('/api/protected/bot/deploy-commands', {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        output?: string;
        runtime?: BotRuntimeState;
      } | null;
      if (data?.runtime) {
        setRuntimeState(data.runtime);
      }
      if (!res.ok || !data?.ok) {
        setRuntimeFeedback({
          type: 'error',
          message: data?.output || 'Failed to deploy slash commands.',
        });
        return;
      }
      setRuntimeFeedback({
        type: 'success',
        message: data.output || 'Slash commands deployed.',
      });
    } catch {
      setRuntimeFeedback({
        type: 'error',
        message: 'Network error deploying slash commands.',
      });
    } finally {
      setRuntimeActionPending(null);
    }
  };

  const handleClearRuntimeLogs = async () => {
    setRuntimeActionPending('clear');
    try {
      const res = await fetch('/api/protected/bot/clear-logs', {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        runtime?: BotRuntimeState;
      } | null;
      if (data?.runtime) {
        setRuntimeState(data.runtime);
      }
    } finally {
      setRuntimeActionPending(null);
    }
  };

  const handleRestartBotService = async (fromFab = false) => {
    setRuntimeActionPending('restart');
    if (fromFab) setFabPending('restart');
    setRuntimeFeedback(null);
    try {
      const res = await fetch('/api/protected/bot/restart', {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        runtime?: BotRuntimeState;
      } | null;
      if (data?.runtime) {
        setRuntimeState(data.runtime);
      }
      if (!res.ok || data?.ok === false) {
        const msg = data?.error || 'Failed to restart bot service.';
        setRuntimeFeedback({ type: 'error', message: msg });
        if (fromFab) setFabToast({ type: 'error', message: msg });
        return;
      }
      const msg = 'Bot service restarted.';
      setRuntimeFeedback({ type: 'success', message: msg });
      if (fromFab) setFabToast({ type: 'success', message: msg });
    } catch {
      const msg = 'Unable to reach server to restart bot service.';
      setRuntimeFeedback({ type: 'error', message: msg });
      if (fromFab) setFabToast({ type: 'error', message: msg });
    } finally {
      setRuntimeActionPending(null);
      if (fromFab) {
        setFabPending(null);
        window.setTimeout(() => setFabToast(null), 3200);
      }
    }
  };

  const handleToggleAutoRestart = async () => {
    const nextEnabled = !(runtimeState?.autoRestartEnabled ?? true);
    setRuntimeActionPending('auto-restart');
    try {
      const res = await fetch('/api/protected/bot/auto-restart', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        runtime?: BotRuntimeState;
      } | null;
      if (data?.runtime) {
        setRuntimeState(data.runtime);
      }
    } finally {
      setRuntimeActionPending(null);
    }
  };

  const handleToggleAntiSleep = async () => {
    const nextEnabled = !(runtimeState?.antiSleepEnabled ?? true);
    setRuntimeActionPending('anti-sleep');
    try {
      const res = await fetch('/api/protected/bot/anti-sleep', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        runtime?: BotRuntimeState;
      } | null;
      if (data?.runtime) {
        setRuntimeState(data.runtime);
      }
    } finally {
      setRuntimeActionPending(null);
    }
  };

  const handleSpecialistAction = async (
    botKey: SpecialistBotKey,
    action: 'start' | 'stop' | 'restart' | 'clear-logs',
  ) => {
    setSpecialistPending((prev) => ({ ...prev, [botKey]: action }));
    try {
      const res = await fetch(`/api/protected/bots/specialists/${botKey}/${action}`, {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        bots?: SpecialistBotRuntimeState[];
      } | null;
      if (Array.isArray(data?.bots)) {
        setSpecialistBots(data.bots);
      }
      if (!res.ok || data?.ok === false) {
        setRuntimeFeedback({
          type: 'error',
          message: data?.error || `Failed to ${action} ${botKey} specialist bot.`,
        });
      }
    } catch {
      setRuntimeFeedback({
        type: 'error',
        message: `Network error executing ${action} for ${botKey} bot.`,
      });
    } finally {
      setSpecialistPending((prev) => {
        const next = { ...prev };
        delete next[botKey];
        return next;
      });
    }
  };

  const handleForceRefreshStats = async () => {
    setFabPending('refresh');
    setFabToast(null);
    try {
      await Promise.all([
        onRefreshOverview(),
        fetchRuntimeState(),
        fetchSpecialistBots(),
        fetchDashboardSummary(true),
      ]);
      if (overview.environment.zeroAuthApiKeyConfigured) {
        await handleTestGateway();
      }
      setFabToast({
        type: 'success',
        message: 'Workspace stats and runtime state refreshed.',
      });
    } catch {
      setFabToast({
        type: 'error',
        message: 'Failed to refresh workspace stats.',
      });
    } finally {
      setFabPending(null);
      window.setTimeout(() => setFabToast(null), 3000);
    }
  };

  const handleClearCache = async () => {
    setFabPending('cache');
    setFabToast(null);
    try {
      const res = await fetch('/api/protected/cache/clear', {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        runtime?: BotRuntimeState;
      } | null;
      if (data?.runtime) {
        setRuntimeState(data.runtime);
      }
      setProbeResult(null);
      setGuildFeedback(null);
      setRuntimeFeedback(null);
      await Promise.all([onRefreshOverview(), fetchDashboardSummary(false)]);
      setFabToast({
        type: 'success',
        message: 'Server and console caches cleared.',
      });
    } catch {
      setFabToast({
        type: 'error',
        message: 'Unable to clear server cache.',
      });
    } finally {
      setFabPending(null);
      window.setTimeout(() => setFabToast(null), 3000);
    }
  };

  const handleSaveGuildSettings = async (event: FormEvent) => {
    event.preventDefault();
    setGuildFeedback(null);
    setGuildSaving(true);

    const keyGenList = keyGenRolesInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      const res = await fetch('/api/protected/guild-settings', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          guildId: guildIdInput.trim(),
          buyerRoleId: buyerRoleInput.trim() || null,
          verifiedRoleId: verifiedRoleInput.trim() || null,
          allowedKeyGenRoleIds: keyGenList,
          ...(guildProjectKeyInput.trim()
            ? { projectApiKey: guildProjectKeyInput.trim() }
            : {}),
        }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const payload = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setGuildFeedback({
          type: 'error',
          message: payload?.error || 'Failed to save guild settings.',
        });
        return;
      }

      setGuildProjectKeyInput('');
      await onRefreshOverview();
      setGuildFeedback({
        type: 'success',
        message: `Saved configuration for guild ${guildIdInput.trim()}.`,
      });
    } catch {
      setGuildFeedback({
        type: 'error',
        message: 'Unable to save guild role settings.',
      });
    } finally {
      setGuildSaving(false);
    }
  };

  const handleDeleteGuildSettings = async (guildId: string) => {
    setGuildFeedback(null);
    try {
      const res = await fetch(
        `/api/protected/guild-settings/${encodeURIComponent(guildId)}`,
        {
          method: 'DELETE',
          headers: authHeaders,
        },
      );
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as { error?: string } | null;
        setGuildFeedback({
          type: 'error',
          message: payload?.error || 'Failed to delete guild settings.',
        });
        return;
      }
      await onRefreshOverview();
      setGuildFeedback({
        type: 'success',
        message: `Removed saved settings for guild ${guildId}.`,
      });
    } catch {
      setGuildFeedback({
        type: 'error',
        message: 'Unable to delete guild settings.',
      });
    }
  };

  const loadGuildIntoForm = (guildId: string) => {
    const entry = overview.guildSettings[guildId];
    setGuildIdInput(guildId);
    setBuyerRoleInput(entry?.buyerRoleId ?? '');
    setVerifiedRoleInput(entry?.verifiedRoleId ?? '');
    setKeyGenRolesInput((entry?.allowedKeyGenRoleIds ?? []).join(', '));
    setGuildProjectKeyInput('');
    setGuildFeedback(null);
  };

  const tabItems: Array<{ id: ConsoleTab; label: string; icon: typeof Server }> = [
    { id: 'overview', label: 'Overview', icon: Server },
    { id: 'guilds', label: 'Guild Roles', icon: Users },
    { id: 'commands', label: 'Slash Commands', icon: Terminal },
    { id: 'workers', label: 'Bot Runtime & CLI', icon: Activity },
  ];

  const activeLabel = tabItems.find((item) => item.id === activeTab)?.label ?? 'Overview';

  const envRows = [
    {
      key: 'DISCORD_BOT_TOKEN',
      purpose: 'Discord Gateway login & DM delivery',
      configured: overview.environment.discordBotTokenConfigured,
      required: true,
    },
    {
      key: 'ZEROAUTH_API_KEY',
      purpose: 'Platform bot key (za_bot_...) for OTP DMs & failover',
      configured: overview.environment.zeroAuthApiKeyConfigured,
      required: true,
    },
    {
      key: 'ZEROAUTH_PROJECT_API_KEY',
      purpose: 'Project SDK key (za_live_...) for /redeem, /getscript, /panel, /genkey',
      configured: overview.environment.zeroAuthProjectApiKeyConfigured,
      required: false,
    },
    {
      key: 'DISCORD_CLIENT_ID',
      purpose: 'Application ID for slash command deployment',
      configured: overview.environment.discordClientIdConfigured,
      required: false,
    },
    {
      key: 'DISCORD_BOT_API_SECRET',
      purpose: 'X-ZeroAuth-Bot-Secret gateway verification header',
      configured: overview.environment.discordBotApiSecretConfigured,
      required: false,
    },
    {
      key: 'MAIN_GUILD_ID',
      purpose: 'Primary hub Discord server snowflake',
      configured: overview.environment.mainGuildConfigured,
      required: false,
    },
    {
      key: 'BACKUP_GUILD_ID',
      purpose: 'Failover server used when main guild is unavailable',
      configured: overview.environment.backupGuildConfigured,
      required: false,
    },
    {
      key: 'ADMIN_ACCESS_PASSCODE',
      purpose: 'Server-side web console passcode from environment secrets',
      configured: overview.environment.adminPasscodeEnvConfigured,
      required: false,
    },
    {
      key: 'SECURITY_BOT_TOKEN',
      purpose: 'Main-Server-Only Security & AutoMod bot token',
      configured: overview.environment.securityBotTokenConfigured,
      required: false,
    },
    {
      key: 'SUPPORT_BOT_TOKEN',
      purpose: 'Main-Server-Only Support, Tickets & .setup bot token',
      configured: overview.environment.supportBotTokenConfigured,
      required: false,
    },
    {
      key: 'COMMUNITY_BOT_TOKEN',
      purpose: 'Main-Server-Only Community, Status Board & Giveaways bot token',
      configured: overview.environment.communityBotTokenConfigured,
      required: false,
    },
  ];

  const configuredCount = envRows.filter((row) => row.configured).length;

  return (
    <div className="min-h-screen bg-[#09090B] text-zinc-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:shrink-0 border-r border-zinc-800 bg-[#0D0D10]">
        <div className="h-16 px-6 flex items-center gap-2.5 border-b border-zinc-800">
          <img
            src={MAIN_BOT_ICON_SRC}
            alt="ZeroAuth Bot icon"
            referrerPolicy="no-referrer"
            className="w-7 h-7 rounded-lg border border-zinc-800 bg-black object-cover shrink-0"
          />
          <span className="font-display text-lg font-bold tracking-tight text-zinc-100 whitespace-nowrap">
            ZeroAuth Bot
          </span>
        </div>

        <nav className="flex-1 p-4 space-y-1" aria-label="Console Navigation">
          {tabItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 min-h-[40px] rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-zinc-100 text-zinc-950'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-zinc-800 text-xs text-zinc-400 space-y-1.5">
          <div className="flex items-center justify-between">
            <span>Auth Mode</span>
            <span className="font-mono text-zinc-200">
              {overview.authSource === 'env' ? 'Env Secret' : 'Claimed'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Commands</span>
            <span className="font-mono tabular-nums text-zinc-200">
              {overview.commands.length}
            </span>
          </div>
        </div>
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-64 max-w-[80vw] bg-[#0D0D10] border-r border-zinc-800 flex flex-col">
            <div className="h-16 px-5 flex items-center justify-between border-b border-zinc-800">
              <div className="flex items-center gap-2.5">
                <img
                  src={MAIN_BOT_ICON_SRC}
                  alt="ZeroAuth Bot icon"
                  referrerPolicy="no-referrer"
                  className="w-6 h-6 rounded-md border border-zinc-800 bg-black object-cover shrink-0"
                />
                <span className="font-display text-lg font-bold text-zinc-100">
                  ZeroAuth Bot
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation menu"
                className="p-2 text-zinc-400 hover:text-zinc-100 rounded-lg"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <nav className="p-4 space-y-1">
              {tabItems.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3.5 py-2.5 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                      isActive
                        ? 'bg-zinc-100 text-zinc-950'
                        : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract */}
        <header className="h-16 px-6 border-b border-zinc-800 bg-[#09090B] flex items-center justify-between gap-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 text-zinc-400 hover:text-zinc-100 rounded-lg border border-zinc-800"
            >
              <Menu className="w-4 h-4" aria-hidden="true" />
            </button>
            <div className="flex items-center gap-2 text-sm text-zinc-400 truncate">
              <span className="text-zinc-500">ZeroAuth</span>
              <span aria-hidden="true">/</span>
              <span className="font-medium text-zinc-100 truncate">{activeLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={onLock}
              className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-medium text-zinc-100 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
            >
              <Lock className="w-4 h-4 text-zinc-400" aria-hidden="true" />
              <span>Lock Console</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 pb-28 max-w-6xl w-full mx-auto space-y-6">
          {activeTab === 'overview' && (
            <>
              {/* Key Metrics Row */}
              <section
                aria-label="Workspace Summary"
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4"
              >
                <div className="p-4 bg-[#111114] border border-zinc-800 rounded-xl">
                  <p className="text-xs text-zinc-400">Configured Secrets</p>
                  <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                    {configuredCount} / {envRows.length}
                  </p>
                </div>

                <div className="p-4 bg-[#111114] border border-zinc-800 rounded-xl">
                  <p className="text-xs text-zinc-400">Gateway Rate Cap</p>
                  <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                    {overview.gateway.rateLimitPerMin} req/min
                  </p>
                </div>

                <div className="p-4 bg-[#111114] border border-zinc-800 rounded-xl">
                  <p className="text-xs text-zinc-400">Saved Guild Profiles</p>
                  <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                    {guildEntries.length}
                  </p>
                </div>

                <div className="p-4 bg-[#111114] border border-zinc-800 rounded-xl">
                  <p className="text-xs text-zinc-400">Onboarding Poll</p>
                  <p className="mt-2 font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                    {overview.workers.onboardingPollIntervalMs / 1000}s
                  </p>
                </div>
              </section>

              {/* Dashboard Summary Widget: Licenses, HWID Resets, Recent API Usage */}
              <section
                aria-label="Dashboard Summary"
                className="bg-[#111114] border border-zinc-800 rounded-xl overflow-hidden"
              >
                <div className="px-6 py-4 border-b border-zinc-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-3">
                      <h2 className="font-display text-lg font-bold text-zinc-100">
                        Dashboard Summary
                      </h2>
                      <span
                        className={`text-xs font-medium ${
                          summaryLoading && !summary
                            ? 'text-zinc-400'
                            : summaryError || summary?.gatewayError
                              ? 'text-red-400'
                              : summary?.gatewayConnected
                                ? 'text-emerald-400'
                                : 'text-zinc-400'
                        }`}
                      >
                        {summaryLoading && !summary
                          ? 'Loading'
                          : summaryError || summary?.gatewayError
                            ? 'Gateway Attention'
                            : summary?.gatewayConnected
                              ? 'Connected'
                              : 'Key Not Configured'}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-400 mt-0.5 font-mono tabular-nums">
                      {summary?.projectName
                        ? `${summary.projectName}${summary.projectSlug ? ` (${summary.projectSlug})` : ''} · Updated ${new Date(summary.sampledAt).toLocaleTimeString()}`
                        : summary?.sampledAt
                          ? `Updated ${new Date(summary.sampledAt).toLocaleTimeString()} · Servers can bind their own Project API Key via /setup in Discord`
                          : 'Querying ZeroAuth license & gateway usage summary...'}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => void fetchDashboardSummary(true)}
                    disabled={summaryLoading}
                    className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-xs font-medium text-zinc-200 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 self-start sm:self-center disabled:opacity-60"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 text-zinc-400 ${summaryLoading ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{summaryLoading ? 'Refreshing...' : 'Refresh Summary'}</span>
                  </button>
                </div>

                {(summaryError || summary?.gatewayError) && (
                  <div className="px-6 py-3 bg-red-950/30 border-b border-zinc-800 flex items-center gap-2.5 text-xs text-red-300">
                    <AlertCircle className="w-4 h-4 shrink-0 text-red-400" aria-hidden="true" />
                    <span>{summaryError || summary?.gatewayError}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-zinc-800">
                  {/* Total Active Licenses */}
                  <div className="p-6 space-y-3">
                    <div className="flex items-center justify-between text-xs text-zinc-400">
                      <span className="inline-flex items-center gap-1.5">
                        <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Total Active Licenses</span>
                      </span>
                      <span className="font-mono tabular-nums text-zinc-300">
                        {summary?.licenses.total !== null && summary?.licenses.total !== undefined
                          ? `${summary.licenses.total.toLocaleString()} total`
                          : 'Awaiting key'}
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                      {summary?.licenses.active !== null && summary?.licenses.active !== undefined
                        ? summary.licenses.active.toLocaleString()
                        : '—'}
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full bg-violet-500 transition-all duration-300"
                        style={{
                          width: `${
                            summary?.licenses.active !== null &&
                            summary?.licenses.active !== undefined &&
                            summary?.licenses.total
                              ? Math.min(
                                  100,
                                  Math.round(
                                    (summary.licenses.active / summary.licenses.total) * 100,
                                  ),
                                )
                              : 0
                          }%`,
                        }}
                      />
                    </div>
                    <p className="text-xs text-zinc-400 font-mono tabular-nums">
                      {summary?.gatewayConnected
                        ? `Linked ${summary.licenses.linked ?? '—'} · Bound devices ${summary.licenses.boundDevices ?? '—'}`
                        : 'Configure ZeroAuth API keys in Secrets'}
                    </p>
                  </div>

                  {/* Pending HWID Resets */}
                  <div className="p-6 space-y-3">
                    <div className="flex items-center justify-between text-xs text-zinc-400">
                      <span className="inline-flex items-center gap-1.5">
                        <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Pending HWID Resets</span>
                      </span>
                      <span className="font-mono tabular-nums text-zinc-300">
                        {summary?.hwidResets.cooldownHours !== null &&
                        summary?.hwidResets.cooldownHours !== undefined
                          ? `${summary.hwidResets.cooldownHours}h cooldown`
                          : 'Cooldown policy'}
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                      {summary?.hwidResets.reportedByGateway &&
                      summary.hwidResets.pending !== null
                        ? summary.hwidResets.pending.toLocaleString()
                        : '—'}
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          (summary?.hwidResets.pending ?? 0) > 0
                            ? 'bg-amber-500 w-full'
                            : 'bg-zinc-700 w-0'
                        }`}
                      />
                    </div>
                    <p className="text-xs text-zinc-400 font-mono tabular-nums">
                      {summary?.hwidResets.reportedByGateway
                        ? `Gateway reset queue · Bot resets ${summary.hwidResets.observedBotResets}`
                        : `Session bot resets ${summary?.hwidResets.observedBotResets ?? 0}${
                            summary?.gatewayConnected
                              ? ' · Instant cooldown mode'
                              : ''
                          }`}
                    </p>
                  </div>

                  {/* Recent API Usage Statistics */}
                  <div className="p-6 space-y-3">
                    <div className="flex items-center justify-between text-xs text-zinc-400">
                      <span className="inline-flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Recent API Usage</span>
                      </span>
                      <span className="font-mono tabular-nums text-zinc-300">
                        {summary?.apiUsage.rateLimitPerMin ?? overview.gateway.rateLimitPerMin}{' '}
                        req/min cap
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2.5">
                      <span className="font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                        {summary?.apiUsage.totalCalls ?? 0} calls
                      </span>
                      {summary?.apiUsage.successRatePercent !== null &&
                        summary?.apiUsage.successRatePercent !== undefined && (
                          <span
                            className={`text-xs font-mono tabular-nums ${
                              summary.apiUsage.successRatePercent >= 90
                                ? 'text-emerald-400'
                                : summary.apiUsage.successRatePercent >= 60
                                  ? 'text-amber-400'
                                  : 'text-red-400'
                            }`}
                          >
                            {summary.apiUsage.successRatePercent}% ok
                          </span>
                        )}
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          (summary?.apiUsage.successRatePercent ?? 100) >= 90
                            ? 'bg-emerald-500'
                            : (summary?.apiUsage.successRatePercent ?? 100) >= 60
                              ? 'bg-amber-500'
                              : 'bg-red-500'
                        }`}
                        style={{
                          width: `${summary?.apiUsage.successRatePercent ?? 0}%`,
                        }}
                      />
                    </div>
                    <p className="text-xs text-zinc-400 font-mono tabular-nums">
                      Avg{' '}
                      {summary?.apiUsage.avgLatencyMs !== null &&
                      summary?.apiUsage.avgLatencyMs !== undefined
                        ? `${summary.apiUsage.avgLatencyMs}ms`
                        : '—'}{' '}
                      · Last{' '}
                      {summary?.apiUsage.lastLatencyMs !== null &&
                      summary?.apiUsage.lastLatencyMs !== undefined
                        ? `${summary.apiUsage.lastLatencyMs}ms`
                        : '—'}{' '}
                      · Errors {summary?.apiUsage.errorCalls ?? 0}
                    </p>
                  </div>
                </div>

                {/* Compact Recent Gateway API Call Log */}
                <div className="px-6 py-3.5 border-t border-zinc-800 bg-[#0d0d10]">
                  {summary && summary.apiUsage.recentCalls.length > 0 ? (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-xs text-zinc-400">
                        <span>Latest Gateway Requests</span>
                        <span className="font-mono tabular-nums">
                          {summary.apiUsage.successCalls} ok · {summary.apiUsage.errorCalls} failed
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1.5 text-xs font-mono tabular-nums">
                        {summary.apiUsage.recentCalls.slice(0, 6).map((call) => (
                          <div
                            key={call.id}
                            className="flex items-center justify-between gap-2 py-1 border-b border-zinc-800/70 last:border-b-0 sm:last:border-b"
                          >
                            <span className="text-zinc-300 truncate">
                              {call.action}
                            </span>
                            <span className="flex items-center gap-2 shrink-0">
                              <span
                                className={
                                  call.ok ? 'text-emerald-400' : 'text-red-400'
                                }
                              >
                                {call.statusCode ?? 'ERR'}
                              </span>
                              <span className="text-zinc-400">{call.latencyMs}ms</span>
                              <span className="text-zinc-500">
                                {new Date(call.timestamp).toLocaleTimeString()}
                              </span>
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs text-zinc-400 font-mono">
                      No gateway API calls recorded yet in this server session.
                    </p>
                  )}
                </div>
              </section>

              {/* Direct Bot Runtime Switch Card */}
              <section className="p-6 bg-[#111114] border border-zinc-800 rounded-xl space-y-4">
                <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                  <div className="flex items-start gap-3.5">
                    <a
                      href={MAIN_BOT_ICON_SRC}
                      download="zeroauth-main-bot-icon.png"
                      title="Download Main ZeroAuth Bot icon"
                      className="group relative shrink-0 rounded-xl overflow-hidden border border-zinc-800 bg-black hover:border-violet-500/70 transition-colors"
                    >
                      <img
                        src={MAIN_BOT_ICON_SRC}
                        alt="Main ZeroAuth Bot icon"
                        referrerPolicy="no-referrer"
                        className="w-11 h-11 object-cover"
                      />
                    </a>
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-3">
                        <h2 className="font-display text-lg font-bold text-zinc-100">
                          Discord Bot Runtime
                        </h2>
                      <span
                        className={`text-xs font-medium ${
                          runtimeState?.status === 'running'
                            ? 'text-emerald-400'
                            : runtimeState?.status === 'starting'
                              ? 'text-amber-400'
                              : runtimeState?.status === 'error'
                                ? 'text-red-400'
                                : 'text-zinc-400'
                        }`}
                      >
                        {runtimeState?.status === 'running'
                          ? 'Online'
                          : runtimeState?.status === 'starting'
                            ? 'Starting'
                            : runtimeState?.status === 'error'
                              ? 'Error'
                              : 'Stopped'}
                      </span>
                      {runtimeState?.nextRestartAt && (
                        <span className="text-xs font-mono text-amber-300">
                          Auto-restart scheduled
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-zinc-400">
                      Turn the Discord bot process on or off directly from this console.
                      {runtimeState?.pid ? (
                        <span className="ml-2 font-mono tabular-nums text-xs text-zinc-300">
                          PID {runtimeState.pid}
                        </span>
                      ) : null}
                      {runtimeState && runtimeState.restartCount > 0 ? (
                        <span className="ml-2 font-mono tabular-nums text-xs text-amber-400">
                          Crash restarts: {runtimeState.restartCount}/{runtimeState.maxAutoRestarts}
                        </span>
                      ) : null}
                    </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handleToggleBotRuntime}
                      disabled={
                        runtimeActionPending === 'start' ||
                        runtimeActionPending === 'stop' ||
                        runtimeActionPending === 'restart'
                      }
                      className={`inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                        isBotActive
                          ? 'bg-red-950/70 text-red-200 border border-red-800 hover:bg-red-900/70'
                          : 'bg-zinc-100 text-zinc-950 hover:bg-white'
                      }`}
                    >
                      {isBotActive ? (
                        <>
                          <PowerOff className="w-4 h-4" aria-hidden="true" />
                          <span>
                            {runtimeActionPending === 'stop'
                              ? 'Stopping...'
                              : 'Turn Bot Off'}
                          </span>
                        </>
                      ) : (
                        <>
                          <Power className="w-4 h-4" aria-hidden="true" />
                          <span>
                            {runtimeActionPending === 'start'
                              ? 'Starting...'
                              : 'Turn Bot On'}
                          </span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={handleToggleAutoRestart}
                      disabled={runtimeActionPending === 'auto-restart'}
                      className={`inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                        runtimeState?.autoRestartEnabled ?? true
                          ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800/70 hover:bg-emerald-950/60'
                          : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                      }`}
                    >
                      <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        Auto-Restart:{' '}
                        {(runtimeState?.autoRestartEnabled ?? true) ? 'On' : 'Off'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleToggleAntiSleep}
                      disabled={runtimeActionPending === 'anti-sleep'}
                      className={`inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                        runtimeState?.antiSleepEnabled ?? true
                          ? 'bg-violet-950/40 text-violet-300 border-violet-800/70 hover:bg-violet-950/60'
                          : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                      }`}
                    >
                      <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        Anti-Sleep:{' '}
                        {(runtimeState?.antiSleepEnabled ?? true) ? 'On' : 'Off'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleDeployCommands}
                      disabled={runtimeActionPending === 'deploy'}
                      className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-medium text-zinc-200 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      <UploadCloud className="w-4 h-4 text-zinc-400" aria-hidden="true" />
                      <span>
                        {runtimeActionPending === 'deploy'
                          ? 'Deploying...'
                          : 'Deploy Commands'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveTab('workers')}
                      className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-medium text-zinc-300 hover:text-zinc-100 hover:bg-zinc-900 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      <Terminal className="w-4 h-4 text-zinc-400" aria-hidden="true" />
                      <span>View Runtime Logs</span>
                    </button>
                  </div>
                </div>

                {runtimeFeedback && (
                  <div
                    role="status"
                    className={`p-3.5 text-sm rounded-lg border ${
                      runtimeFeedback.type === 'success'
                        ? 'bg-emerald-950/30 border-emerald-900/60 text-emerald-300'
                        : 'bg-red-950/40 border-red-900/60 text-red-300'
                    }`}
                  >
                    {runtimeFeedback.message}
                  </div>
                )}

                {!runtimeFeedback && runtimeState?.lastError && (
                  <div className="p-3.5 text-sm text-red-300 bg-red-950/40 border border-red-900/60 rounded-lg flex items-center gap-2.5">
                    <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{runtimeState.lastError}</span>
                  </div>
                )}

                <div className="pt-3 border-t border-zinc-800/80 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-zinc-400">
                  <div className="space-y-1">
                    <p>
                      <span className="text-zinc-200 font-medium">24/7 Without Keeping This Tab Open:</span>{' '}
                      AI Studio dev previews pause when closed. Deploy via <strong className="text-zinc-300">Share / Deploy App</strong> (with an external UptimeRobot ping every 5m to <code className="text-zinc-300">/api/health</code>) or run standalone via <code className="text-zinc-300">npm run bot:start</code> on a host/VPS.
                    </p>
                    <p className="font-mono tabular-nums text-zinc-500">
                      {(runtimeState?.antiSleepEnabled ?? true)
                        ? runtimeState?.antiSleepLastPingAt
                          ? `Keep-alive heartbeat: ${runtimeState.antiSleepLastPingOk ? 'OK' : 'Retrying'} at ${new Date(runtimeState.antiSleepLastPingAt).toLocaleTimeString()} (2m interval)`
                          : 'Keep-alive heartbeat: scheduled every 2m'
                        : 'Keep-alive heartbeat: paused'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-center">
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy(
                          'health-ping-url',
                          `${window.location.origin}/api/health`,
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] font-mono text-xs text-emerald-200 bg-emerald-950/40 border border-emerald-800/70 rounded-lg hover:bg-emerald-950/60 transition-colors whitespace-nowrap shrink-0"
                    >
                      {copiedKey === 'health-ping-url' ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                      ) : (
                        <Copy className="w-3.5 h-3.5 text-emerald-300" aria-hidden="true" />
                      )}
                      <span>
                        {copiedKey === 'health-ping-url'
                          ? 'Copied Health URL'
                          : 'Copy /api/health URL'}
                      </span>
                    </button>
                    {overview.botInstall?.userInstallUrl && (
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy(
                            'user-install-url',
                            overview.botInstall!.userInstallUrl!,
                          )
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] font-mono text-xs text-violet-200 bg-violet-950/40 border border-violet-800/70 rounded-lg hover:bg-violet-950/60 transition-colors whitespace-nowrap shrink-0"
                      >
                        {copiedKey === 'user-install-url' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 text-violet-300" aria-hidden="true" />
                        )}
                        <span>
                          {copiedKey === 'user-install-url'
                            ? 'Copied Add-to-Apps URL'
                            : 'Copy Add-to-Apps URL'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy(
                          'health-endpoint',
                          `${window.location.origin}/api/health`,
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] font-mono text-xs text-zinc-300 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
                    >
                      {copiedKey === 'health-endpoint' ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                      ) : (
                        <Copy className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
                      )}
                      <span>
                        {copiedKey === 'health-endpoint'
                          ? 'Copied /api/health'
                          : 'Copy /api/health URL'}
                      </span>
                    </button>
                  </div>
                </div>
              </section>

              {/* Main-Server Specialist Bots Grid */}
              <section
                aria-label="Main-Server Specialist Bots"
                className="p-6 bg-[#111114] border border-zinc-800 rounded-xl space-y-4"
              >
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-bold text-zinc-100">
                      Main-Server Specialist Bots
                    </h2>
                    <p className="text-xs text-zinc-400 mt-0.5">
                      Locked exclusively to your main &amp; backup guild IDs so public servers only see core licensing commands.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('workers')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-zinc-300 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors self-start sm:self-center shrink-0"
                  >
                    <Terminal className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
                    <span>Specialist Logs</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                  {specialistBots.map((bot) => {
                    const active = bot.status === 'running' || bot.status === 'starting';
                    const pending = specialistPending[bot.key];
                    const botIcon = SPECIALIST_BOT_ICONS[bot.key];
                    return (
                      <div
                        key={bot.key}
                        className="p-4 bg-zinc-950/70 border border-zinc-800 rounded-xl flex flex-col justify-between gap-4"
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2.5">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <img
                                src={botIcon.src}
                                alt={`${bot.name} icon`}
                                referrerPolicy="no-referrer"
                                className="w-9 h-9 rounded-lg border border-zinc-800 bg-black object-cover shrink-0"
                              />
                              <h3 className="font-display text-sm font-bold text-zinc-100 truncate">
                                {bot.name}
                              </h3>
                            </div>
                            <span
                              className={`text-xs font-medium shrink-0 ${
                                bot.status === 'running'
                                  ? 'text-emerald-400'
                                  : bot.status === 'starting'
                                    ? 'text-amber-400'
                                    : bot.status === 'error'
                                      ? 'text-red-400'
                                      : 'text-zinc-500'
                              }`}
                            >
                              {bot.status === 'running'
                                ? 'Online'
                                : bot.status === 'starting'
                                  ? 'Starting'
                                  : bot.status === 'error'
                                    ? 'Error'
                                    : 'Stopped'}
                            </span>
                          </div>
                          <p className="text-xs text-zinc-400 leading-relaxed">
                            {bot.description}
                          </p>
                          <div className="text-[11px] font-mono text-zinc-500 pt-1">
                            {bot.tokenConfigured ? (
                              <span className="text-emerald-400/90">
                                {bot.tokenEnvKey} ready{bot.pid ? ` · PID ${bot.pid}` : ''}
                              </span>
                            ) : (
                              <span>Set {bot.tokenEnvKey} in Secrets</span>
                            )}
                          </div>
                          {bot.antiNukeSummary && (
                            <div className="text-[11px] font-mono text-zinc-400">
                              Anti-Nuke:{' '}
                              <span
                                className={
                                  bot.antiNukeSummary.enabled
                                    ? 'text-emerald-400'
                                    : 'text-amber-400'
                                }
                              >
                                {bot.antiNukeSummary.enabled ? 'Active' : 'Paused'}
                              </span>
                              {' · '}Snapshots: {bot.antiNukeSummary.snapshotsCount}
                              {' · '}Incidents: {bot.antiNukeSummary.incidentsCount}
                            </div>
                          )}
                          {bot.lastError && (
                            <p className="text-[11px] text-red-300 break-words">
                              {bot.lastError}
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={!bot.tokenConfigured || Boolean(pending)}
                            onClick={() =>
                              void handleSpecialistAction(bot.key, active ? 'stop' : 'start')
                            }
                            className={`flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 min-h-[34px] text-xs font-semibold rounded-lg transition-colors disabled:opacity-50 ${
                              active
                                ? 'bg-red-950/70 text-red-200 border border-red-800 hover:bg-red-900/70'
                                : 'bg-zinc-100 text-zinc-950 hover:bg-white'
                            }`}
                          >
                            {active ? 'Stop' : 'Start'}
                          </button>
                          <button
                            type="button"
                            disabled={!bot.tokenConfigured || Boolean(pending)}
                            onClick={() => void handleSpecialistAction(bot.key, 'restart')}
                            className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 min-h-[34px] text-xs font-medium text-zinc-200 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors disabled:opacity-50"
                          >
                            Restart
                          </button>
                          <a
                            href={botIcon.src}
                            download={botIcon.filename}
                            title={`Download ${bot.name} avatar icon`}
                            aria-label={`Download ${bot.name} avatar icon`}
                            className="inline-flex items-center justify-center px-2.5 py-1.5 min-h-[34px] text-zinc-300 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 hover:text-zinc-100 transition-colors"
                          >
                            <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          </a>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* System Health Widget */}
              <section
                aria-label="System Health"
                className="bg-[#111114] border border-zinc-800 rounded-xl overflow-hidden"
              >
                <div className="px-6 py-4 border-b border-zinc-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-3">
                      <h2 className="font-display text-lg font-bold text-zinc-100">
                        System Health
                      </h2>
                      <span
                        className={`text-xs font-medium ${
                          !runtimeState?.health?.botActive
                            ? 'text-zinc-400'
                            : (runtimeState.health.systemMemoryUsedPercent >= 90 ||
                                  runtimeState.health.systemCpuLoadPercent >= 90)
                              ? 'text-red-400'
                              : (runtimeState.health.systemMemoryUsedPercent >= 75 ||
                                    runtimeState.health.systemCpuLoadPercent >= 75)
                                ? 'text-amber-400'
                                : 'text-emerald-400'
                        }`}
                      >
                        {!runtimeState?.health?.botActive
                          ? 'Bot Offline'
                          : runtimeState.health.systemMemoryUsedPercent >= 90 ||
                              runtimeState.health.systemCpuLoadPercent >= 90
                            ? 'High Load'
                            : runtimeState.health.systemMemoryUsedPercent >= 75 ||
                                runtimeState.health.systemCpuLoadPercent >= 75
                              ? 'Elevated'
                              : 'Healthy'}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-400 mt-0.5 font-mono tabular-nums">
                      {runtimeState?.health
                        ? `Sampled ${new Date(runtimeState.health.sampledAt).toLocaleTimeString()} · ${runtimeState.health.systemCpuCount} vCPU`
                        : 'Sampling runtime metrics...'}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => void fetchRuntimeState()}
                    className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[38px] text-xs font-medium text-zinc-200 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 self-start sm:self-center"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
                    <span>Refresh Health</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-zinc-800">
                  {/* Memory Usage */}
                  <div className="p-6 space-y-3">
                    <div className="flex items-center justify-between text-xs text-zinc-400">
                      <span className="inline-flex items-center gap-1.5">
                        <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Memory Usage</span>
                      </span>
                      <span className="font-mono tabular-nums text-zinc-300">
                        Host {runtimeState?.health?.systemMemoryUsedPercent ?? 0}%
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                      {runtimeState?.health
                        ? `${runtimeState.health.botMemoryMb.toFixed(1)} MB`
                        : '0.0 MB'}
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          (runtimeState?.health?.systemMemoryUsedPercent ?? 0) >= 90
                            ? 'bg-red-500'
                            : (runtimeState?.health?.systemMemoryUsedPercent ?? 0) >= 75
                              ? 'bg-amber-500'
                              : 'bg-emerald-500'
                        }`}
                        style={{
                          width: `${Math.min(100, runtimeState?.health?.systemMemoryUsedPercent ?? 0)}%`,
                        }}
                      />
                    </div>
                    <p className="text-xs text-zinc-400 font-mono tabular-nums">
                      Bot RSS · Host{' '}
                      {runtimeState?.health
                        ? `${runtimeState.health.systemMemoryUsedMb} / ${runtimeState.health.systemMemoryTotalMb} MB`
                        : '—'}
                    </p>
                  </div>

                  {/* CPU Load */}
                  <div className="p-6 space-y-3">
                    <div className="flex items-center justify-between text-xs text-zinc-400">
                      <span className="inline-flex items-center gap-1.5">
                        <Cpu className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>CPU Load</span>
                      </span>
                      <span className="font-mono tabular-nums text-zinc-300">
                        Host {runtimeState?.health?.systemCpuLoadPercent.toFixed(1) ?? '0.0'}%
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                      {runtimeState?.health
                        ? `${runtimeState.health.botCpuPercent.toFixed(1)}%`
                        : '0.0%'}
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          (runtimeState?.health?.systemCpuLoadPercent ?? 0) >= 90
                            ? 'bg-red-500'
                            : (runtimeState?.health?.systemCpuLoadPercent ?? 0) >= 75
                              ? 'bg-amber-500'
                              : 'bg-emerald-500'
                        }`}
                        style={{
                          width: `${Math.min(100, runtimeState?.health?.systemCpuLoadPercent ?? 0)}%`,
                        }}
                      />
                    </div>
                    <p className="text-xs text-zinc-400 font-mono tabular-nums">
                      Bot Process · 1m load{' '}
                      {runtimeState?.health
                        ? runtimeState.health.systemLoadAvg1m.toFixed(2)
                        : '0.00'}
                    </p>
                  </div>

                  {/* Bot Uptime */}
                  <div className="p-6 space-y-3">
                    <div className="flex items-center justify-between text-xs text-zinc-400">
                      <span className="inline-flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Bot Uptime</span>
                      </span>
                      <span className="font-mono tabular-nums text-zinc-300">
                        {runtimeState?.pid ? `PID ${runtimeState.pid}` : 'Idle'}
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-2xl font-semibold text-zinc-100">
                      {formatUptime(runtimeState?.health?.botUptimeSeconds ?? 0)}
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          runtimeState?.health?.botActive ? 'bg-emerald-500 w-full' : 'bg-zinc-700 w-0'
                        }`}
                      />
                    </div>
                    <p className="text-xs text-zinc-400 font-mono tabular-nums">
                      {runtimeState?.health?.botActive && runtimeState.startedAt
                        ? `Since ${new Date(runtimeState.startedAt).toLocaleTimeString()}`
                        : runtimeState?.stoppedAt
                          ? `Last stopped ${new Date(runtimeState.stoppedAt).toLocaleTimeString()}`
                          : 'Start bot runtime to begin tracking'}
                    </p>
                  </div>
                </div>
              </section>

              {/* Gateway Probe Card */}
              <section className="p-6 bg-[#111114] border border-zinc-800 rounded-xl space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                  <div>
                    <h2 className="font-display text-lg font-bold text-zinc-100">
                      ZeroAuth Gateway Connection
                    </h2>
                    <p className="mt-1 text-sm text-zinc-400 font-mono break-all">
                      {overview.gateway.url}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleTestGateway}
                    disabled={probing}
                    className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-semibold text-zinc-950 bg-zinc-100 rounded-lg hover:bg-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                  >
                    <RefreshCw
                      className={`w-4 h-4 ${probing ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{probing ? 'Testing...' : 'Test Gateway Connection'}</span>
                  </button>
                </div>

                {!overview.gateway.valid && overview.gateway.error && (
                  <div className="p-3.5 text-sm text-red-300 bg-red-950/40 border border-red-900/60 rounded-lg flex items-center gap-2.5">
                    <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{overview.gateway.error}</span>
                  </div>
                )}

                {probeResult && (
                  <div
                    className={`p-4 rounded-lg border text-sm ${
                      probeResult.ok
                        ? 'bg-emerald-950/30 border-emerald-900/60 text-emerald-200'
                        : 'bg-red-950/40 border-red-900/60 text-red-200'
                    }`}
                  >
                    {probeResult.ok ? (
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                          <span>
                            Connected to <strong>{probeResult.projectName}</strong>
                            {probeResult.projectSlug ? ` (${probeResult.projectSlug})` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-emerald-300">
                          {probeResult.activeKeys !== null &&
                            probeResult.activeKeys !== undefined && (
                              <span>Active Keys: {probeResult.activeKeys}</span>
                            )}
                          {probeResult.totalKeys !== null &&
                            probeResult.totalKeys !== undefined && (
                              <span>Total Keys: {probeResult.totalKeys}</span>
                            )}
                          {probeResult.activeGuildName && (
                            <span>
                              Guild: {probeResult.activeGuildName}
                              {probeResult.failoverSlot
                                ? ` (${probeResult.failoverSlot.toUpperCase()})`
                                : ''}
                            </span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2.5">
                        <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                        <span>{probeResult.error || 'Gateway check failed.'}</span>
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Environment Checklist Table */}
              <section className="bg-[#111114] border border-zinc-800 rounded-xl overflow-hidden">
                <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between gap-4">
                  <div>
                    <h2 className="font-display text-lg font-bold text-zinc-100">
                      Environment Secrets Readiness
                    </h2>
                    <p className="text-xs text-zinc-400 mt-0.5">
                      Secret values remain strictly on the server and are never sent to the
                      browser.
                    </p>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-zinc-800 text-xs text-zinc-400">
                        <th className="py-3 px-6 font-medium">Variable</th>
                        <th className="py-3 px-6 font-medium">Purpose</th>
                        <th className="py-3 px-6 font-medium text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70">
                      {envRows.map((row) => (
                        <tr key={row.key} className="hover:bg-zinc-900/40 transition-colors">
                          <td className="py-3 px-6 font-mono text-xs text-zinc-100 whitespace-nowrap">
                            {row.key}
                          </td>
                          <td className="py-3 px-6 text-zinc-400">{row.purpose}</td>
                          <td className="py-3 px-6 text-right whitespace-nowrap">
                            {row.configured ? (
                              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Configured</span>
                              </span>
                            ) : (
                              <span
                                className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                                  row.required ? 'text-amber-400' : 'text-zinc-400'
                                }`}
                              >
                                <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>{row.required ? 'Required' : 'Optional'}</span>
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {activeTab === 'guilds' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Role Configuration Form */}
              <section className="lg:col-span-5 p-6 bg-[#111114] border border-zinc-800 rounded-xl space-y-5">
                <div>
                  <h2 className="font-display text-lg font-bold text-zinc-100">
                    Configure Guild Roles
                  </h2>
                  <p className="mt-1 text-sm text-zinc-400">
                    Writes directly to <span className="font-mono text-zinc-300">zeroauth-guild-settings.json</span>{' '}
                    used by the Discord bot.
                  </p>
                </div>

                {(overview.configuredGuildIds.mainGuildId ||
                  overview.configuredGuildIds.backupGuildId) && (
                  <div className="flex flex-wrap gap-2">
                    {overview.configuredGuildIds.mainGuildId && (
                      <button
                        type="button"
                        onClick={() =>
                          loadGuildIntoForm(overview.configuredGuildIds.mainGuildId!)
                        }
                        className="px-3 py-1.5 text-xs font-mono text-zinc-200 bg-zinc-900 border border-zinc-700 rounded-md hover:bg-zinc-800 transition-colors"
                      >
                        Use MAIN_GUILD_ID
                      </button>
                    )}
                    {overview.configuredGuildIds.backupGuildId && (
                      <button
                        type="button"
                        onClick={() =>
                          loadGuildIntoForm(overview.configuredGuildIds.backupGuildId!)
                        }
                        className="px-3 py-1.5 text-xs font-mono text-zinc-200 bg-zinc-900 border border-zinc-700 rounded-md hover:bg-zinc-800 transition-colors"
                      >
                        Use BACKUP_GUILD_ID
                      </button>
                    )}
                  </div>
                )}

                <form onSubmit={handleSaveGuildSettings} className="space-y-4">
                  <div>
                    <label
                      htmlFor="guild-id-input"
                      className="block text-xs font-medium text-zinc-300 mb-1.5"
                    >
                      Discord Guild ID (17–20 digits)
                    </label>
                    <input
                      id="guild-id-input"
                      type="text"
                      value={guildIdInput}
                      onChange={(e) => setGuildIdInput(e.target.value)}
                      placeholder="123456789012345678"
                      className="w-full px-3.5 py-2.5 text-sm font-mono bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="buyer-role-input"
                      className="block text-xs font-medium text-zinc-300 mb-1.5"
                    >
                      Script User Role ID (assigned on /redeem)
                    </label>
                    <input
                      id="buyer-role-input"
                      type="text"
                      value={buyerRoleInput}
                      onChange={(e) => setBuyerRoleInput(e.target.value)}
                      placeholder="Optional role snowflake"
                      className="w-full px-3.5 py-2.5 text-sm font-mono bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="verified-role-input"
                      className="block text-xs font-medium text-zinc-300 mb-1.5"
                    >
                      Verified Role ID (assigned on verification / redeem)
                    </label>
                    <input
                      id="verified-role-input"
                      type="text"
                      value={verifiedRoleInput}
                      onChange={(e) => setVerifiedRoleInput(e.target.value)}
                      placeholder="Optional role snowflake"
                      className="w-full px-3.5 py-2.5 text-sm font-mono bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="keygen-roles-input"
                      className="block text-xs font-medium text-zinc-300 mb-1.5"
                    >
                      Certified Staff Role IDs (comma-separated)
                    </label>
                    <input
                      id="keygen-roles-input"
                      type="text"
                      value={keyGenRolesInput}
                      onChange={(e) => setKeyGenRolesInput(e.target.value)}
                      placeholder="Role ID 1, Role ID 2"
                      className="w-full px-3.5 py-2.5 text-sm font-mono bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="guild-project-key-input"
                      className="block text-xs font-medium text-zinc-300 mb-1.5"
                    >
                      Server ZeroAuth Project API Key (optional override)
                    </label>
                    <input
                      id="guild-project-key-input"
                      type="password"
                      autoComplete="off"
                      value={guildProjectKeyInput}
                      onChange={(e) => setGuildProjectKeyInput(e.target.value)}
                      placeholder="Leave blank to keep existing or use /setup in Discord"
                      className="w-full px-3.5 py-2.5 text-sm font-mono bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>

                  {guildFeedback && (
                    <div
                      role="status"
                      className={`px-3.5 py-2.5 text-xs rounded-lg border ${
                        guildFeedback.type === 'success'
                          ? 'bg-emerald-950/30 border-emerald-900/60 text-emerald-300'
                          : 'bg-red-950/40 border-red-900/60 text-red-300'
                      }`}
                    >
                      {guildFeedback.message}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={guildSaving}
                    className="w-full px-4 py-2.5 min-h-[42px] text-sm font-semibold text-zinc-950 bg-zinc-100 rounded-lg hover:bg-white transition-colors disabled:opacity-60"
                  >
                    {guildSaving ? 'Saving...' : 'Save Guild Settings'}
                  </button>
                </form>
              </section>

              {/* Saved Guild Profiles List */}
              <section className="lg:col-span-7 bg-[#111114] border border-zinc-800 rounded-xl overflow-hidden">
                <div className="px-6 py-4 border-b border-zinc-800">
                  <h2 className="font-display text-lg font-bold text-zinc-100">
                    Saved Guild Configurations
                  </h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Server Owners can configure roles & Project API Keys directly via /setup in Discord.
                  </p>
                </div>

                {guildEntries.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <Shield className="w-8 h-8 text-zinc-600 mx-auto" aria-hidden="true" />
                    <p className="text-sm font-medium text-zinc-200">
                      No guild role profiles saved yet
                    </p>
                    <p className="text-xs text-zinc-400 max-w-sm mx-auto">
                      Enter a Discord Guild ID on the left or run{' '}
                      <span className="font-mono text-zinc-300">/setup</span> inside your
                      Discord server to store role mappings and Project API Keys.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-800">
                    {guildEntries.map(([guildId, entry]) => (
                      <div
                        key={guildId}
                        className="p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 hover:bg-zinc-900/30 transition-colors"
                      >
                        <div className="space-y-1.5 min-w-0">
                          <div className="font-mono tabular-nums text-sm font-semibold text-zinc-100">
                            {guildId}
                          </div>
                          <div className="text-xs text-zinc-400 font-mono space-y-0.5">
                            <div>
                              Project Key:{' '}
                              {entry.hasProjectApiKey
                                ? `Encrypted (${entry.projectApiKeyHint ?? 'configured'})`
                                : 'Default bot key'}
                            </div>
                            <div>Script User Role: {entry.buyerRoleId ?? 'Unset'}</div>
                            <div>Verified Role: {entry.verifiedRoleId ?? 'Unset'}</div>
                            <div>
                              Certified Roles:{' '}
                              {entry.allowedKeyGenRoleIds.length > 0
                                ? entry.allowedKeyGenRoleIds.join(', ')
                                : 'Owner only'}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => loadGuildIntoForm(guildId)}
                            className="px-3 py-1.5 text-xs font-medium text-zinc-200 bg-zinc-900 border border-zinc-700 rounded-lg hover:bg-zinc-800 transition-colors"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteGuildSettings(guildId)}
                            aria-label={`Delete settings for guild ${guildId}`}
                            className="p-2 text-zinc-400 hover:text-red-400 hover:bg-red-950/30 rounded-lg transition-colors"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {activeTab === 'commands' && (
            <section className="bg-[#111114] border border-zinc-800 rounded-xl overflow-hidden">
              <div className="p-6 border-b border-zinc-800 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
                <div>
                  <h2 className="font-display text-lg font-bold text-zinc-100">
                    Slash Command Registry
                  </h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Showing <span className="font-mono tabular-nums">{filteredCommands.length}</span>{' '}
                    of <span className="font-mono tabular-nums">{overview.commands.length}</span>{' '}
                    registered Discord commands.
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <div className="relative">
                    <Search
                      className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      value={commandSearch}
                      onChange={(e) => setCommandSearch(e.target.value)}
                      placeholder="Filter commands..."
                      className="w-full sm:w-56 pl-9 pr-3 py-2 text-sm bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>

                  <div className="flex items-center gap-1 p-1 bg-zinc-950 border border-zinc-800 rounded-lg">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'user', label: 'Member' },
                        { id: 'admin', label: 'Owner / Staff' },
                      ] as const
                    ).map((filter) => (
                      <button
                        key={filter.id}
                        type="button"
                        onClick={() => setCommandCategory(filter.id)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                          commandCategory === filter.id
                            ? 'bg-zinc-100 text-zinc-950'
                            : 'text-zinc-400 hover:text-zinc-100'
                        }`}
                      >
                        {filter.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {filteredCommands.length === 0 ? (
                <div className="p-8 text-center text-sm text-zinc-400">
                  No commands match your search query.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-zinc-800 text-xs text-zinc-400">
                        <th className="py-3 px-6 font-medium">Command</th>
                        <th className="py-3 px-6 font-medium">Bot</th>
                        <th className="py-3 px-6 font-medium">Description</th>
                        <th className="py-3 px-6 font-medium">Access Scope</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70">
                      {filteredCommands.map((cmd) => (
                        <tr key={cmd.name} className="hover:bg-zinc-900/40 transition-colors">
                          <td className="py-3.5 px-6 font-mono text-xs text-zinc-100 whitespace-nowrap">
                            {cmd.usage}
                          </td>
                          <td className="py-3.5 px-6 font-mono text-xs text-violet-300 whitespace-nowrap">
                            {cmd.botLabel || 'Main Bot (Public)'}
                          </td>
                          <td className="py-3.5 px-6 text-zinc-300">{cmd.description}</td>
                          <td className="py-3.5 px-6 text-xs text-zinc-400 whitespace-nowrap">
                            {cmd.permissionScope}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {activeTab === 'workers' && (
            <div className="space-y-6">
              {/* Interactive Direct Bot Runtime CLI */}
              <section className="p-6 bg-[#111114] border border-zinc-800 rounded-xl space-y-5">
                <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-3">
                      <h2 className="font-display text-lg font-bold text-zinc-100">
                        Direct Bot Runtime Console
                      </h2>
                      <span
                        className={`text-xs font-medium ${
                          runtimeState?.status === 'running'
                            ? 'text-emerald-400'
                            : runtimeState?.status === 'starting'
                              ? 'text-amber-400'
                              : runtimeState?.status === 'error'
                                ? 'text-red-400'
                                : 'text-zinc-400'
                        }`}
                      >
                        {runtimeState?.status === 'running'
                          ? 'Online'
                          : runtimeState?.status === 'starting'
                            ? 'Starting'
                            : runtimeState?.status === 'error'
                              ? 'Error'
                              : 'Stopped'}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-400 mt-1 font-mono tabular-nums">
                      {runtimeState?.pid
                        ? `PID ${runtimeState.pid} · Started ${new Date(runtimeState.startedAt || '').toLocaleTimeString()}`
                        : runtimeState?.stoppedAt
                          ? `Last stopped ${new Date(runtimeState.stoppedAt).toLocaleTimeString()}${runtimeState.exitCode !== null ? ` · Exit code ${runtimeState.exitCode}` : ''}`
                          : 'Process idle'}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handleToggleBotRuntime}
                      disabled={
                        runtimeActionPending === 'start' ||
                        runtimeActionPending === 'stop'
                      }
                      className={`inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                        isBotActive
                          ? 'bg-red-950/70 text-red-200 border border-red-800 hover:bg-red-900/70'
                          : 'bg-zinc-100 text-zinc-950 hover:bg-white'
                      }`}
                    >
                      {isBotActive ? (
                        <>
                          <PowerOff className="w-4 h-4" aria-hidden="true" />
                          <span>
                            {runtimeActionPending === 'stop'
                              ? 'Stopping...'
                              : 'Turn Bot Off'}
                          </span>
                        </>
                      ) : (
                        <>
                          <Power className="w-4 h-4" aria-hidden="true" />
                          <span>
                            {runtimeActionPending === 'start'
                              ? 'Starting...'
                              : 'Turn Bot On'}
                          </span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={handleToggleAutoRestart}
                      disabled={runtimeActionPending === 'auto-restart'}
                      className={`inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                        runtimeState?.autoRestartEnabled ?? true
                          ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800/70 hover:bg-emerald-950/60'
                          : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                      }`}
                    >
                      <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        Auto-Restart:{' '}
                        {(runtimeState?.autoRestartEnabled ?? true) ? 'On' : 'Off'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleDeployCommands}
                      disabled={runtimeActionPending === 'deploy'}
                      className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-medium text-zinc-200 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      <UploadCloud className="w-4 h-4 text-zinc-400" aria-hidden="true" />
                      <span>
                        {runtimeActionPending === 'deploy'
                          ? 'Deploying...'
                          : 'Deploy Slash Commands'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void fetchRuntimeState()}
                      aria-label="Refresh bot runtime logs"
                      className="inline-flex items-center gap-2 px-3 py-2 min-h-[40px] text-sm font-medium text-zinc-300 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
                    >
                      <RefreshCw className="w-4 h-4" aria-hidden="true" />
                      <span>Refresh</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleClearRuntimeLogs}
                      disabled={runtimeActionPending === 'clear'}
                      className="inline-flex items-center gap-2 px-3 py-2 min-h-[40px] text-sm font-medium text-zinc-300 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      <Eraser className="w-4 h-4" aria-hidden="true" />
                      <span>Clear Logs</span>
                    </button>
                  </div>
                </div>

                {runtimeFeedback && (
                  <div
                    role="status"
                    className={`p-3.5 text-xs rounded-lg border ${
                      runtimeFeedback.type === 'success'
                        ? 'bg-emerald-950/30 border-emerald-900/60 text-emerald-300'
                        : 'bg-red-950/40 border-red-900/60 text-red-300'
                    }`}
                  >
                    {runtimeFeedback.message}
                  </div>
                )}

                <div className="bg-zinc-950 border border-zinc-800 rounded-lg overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-zinc-800 flex items-center justify-between text-xs text-zinc-400">
                    <span>Redacted Runtime Output</span>
                    <span className="font-mono tabular-nums">
                      {runtimeState?.logs.length ?? 0} lines
                    </span>
                  </div>
                  <div className="p-4 h-64 overflow-y-auto font-mono text-xs space-y-1.5">
                    {!runtimeState || runtimeState.logs.length === 0 ? (
                      <div className="h-full flex items-center justify-center text-zinc-500">
                        No runtime output yet. Click Turn Bot On or Deploy Slash Commands to
                        start.
                      </div>
                    ) : (
                      runtimeState.logs.map((entry) => (
                        <div key={entry.id} className="flex items-start gap-3 leading-relaxed">
                          <span className="text-zinc-500 tabular-nums shrink-0">
                            {new Date(entry.timestamp).toLocaleTimeString()}
                          </span>
                          <span
                            className={`shrink-0 w-14 ${
                              entry.stream === 'stderr'
                                ? 'text-red-400'
                                : entry.stream === 'system'
                                  ? 'text-amber-400'
                                  : 'text-emerald-400'
                            }`}
                          >
                            [{entry.stream}]
                          </span>
                          <span className="text-zinc-200 break-all">{entry.text}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </section>

              <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="p-5 bg-[#111114] border border-zinc-800 rounded-xl space-y-2">
                  <h3 className="font-display text-base font-bold text-zinc-100">
                    Onboarding & Failover Worker
                  </h3>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Handles User-Install <span className="font-mono text-zinc-300">/verify &lt;code&gt;</span>{' '}
                    pairing (<span className="font-mono text-zinc-300">claim_bot_attach</span>) across DMs &amp; any chat, polls{' '}
                    <span className="font-mono text-zinc-300">fetch_pending_otps</span>{' '}
                    every{' '}
                    <span className="font-mono tabular-nums text-zinc-200">
                      {overview.workers.onboardingPollIntervalMs / 1000}s
                    </span>
                    , delivers 6-digit OTP verification codes via DM, and triggers Backup Guild failover.
                  </p>
                </div>

                <div className="p-5 bg-[#111114] border border-zinc-800 rounded-xl space-y-2">
                  <h3 className="font-display text-base font-bold text-zinc-100">
                    License Expiry Monitor
                  </h3>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Scans active licenses every{' '}
                    <span className="font-mono tabular-nums text-zinc-200">
                      {overview.workers.expiryCheckIntervalMinutes} min
                    </span>{' '}
                    and notifies members via DM within a{' '}
                    <span className="font-mono tabular-nums text-zinc-200">
                      {overview.workers.expiryWarningHours}h
                    </span>{' '}
                    refresh window.
                  </p>
                </div>

                <div className="p-5 bg-[#111114] border border-zinc-800 rounded-xl space-y-2">
                  <h3 className="font-display text-base font-bold text-zinc-100">
                    Gateway Rate Limiter
                  </h3>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Enforces a{' '}
                    <span className="font-mono tabular-nums text-zinc-200">
                      {overview.gateway.rateLimitPerMin}/min
                    </span>{' '}
                    token bucket cap across interactive slash commands and background
                    workers, respecting upstream <span className="font-mono">Retry-After</span>.
                  </p>
                </div>
              </section>

              {/* Main-Server Specialist Bots Controls & Logs */}
              <section className="p-6 bg-[#111114] border border-zinc-800 rounded-xl space-y-4">
                <div>
                  <h2 className="font-display text-lg font-bold text-zinc-100">
                    Main-Server Specialist Bots (Home Server Only)
                  </h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Each specialist runs as an isolated bot session locked to your configured main/backup server IDs.
                  </p>
                </div>

                <div className="space-y-3">
                  {specialistBots.map((bot) => {
                    const active = bot.status === 'running' || bot.status === 'starting';
                    const pending = specialistPending[bot.key];
                    const logsOpen = Boolean(specialistOpenLogs[bot.key]);
                    const botIcon = SPECIALIST_BOT_ICONS[bot.key];
                    return (
                      <div
                        key={bot.key}
                        className="p-4 bg-zinc-950 border border-zinc-800 rounded-xl space-y-3"
                      >
                        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                          <div className="flex items-start gap-3.5">
                            <img
                              src={botIcon.src}
                              alt={`${bot.name} icon`}
                              referrerPolicy="no-referrer"
                              className="w-11 h-11 rounded-xl border border-zinc-800 bg-black object-cover shrink-0 mt-0.5"
                            />
                            <div className="space-y-1">
                              <div className="flex items-center gap-3">
                                <h3 className="font-display text-sm font-bold text-zinc-100">
                                  {bot.name}
                                </h3>
                              <span
                                className={`text-xs font-medium ${
                                  bot.status === 'running'
                                    ? 'text-emerald-400'
                                    : bot.status === 'starting'
                                      ? 'text-amber-400'
                                      : bot.status === 'error'
                                        ? 'text-red-400'
                                        : 'text-zinc-500'
                                }`}
                              >
                                {bot.status === 'running'
                                  ? 'Online'
                                  : bot.status === 'starting'
                                    ? 'Starting'
                                    : bot.status === 'error'
                                      ? 'Error'
                                      : 'Stopped'}
                              </span>
                            </div>
                            <p className="text-xs text-zinc-400">{bot.description}</p>
                            <p className="text-[11px] font-mono text-zinc-500">
                              Secret: <span className="text-zinc-300">{bot.tokenEnvKey}</span> (
                              {bot.tokenConfigured ? 'configured' : 'missing'})
                              {bot.pid ? ` · PID ${bot.pid}` : ''}
                            </p>
                            {bot.antiNukeSummary && (
                              <p className="text-[11px] font-mono text-zinc-400">
                                Anti-Nuke:{' '}
                                <span
                                  className={
                                    bot.antiNukeSummary.enabled
                                      ? 'text-emerald-400'
                                      : 'text-amber-400'
                                  }
                                >
                                  {bot.antiNukeSummary.enabled ? 'Active' : 'Paused'}
                                </span>
                                {' · '}Snapshots: {bot.antiNukeSummary.snapshotsCount}
                                {' · '}Incidents: {bot.antiNukeSummary.incidentsCount}
                                {bot.antiNukeSummary.latestSnapshotAt
                                  ? ` · Last Backup: ${new Date(bot.antiNukeSummary.latestSnapshotAt).toLocaleString()}`
                                  : ''}
                              </p>
                            )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <a
                              href={botIcon.src}
                              download={botIcon.filename}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-medium text-zinc-300 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 hover:text-zinc-100 transition-colors"
                            >
                              <Download className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Icon</span>
                            </a>
                            <button
                              type="button"
                              disabled={!bot.tokenConfigured || Boolean(pending)}
                              onClick={() =>
                                void handleSpecialistAction(bot.key, active ? 'stop' : 'start')
                              }
                              className={`px-3.5 py-1.5 min-h-[36px] text-xs font-semibold rounded-lg transition-colors disabled:opacity-50 ${
                                active
                                  ? 'bg-red-950/70 text-red-200 border border-red-800 hover:bg-red-900/70'
                                  : 'bg-zinc-100 text-zinc-950 hover:bg-white'
                              }`}
                            >
                              {active ? 'Stop' : 'Start'}
                            </button>
                            <button
                              type="button"
                              disabled={!bot.tokenConfigured || Boolean(pending)}
                              onClick={() => void handleSpecialistAction(bot.key, 'restart')}
                              className="px-3.5 py-1.5 min-h-[36px] text-xs font-medium text-zinc-200 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors disabled:opacity-50"
                            >
                              Restart
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSpecialistOpenLogs((prev) => ({
                                  ...prev,
                                  [bot.key]: !logsOpen,
                                }))
                              }
                              className="px-3.5 py-1.5 min-h-[36px] text-xs font-medium text-zinc-300 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors"
                            >
                              {logsOpen ? 'Hide Logs' : `Logs (${bot.logs.length})`}
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(pending) || bot.logs.length === 0}
                              onClick={() => void handleSpecialistAction(bot.key, 'clear-logs')}
                              className="px-3 py-1.5 min-h-[36px] text-xs font-medium text-zinc-400 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors disabled:opacity-50"
                            >
                              Clear
                            </button>
                          </div>
                        </div>

                        {logsOpen && (
                          <div className="p-3 bg-[#09090B] border border-zinc-800 rounded-lg h-40 overflow-y-auto font-mono text-xs space-y-1">
                            {bot.logs.length === 0 ? (
                              <div className="h-full flex items-center justify-center text-zinc-500">
                                No specialist runtime logs yet.
                              </div>
                            ) : (
                              bot.logs.map((entry) => (
                                <div key={entry.id} className="flex items-start gap-2">
                                  <span className="text-zinc-500 tabular-nums shrink-0">
                                    {new Date(entry.timestamp).toLocaleTimeString()}
                                  </span>
                                  <span
                                    className={
                                      entry.stream === 'stderr'
                                        ? 'text-red-400 shrink-0'
                                        : entry.stream === 'system'
                                          ? 'text-amber-400 shrink-0'
                                          : 'text-emerald-400 shrink-0'
                                    }
                                  >
                                    [{entry.stream}]
                                  </span>
                                  <span className="text-zinc-200 break-all">{entry.text}</span>
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="p-6 bg-[#111114] border border-zinc-800 rounded-xl space-y-4">
                <div>
                  <h2 className="font-display text-lg font-bold text-zinc-100">
                    Standalone Shell CLI Commands
                  </h2>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Optional terminal commands to run the Public Main Bot or individual Main-Server Specialist Bots directly.
                  </p>
                </div>

                <div className="space-y-3">
                  {[
                    {
                      id: 'deploy',
                      label: 'Deploy Slash Commands (Main + Configured Specialists)',
                      cmd: 'npm run bot:deploy',
                    },
                    {
                      id: 'start',
                      label: 'Start Public Main Licensing Bot',
                      cmd: 'npm run bot:start',
                    },
                    {
                      id: 'security',
                      label: 'Start Security & AutoMod Bot (Main Server Only)',
                      cmd: 'npm run bot:security',
                    },
                    {
                      id: 'support',
                      label: 'Start Support, Tickets & Setup Bot (Main Server Only)',
                      cmd: 'npm run bot:support',
                    },
                    {
                      id: 'community',
                      label: 'Start Community, Status & Events Bot (Main Server Only)',
                      cmd: 'npm run bot:community',
                    },
                    {
                      id: 'ai',
                      label: 'Start AI Assistant Bot (ZeroAuth X ModelDock, Main Server Only)',
                      cmd: 'npm run bot:ai',
                    },
                  ].map((item) => (
                    <div
                      key={item.id}
                      className="p-3.5 bg-zinc-950 border border-zinc-800 rounded-lg flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0">
                        <div className="text-xs text-zinc-400">{item.label}</div>
                        <code className="block mt-1 font-mono text-sm text-zinc-100 truncate">
                          {item.cmd}
                        </code>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopy(item.id, item.cmd)}
                        aria-label={`Copy ${item.cmd}`}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-zinc-200 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
                      >
                        {copiedKey === item.id ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          )}
        </main>
      </div>

      {/* Floating Action Button Group */}
      <div
        className="fixed bottom-5 right-5 z-40 flex flex-col items-end gap-2.5"
        aria-label="Quick Console Actions"
      >
        <AnimatePresence>
          {fabToast && (
            <motion.div
              initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              role="status"
              className={`px-3.5 py-2 text-xs font-medium rounded-lg border shadow-xl ${
                fabToast.type === 'success'
                  ? 'bg-[#111114] border-emerald-800/80 text-emerald-300'
                  : 'bg-[#111114] border-red-800/80 text-red-300'
              }`}
            >
              {fabToast.message}
            </motion.div>
          )}
        </AnimatePresence>

        <div className="flex flex-col sm:flex-row items-end sm:items-center gap-1.5 p-1.5 bg-[#111114]/95 backdrop-blur-md border border-zinc-700/80 rounded-xl shadow-2xl">
          <AnimatePresence initial={false}>
            {fabExpanded && (
              <motion.div
                initial={
                  prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.96 }
                }
                animate={{ opacity: 1, scale: 1 }}
                exit={
                  prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }
                }
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                className="flex flex-col sm:flex-row items-stretch sm:items-center gap-1.5"
              >
                <button
                  type="button"
                  onClick={handleForceRefreshStats}
                  disabled={fabPending !== null}
                  className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-xs font-medium text-zinc-100 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 text-zinc-400 ${fabPending === 'refresh' ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>
                    {fabPending === 'refresh' ? 'Refreshing...' : 'Force Refresh Stats'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleClearCache}
                  disabled={fabPending !== null}
                  className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-xs font-medium text-zinc-100 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                >
                  <Eraser className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
                  <span>{fabPending === 'cache' ? 'Clearing...' : 'Clear Cache'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleRestartBotService(true)}
                  disabled={fabPending !== null || runtimeActionPending === 'restart'}
                  className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-xs font-semibold text-zinc-950 bg-zinc-100 rounded-lg hover:bg-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                >
                  <RotateCw
                    className={`w-3.5 h-3.5 ${fabPending === 'restart' ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>
                    {fabPending === 'restart' ? 'Restarting...' : 'Restart Bot Service'}
                  </span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>

          <button
            type="button"
            onClick={() => setFabExpanded((prev) => !prev)}
            aria-expanded={fabExpanded}
            aria-label={fabExpanded ? 'Collapse quick actions' : 'Expand quick actions'}
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-medium text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            {fabExpanded ? (
              <ChevronDown className="w-4 h-4" aria-hidden="true" />
            ) : (
              <>
                <Zap className="w-4 h-4 text-zinc-200" aria-hidden="true" />
                <span>Quick Actions</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
