import { useCallback, useEffect, useState } from 'react';
import { OperatorConsole } from './components/OperatorConsole';
import { PublicGateView } from './components/PublicGateView';
import type { AuthStatus, ProtectedOverview } from './types';

export default function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);

  // Session Bearer token lives strictly in React memory (never localStorage/sessionStorage)
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null);
  const [overview, setOverview] = useState<ProtectedOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);

  const loadAuthStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await fetch('/api/auth/status');
      if (res.ok) {
        const data = (await res.json()) as AuthStatus;
        setAuthStatus(data);
      }
    } catch {
      // Keep null state if server unavailable
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const fetchProtectedOverview = useCallback(async (token: string) => {
    setOverviewLoading(true);
    try {
      const res = await fetch('/api/protected/overview', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        setSessionToken(null);
        setSessionExpiresAt(null);
        setOverview(null);
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as ProtectedOverview;
        setOverview(data);
      }
    } finally {
      setOverviewLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAuthStatus();
  }, [loadAuthStatus]);

  useEffect(() => {
    if (!sessionExpiresAt) return;
    const msUntilExpiry = sessionExpiresAt - Date.now();
    if (msUntilExpiry <= 0) {
      setSessionToken(null);
      setSessionExpiresAt(null);
      setOverview(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setSessionToken(null);
      setSessionExpiresAt(null);
      setOverview(null);
    }, msUntilExpiry);
    return () => window.clearTimeout(timer);
  }, [sessionExpiresAt]);

  const handleAuthenticated = async (token: string, expiresAt: number) => {
    setSessionToken(token);
    setSessionExpiresAt(expiresAt);
    await fetchProtectedOverview(token);
  };

  const handleLock = async () => {
    const activeToken = sessionToken;
    setSessionToken(null);
    setSessionExpiresAt(null);
    setOverview(null);
    if (activeToken) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${activeToken}` },
        });
      } catch {
        // Session cleared in client memory regardless
      }
    }
    void loadAuthStatus();
  };

  const handleUnauthorized = () => {
    setSessionToken(null);
    setSessionExpiresAt(null);
    setOverview(null);
    void loadAuthStatus();
  };

  if (sessionToken && overview) {
    return (
      <OperatorConsole
        token={sessionToken}
        overview={overview}
        onRefreshOverview={() => fetchProtectedOverview(sessionToken)}
        onLock={handleLock}
        onUnauthorized={handleUnauthorized}
      />
    );
  }

  if (sessionToken && overviewLoading) {
    return (
      <div className="min-h-screen bg-[#09090B] text-zinc-100 flex items-center justify-center p-6">
        <div className="text-sm font-medium text-zinc-400">
          Verifying access and loading protected console...
        </div>
      </div>
    );
  }

  return (
    <PublicGateView
      authStatus={authStatus}
      statusLoading={statusLoading}
      onAuthenticated={handleAuthenticated}
    />
  );
}
