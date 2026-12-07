import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type { AuthStatus } from '../types';

interface PublicGateViewProps {
  authStatus: AuthStatus | null;
  statusLoading: boolean;
  onAuthenticated: (token: string, expiresAt: number) => void;
}

const HEADLINE_WORDS = ['There', 'is', 'nothing', 'for', 'you'];

const PUNISHMENT_MESSAGES = [
  'Nice try. Put that console away — there is nothing for you here.',
  'Still trying to crack inside the console? Everything protected lives strictly on the server.',
  'Third strike. Keep poking around and your access stays locked on cooldown.',
  'Tampering denied. Zero secrets exist in client code — stop wasting your time.',
];

export function PublicGateView({
  authStatus,
  statusLoading,
  onAuthenticated,
}: PublicGateViewProps) {
  const prefersReducedMotion = useReducedMotion();
  const [modalOpen, setModalOpen] = useState(false);
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Punishment / anti-tamper state
  const [punishmentStrikes, setPunishmentStrikes] = useState(0);
  const [punishmentReason, setPunishmentReason] = useState<string | null>(null);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const devtoolsOpenRef = useRef(false);

  const isClaimMode = authStatus !== null && !authStatus.configured;

  const triggerPunishment = useCallback((reason: string, applyCooldownSec = 0) => {
    setPunishmentStrikes((prev) => {
      const next = prev + 1;
      const msg =
        PUNISHMENT_MESSAGES[Math.min(next - 1, PUNISHMENT_MESSAGES.length - 1)];
      console.warn(
        `%c[PUNISHMENT #${next}] %c${msg} (${reason})`,
        'color: #ef4444; font-weight: 800; font-size: 14px;',
        'color: #fca5a5; font-size: 12px;',
      );
      return next;
    });
    setPunishmentReason(reason);
    if (applyCooldownSec > 0) {
      setCooldownSeconds((prev) => Math.max(prev, applyCooldownSec));
    }
  }, []);

  // Print big console deterrent banner for anyone opening DevTools
  useEffect(() => {
    console.log(
      '%cSTOP! THERE IS NOTHING FOR YOU HERE.',
      'color: #ef4444; font-size: 28px; font-weight: 900; letter-spacing: -0.02em;',
    );
    console.log(
      '%cTrying to crack inside the browser console will get you nowhere. All protected routes and credentials stay strictly on the server.',
      'color: #e4e4e7; font-size: 13px; background: #18181b; padding: 6px 10px; border-left: 3px solid #ef4444;',
    );
  }, []);

  // Cooldown countdown timer
  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  // Intercept DevTools / source-inspect shortcuts and right-click on locked screen
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (typeof event.key !== 'string') {
        return;
      }

      if (event.key === 'Escape' && modalOpen) {
        setModalOpen(false);
        setErrorMessage(null);
        return;
      }

      const key = event.key.toLowerCase();
      const ctrlOrMeta = event.ctrlKey || event.metaKey;
      const isInspectShortcut =
        event.key === 'F12' ||
        (ctrlOrMeta && event.shiftKey && (key === 'i' || key === 'j' || key === 'c')) ||
        (event.metaKey && event.altKey && (key === 'i' || key === 'j' || key === 'c')) ||
        (ctrlOrMeta && key === 'u');

      if (isInspectShortcut) {
        event.preventDefault();
        event.stopPropagation();
        triggerPunishment('Console / inspector shortcut blocked', 5);
      }
    };

    const handleContextMenu = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      event.preventDefault();
      triggerPunishment('Context menu inspection blocked');
    };

    const checkDockedDevTools = () => {
      if (window.innerWidth < 520) return;
      const widthGap = window.outerWidth - window.innerWidth;
      const heightGap = window.outerHeight - window.innerHeight;
      const suspectedOpen = widthGap > 240 || heightGap > 240;
      if (suspectedOpen && !devtoolsOpenRef.current) {
        devtoolsOpenRef.current = true;
        triggerPunishment('Browser developer console detected');
      } else if (!suspectedOpen) {
        devtoolsOpenRef.current = false;
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener('resize', checkDockedDevTools);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('resize', checkDockedDevTools);
    };
  }, [modalOpen, triggerPunishment]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);

    if (cooldownSeconds > 0) {
      setErrorMessage(`Locked out for ${cooldownSeconds}s due to tampering attempts.`);
      return;
    }

    if (!passcode.trim()) {
      setErrorMessage('Enter an access passcode.');
      return;
    }

    if (isClaimMode) {
      if (passcode.trim().length < 8) {
        setErrorMessage('Passcode must be at least 8 characters long.');
        return;
      }
      if (passcode.trim() !== confirmPasscode.trim()) {
        setErrorMessage('Passcodes do not match.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = isClaimMode ? '/api/auth/claim' : '/api/auth/login';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: passcode.trim() }),
      });

      const payload = (await response.json().catch(() => null)) as
        | { token?: string; expiresAt?: number; error?: string }
        | null;

      if (!response.ok || !payload?.token || !payload.expiresAt) {
        setErrorMessage(payload?.error || 'Authentication failed.');
        if (response.status === 401 || response.status === 429) {
          triggerPunishment(
            response.status === 429
              ? 'Server rate-limit triggered'
              : 'Invalid passcode attempt',
            response.status === 429 ? 30 : 10,
          );
          if (response.status === 429) {
            setModalOpen(false);
          }
        }
        return;
      }

      setPasscode('');
      setConfirmPasscode('');
      setModalOpen(false);
      onAuthenticated(payload.token, payload.expiresAt);
    } catch {
      setErrorMessage('Unable to reach authentication server.');
    } finally {
      setSubmitting(false);
    }
  };

  const activePunishmentMessage =
    punishmentStrikes > 0
      ? PUNISHMENT_MESSAGES[Math.min(punishmentStrikes - 1, PUNISHMENT_MESSAGES.length - 1)]
      : null;

  return (
    <div className="relative min-h-screen bg-[#09090B] text-zinc-100 flex flex-col overflow-hidden">
      {/* Subtle architectural hairline grid */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-[0.045]"
        style={{
          backgroundImage:
            'linear-gradient(to right, #ffffff 1px, transparent 1px), linear-gradient(to bottom, #ffffff 1px, transparent 1px)',
          backgroundSize: '64px 64px',
        }}
      />

      {/* Minimal Top Bar Contract */}
      <header className="relative z-10 w-full max-w-6xl mx-auto px-6 py-5 flex items-center justify-between gap-8 border-b border-zinc-900">
        <span className="font-display text-lg font-bold tracking-tight text-zinc-100 whitespace-nowrap shrink-0">
          ZeroAuth
        </span>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => {
              setErrorMessage(null);
              setModalOpen(true);
            }}
            disabled={statusLoading || cooldownSeconds > 0}
            className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-medium text-zinc-100 bg-zinc-900 border border-zinc-800 rounded-lg hover:bg-zinc-800 hover:border-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Lock className="w-4 h-4 text-zinc-400" aria-hidden="true" />
            <span>
              {cooldownSeconds > 0 ? `Locked (${cooldownSeconds}s)` : 'Operator Access'}
            </span>
          </button>
        </div>
      </header>

      {/* Main Centered Big Animated Text */}
      <main className="relative z-10 flex-1 flex flex-col items-center justify-center px-6 py-16 text-center">
        <div className="max-w-5xl mx-auto flex flex-col items-center">
          {/* Punishment Alert Callout on Main Screen */}
          <AnimatePresence mode="wait">
            {activePunishmentMessage && (
              <motion.div
                key={punishmentStrikes}
                initial={
                  prefersReducedMotion
                    ? { opacity: 1 }
                    : { opacity: 0, x: -10, scale: 0.98 }
                }
                animate={
                  prefersReducedMotion
                    ? { opacity: 1 }
                    : { opacity: 1, x: [0, -8, 8, -4, 4, 0], scale: 1 }
                }
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
                role="alert"
                className="mb-8 w-full max-w-2xl px-5 py-4 bg-red-950/60 border border-red-800/80 rounded-xl text-left flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
              >
                <div className="flex items-start gap-3">
                  <ShieldAlert
                    className="w-5 h-5 text-red-400 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <div className="space-y-1">
                    <div className="text-sm font-semibold text-red-200">
                      {activePunishmentMessage}
                    </div>
                    <div className="text-xs text-red-300/80 font-mono tabular-nums">
                      Strike {punishmentStrikes}
                      {punishmentReason ? ` · ${punishmentReason}` : ''}
                      {cooldownSeconds > 0 ? ` · Cooldown ${cooldownSeconds}s` : ''}
                    </div>
                  </div>
                </div>

                {cooldownSeconds === 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setPunishmentReason(null);
                      setPunishmentStrikes(0);
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-red-200 bg-red-900/50 border border-red-800 rounded-lg hover:bg-red-900 transition-colors whitespace-nowrap shrink-0 self-start sm:self-center"
                  >
                    Dismiss
                  </button>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          <h1
            className="font-display font-extrabold tracking-[-0.035em] leading-[0.98] text-balance select-none"
            style={{ fontSize: 'clamp(3rem, 9.2vw, 7.25rem)' }}
          >
            <span className="inline-flex flex-wrap items-center justify-center gap-x-[0.28em] gap-y-1">
              {HEADLINE_WORDS.map((word, index) => (
                <motion.span
                  key={word}
                  initial={
                    prefersReducedMotion
                      ? { opacity: 1, y: 0 }
                      : { opacity: 0, y: 36, filter: 'blur(8px)' }
                  }
                  animate={
                    prefersReducedMotion
                      ? { opacity: 1, y: 0 }
                      : {
                          opacity: [1, 0.72, 1],
                          y: [0, -6, 0],
                          filter: 'blur(0px)',
                        }
                  }
                  transition={
                    prefersReducedMotion
                      ? { duration: 0 }
                      : {
                          opacity: {
                            duration: 3.6,
                            repeat: Infinity,
                            ease: 'easeInOut',
                            delay: 0.9 + index * 0.22,
                          },
                          y: {
                            duration: 3.6,
                            repeat: Infinity,
                            ease: 'easeInOut',
                            delay: 0.9 + index * 0.22,
                          },
                          filter: {
                            duration: 0.7,
                            ease: [0.16, 1, 0.3, 1],
                            delay: index * 0.08,
                          },
                        }
                  }
                  className={`inline-block bg-clip-text text-transparent pb-2 ${
                    punishmentStrikes > 0
                      ? 'bg-gradient-to-b from-red-100 via-red-300 to-red-700'
                      : 'bg-gradient-to-b from-white via-zinc-100 to-zinc-500'
                  }`}
                >
                  {word}
                </motion.span>
              ))}
            </span>
          </h1>

          {/* Animated Underline Sweeper */}
          <motion.div
            aria-hidden="true"
            initial={prefersReducedMotion ? { scaleX: 1, opacity: 0.5 } : { scaleX: 0, opacity: 0 }}
            animate={
              prefersReducedMotion
                ? { scaleX: 1, opacity: 0.5 }
                : { scaleX: [0.35, 1, 0.35], opacity: [0.25, 0.75, 0.25] }
            }
            transition={
              prefersReducedMotion
                ? { duration: 0 }
                : {
                    duration: 4.5,
                    repeat: Infinity,
                    ease: 'easeInOut',
                  }
            }
            className={`mt-6 h-px w-56 sm:w-80 bg-gradient-to-r from-transparent to-transparent origin-center ${
              punishmentStrikes > 0 ? 'via-red-400' : 'via-zinc-300'
            }`}
          />

          <motion.p
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.45, ease: [0.16, 1, 0.3, 1] }}
            className="mt-8 max-w-md text-sm sm:text-base text-zinc-400 leading-relaxed"
          >
            Protected workspace. Content and bot controls are restricted to authorized
            operators.
          </motion.p>

          <motion.div
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.55, ease: [0.16, 1, 0.3, 1] }}
            className="mt-8"
          >
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setModalOpen(true);
              }}
              disabled={statusLoading || cooldownSeconds > 0}
              className="inline-flex items-center gap-2.5 px-6 py-3 min-h-[44px] text-sm font-semibold text-zinc-950 bg-zinc-100 rounded-lg hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <KeyRound className="w-4 h-4" aria-hidden="true" />
              <span>
                {cooldownSeconds > 0
                  ? `Access Locked (${cooldownSeconds}s)`
                  : isClaimMode
                    ? 'Claim Operator Access'
                    : 'Sign In to Console'}
              </span>
            </button>
          </motion.div>
        </div>
      </main>

      {/* Quiet Footer */}
      <footer className="relative z-10 w-full max-w-6xl mx-auto px-6 py-5 border-t border-zinc-900 flex items-center justify-between text-xs text-zinc-500">
        <span>ZeroAuth</span>
        <span>Access Restricted</span>
      </footer>

      {/* Operator Unlock / First-Run Claim Modal */}
      <AnimatePresence>
        {modalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="auth-dialog-title"
          >
            <motion.div
              initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="w-full max-w-md bg-[#111114] border border-zinc-800 rounded-xl p-6 shadow-2xl"
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2
                    id="auth-dialog-title"
                    className="font-display text-xl font-bold text-zinc-100"
                  >
                    {isClaimMode ? 'Set Operator Passcode' : 'Operator Authentication'}
                  </h2>
                  <p className="mt-1 text-sm text-zinc-400">
                    {isClaimMode
                      ? 'First-run setup: claim this workspace with a passcode (min 8 characters). Setting ADMIN_ACCESS_PASSCODE in Secrets overrides this.'
                      : 'Enter your operator passcode to unlock the ZeroAuth Bot console.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setModalOpen(false);
                    setErrorMessage(null);
                  }}
                  aria-label="Close authentication dialog"
                  className="p-2 text-zinc-400 hover:text-zinc-100 rounded-lg hover:bg-zinc-800 transition-colors"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>

              <form onSubmit={handleSubmit} className="mt-6 space-y-4">
                <div>
                  <label
                    htmlFor="operator-passcode"
                    className="block text-xs font-medium text-zinc-300 mb-1.5"
                  >
                    {isClaimMode ? 'New Passcode' : 'Passcode'}
                  </label>
                  <div className="relative">
                    <input
                      id="operator-passcode"
                      type={showPasscode ? 'text' : 'password'}
                      autoFocus
                      autoComplete={isClaimMode ? 'new-password' : 'current-password'}
                      value={passcode}
                      onChange={(e) => setPasscode(e.target.value)}
                      placeholder={
                        isClaimMode ? 'Minimum 8 characters' : 'Enter operator passcode'
                      }
                      className="w-full px-3.5 py-2.5 pr-10 text-sm bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPasscode((prev) => !prev)}
                      aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-zinc-500 hover:text-zinc-200"
                    >
                      {showPasscode ? (
                        <EyeOff className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <Eye className="w-4 h-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                {isClaimMode && (
                  <div>
                    <label
                      htmlFor="operator-passcode-confirm"
                      className="block text-xs font-medium text-zinc-300 mb-1.5"
                    >
                      Confirm Passcode
                    </label>
                    <input
                      id="operator-passcode-confirm"
                      type={showPasscode ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={confirmPasscode}
                      onChange={(e) => setConfirmPasscode(e.target.value)}
                      placeholder="Re-enter passcode"
                      className="w-full px-3.5 py-2.5 text-sm bg-zinc-950 border border-zinc-800 rounded-lg text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>
                )}

                {errorMessage && (
                  <div
                    role="alert"
                    className="px-3.5 py-2.5 text-xs font-medium text-red-300 bg-red-950/50 border border-red-900/70 rounded-lg"
                  >
                    {errorMessage}
                  </div>
                )}

                <div className="pt-2 flex items-center justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setModalOpen(false);
                      setErrorMessage(null);
                    }}
                    className="px-4 py-2 min-h-[40px] text-sm font-medium text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800/70 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="inline-flex items-center gap-2 px-5 py-2 min-h-[40px] text-sm font-semibold text-zinc-950 bg-zinc-100 rounded-lg hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                  >
                    <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                    <span>
                      {submitting
                        ? 'Verifying...'
                        : isClaimMode
                          ? 'Claim & Unlock'
                          : 'Unlock Console'}
                    </span>
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
