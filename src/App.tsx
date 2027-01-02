import React, { useState, useEffect, lazy, useRef } from 'react';
import { useFocusTrap } from './hooks/useFocusTrap';
import { apiUrl, safeJson, fetchWithTimeout } from './lib/api';
import { motion, MotionConfig } from 'motion/react';
import type {
  AppState,
  CashAccount,
  BankCard,
  Income,
  Expense,
  Debt,
  Transaction,
  AppNotification,
  CategoryIncome,
  CategoryExpense,
  CreditCardPurchase,
  CreditCardInstallmentPayment,
  Subscription,
  LoanGiven,
  LoanSettlement,
  Charge,
  AppTab,
  TransactionUpdate,
} from './types';
import { DEFAULT_APP_STATE } from './initialData';
import {
  exportStateAsJSON,
  generateUniqueId,
  todayLocal,
  saveStateToStorage,
  loadStateFromStorage,
  savePreRestoreBackup,
  isStateDirty,
  recordDeletions,
} from './utils';
import { addMoney, subtractMoney, compareMoney, formatMoney } from './lib/money';
import {
  calculateInstallmentFee,
  calculateMonthlyPayment,
  generateInstallmentSchedule,
  isCardEligibleForInstallment,
} from './lib/installments';
import { maybeRollCard, runCycleRollover, paymentsInCycle, cycleAnchor, deductionDate } from './lib/creditCards';
import { authSession } from './services/authSession';
import { Search, Bell, CircleDot, CloudOff, Sun, Moon, Settings } from 'lucide-react';

import { Brand, Navigation, WorkspaceMenu } from './components/Navigation';
import { QuickActionModal } from './components/dashboard/QuickActionModal';
import EmailLogin from './components/EmailLogin';
import NotificationDrawer from './components/NotificationDrawer';
const ProfileSection = lazy(() => import('./components/ProfileSection'));
const SettingsModal = lazy(() => import('./components/SettingsModal'));
const TransactionEditModal = lazy(() => import('./components/TransactionEditModal'));
import { CommandPalette } from './components/CommandPalette';
import { BottomNavigation } from './components/BottomNavigation';

// Heavy tab sections are code-split (loaded on demand) to speed up initial load.
const BudgetsSection = lazy(() => import('./components/BudgetsSection'));
const GoalsSection = lazy(() => import('./components/GoalsSection'));
const CashCardManagement = lazy(() => import('./components/CashCardManagement'));
const InflowsOutflows = lazy(() => import('./components/InflowsOutflows'));
const SubscriptionManagement = lazy(() => import('./components/SubscriptionManagement'));
const DebtTracker = lazy(() => import('./components/DebtTracker'));
const LoansTracker = lazy(() => import('./components/LoansTracker'));
const TransferFunds = lazy(() => import('./components/TransferFunds'));
const CreditCardManagement = lazy(() => import('./components/CreditCardManagement'));
const ReportsCentre = lazy(() => import('./components/ReportsCentre'));
const Dashboard = lazy(() => import('./components/Dashboard'));
import LazyTab from './components/LazyTab';
import {
  getSupabaseConfig,
  cloudRevisionChanged,
  syncStateToSupabase,
  isEmailLoadedFromCloud,
  syncStateFromSupabase,
  forceCancelCardInSupabase,
  resetLoadedFromCloud,
  ensureSupabaseConfigFromBackend,
} from './supabase';
import { useNotifications } from './context/NotificationContext';
import { useTheme } from './context/ThemeContext';
import type { AppLockStatus } from './lib/appLock';
import {
  getAppLockStatus,
  checkTrustedDevice,
  issueTrustedDevice,
  resetPin,
  resolveIdleTimeoutSeconds,
} from './lib/appLock';
import { useIdleAutoLock } from './hooks/useIdleAutoLock';
import LockScreen from './components/LockScreen';
import { calculateNetWorth } from './utils';
import { toMinorUnits } from './lib/money';
import {
  validateData,
  CashAccountSchema,
  BankCardSchema,
  TransactionSchema,
  DebtSchema,
  SubscriptionSchema,
  LedgerRestorePayloadSchema,
} from './validators';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { logger } from './lib/logger';
import { deriveSyncStatus, type SyncPhase } from './lib/syncStatus';

import { beginEdit, conflictMessage } from './lib/ledgerVersion';
import SyncReview from './components/SyncReview';

const LEDGER_COLLECTION_FIELDS = [
  'cashAccounts',
  'cards',
  'creditCards',
  'creditCardPurchases',
  'incomes',
  'expenses',
  'debts',
  'transactions',
  'notifications',
  'subscriptions',
  'loansGiven',
  'budgets',
  'savingsGoals',
  'creditCardInstallments',
  'creditCardInstallmentPayments',
] as const;

// Sanitize an imported ledger collection: keep only records that are plain
// objects carrying a non-empty string id. Anything else is dropped so malformed
// backups cannot poison the ledger or the cloud push that follows an import.
function validateMoneyAmount(amount: number): boolean {
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0;
}

function validateOptionalCharge(charge: number): boolean {
  return typeof charge === 'number' && Number.isFinite(charge) && charge >= 0;
}

function sanitizeImportedList(value: unknown): { records: Record<string, unknown>[]; dropped: number } {
  if (!Array.isArray(value)) return { records: [], dropped: 1 };
  const records: Record<string, unknown>[] = [];
  let dropped = 0;
  for (const item of value) {
    const id = (item as Record<string, unknown>).id;
    if (
      item !== null &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      typeof id === 'string' &&
      id.trim() !== ''
    ) {
      records.push(item as Record<string, unknown>);
    } else {
      dropped++;
    }
  }
  return { records, dropped };
}

// Boot dedupe: React 18 StrictMode double-invokes effects in development,
// which used to fire the whole verify-session → sync chain twice on every
// cold load (visible as duplicate API calls and doubled boot latency).
let bootChainStarted = false;

// A pending ledger must stay intact. Merging by id can apply a payment
// without its balance change, or resurrect deleted payments.
const hydrationInFlight = { current: false };
function hasWallet(state: AppState, type: 'cash' | 'card', id: string) {
  return type === 'card'
    ? state.cards.some((c) => c.id === id && !c.isCanceled)
    : state.cashAccounts.some((c) => c.id === id);
}
export default function App() {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- showConfirm kept for the pending app-lock confirm flow
  const { showConfirm, showToast } = useNotifications();
  const { theme, toggleTheme } = useTheme();
  const { isOnline, isSupabaseReachable } = useOnlineStatus(getSupabaseConfig().url);
  // 1. Core State
  const [state, setState] = useState<AppState>(DEFAULT_APP_STATE);
  const [isUnlocked, setIsUnlocked] = useState(false);
  // Google SSO profile (name + photo) captured at sign-in; seeded into the
  // user profile once, and only if it is still the untouched placeholder.
  const pendingGoogleProfile = useRef<{ name?: string; picture?: string } | null>(null);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  // App-lock gate state. Written by determineAppLock at boot, the idle re-lock
  // timer, and the SettingsModal refresh; read by the LockScreen early return.
  const [isAppLocked, setIsAppLocked] = useState(false);
  const [isAppLockInit, setIsAppLockInit] = useState(false);
  const [appLockStatus, setAppLockStatus] = useState<AppLockStatus | null>(null);
  const openSms = useRef(false);
  const [reviewExpanded, expandReview] = useState(false);
  const [activeTab, setActiveTab] = useState<AppTab>('dashboard');
  const [quickEntry, setQuickEntry] = useState<'expense' | 'income' | null>(null);
  const [walletAction, setWalletAction] = useState<'transfer' | 'card' | null>(null);
  function showTransfer() {
    setActiveTab('accounts');
    setWalletAction('transfer');
  }
  useEffect(() => {
    if (!isUnlocked || isAppLocked) return;
    const openSearch = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 'k' &&
        !document.querySelector('[aria-modal="true"],dialog[open],#notification-sheet')
      ) {
        event.preventDefault();
        setIsCommandPaletteOpen(true);
      }
    };
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, [isUnlocked, isAppLocked]);
  const [isNavCollapsed, setIsNavCollapsed] = useState(false);

  // Modals & Panels Toggles
  const [isNotifOpen, setIsNotifOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const profileRef = useFocusTrap<HTMLDivElement>(isProfileOpen, () => setIsProfileOpen(false));
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [editingTransactionId, setEditingTransactionId] = useState<string | null>(null);
  const ledgerGeneration = useRef(0);
  const [userEmail, setUserEmail] = useState<string>('');
  useEffect(() => {
    const gp = pendingGoogleProfile.current;
    if (!gp || !isUnlocked) return;
    const up = state.userProfile;
    if (up?.avatarUrl || (up?.name && up.name !== 'User')) {
      pendingGoogleProfile.current = null;
      return;
    }
    setState((prev) => {
      const p = prev.userProfile;
      if (p?.avatarUrl || (p?.name && p.name !== 'User')) return prev;
      return {
        ...prev,
        userProfile: {
          name: gp.name || p?.name || 'User',
          email: p?.email && p.email !== 'user@example.com' ? p.email : userEmail || p?.email || '',
          avatarUrl: gp.picture,
        },
      };
    });
  }, [isUnlocked, state.userProfile, userEmail]);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);

  // Supabase real-time status tracker
  const [realtimeSyncStatus, setRealtimeSyncStatus] = useState<SyncPhase>('idle');
  const [realtimeSyncError, setRealtimeSyncError] = useState<string | null>(null);

  // Single source of truth for how sync is presented: the avatar dot, the header
  // pill and the footer all read this, so they can never disagree about whether
  // the user's data is safe.
  const syncView = deriveSyncStatus({
    phase: realtimeSyncStatus,
    isOnline,
    isReachable: isSupabaseReachable,
    error: realtimeSyncError,
  });

  const reconcileSubscriptionsWithTransactions = (
    subscriptions: Subscription[],
    transactions: Transaction[],
  ): Subscription[] => {
    if (!subscriptions || !transactions) return subscriptions || [];
    return subscriptions.map((sub) => {
      if (sub.status === 'Cancelled') return sub;

      let currentDueDate = sub.dueDate;
      let lastPaid = sub.lastPaidDate;
      let paymentMethodId = sub.paymentMethodId;
      let paymentMethodType = sub.paymentMethodType;

      // Find all expense transactions matching this subscription
      const matchingTx = transactions.filter((t) => {
        if (t.type !== 'expense') return false;

        const lowerTitle = (t.title || '').toLowerCase().trim();
        const lowerSubName = (sub.name || '').toLowerCase().trim();

        // Exact, containing, or common variations
        const isNameMatch =
          lowerTitle === lowerSubName ||
          lowerTitle.includes(lowerSubName) ||
          lowerSubName.includes(lowerTitle) ||
          lowerTitle.replace(/subscription\s*(settle|payment)?:?\s*/g, '') === lowerSubName;

        return isNameMatch;
      });

      // Sort matching transactions by date ascending, so we can process payments in chronological order
      const sortedTx = [...matchingTx].sort((a, b) => (a.date || '').localeCompare(b.date || ''));

      // Process each transaction to see if it qualifies to advance the due date
      for (const tx of sortedTx) {
        if (!tx.date) continue;

        const txTime = new Date(tx.date).getTime();
        const dueTime = new Date(currentDueDate).getTime();

        // Window is [-15 days, 25 days] around the due date
        const diffDays = (txTime - dueTime) / (1000 * 60 * 60 * 24);

        if (diffDays >= -15 && diffDays <= 25) {
          // Advance currentDueDate by cycle
          const dueObj = new Date(currentDueDate);
          if (sub.billingCycle === 'Monthly') {
            dueObj.setMonth(dueObj.getMonth() + 1);
          } else {
            dueObj.setFullYear(dueObj.getFullYear() + 1);
          }
          currentDueDate = dueObj.toISOString().split('T')[0];
          lastPaid = tx.date;
          paymentMethodId = tx.accountId;
          paymentMethodType = tx.accountType;
        }
      }

      return {
        ...sub,
        dueDate: currentDueDate,
        lastPaidDate: lastPaid,
        paymentMethodId,
        paymentMethodType,
      };
    });
  };

  const migrateStateCards = (loadedState: AppState): AppState => {
    if (!loadedState) return loadedState;
    const nextState = { ...loadedState };

    // A positive credit balance can be a real overpayment. Keep its sign.
    // 2. Normalizing "Other font-sans" category typo to "Other"
    if (nextState.transactions) {
      nextState.transactions = nextState.transactions.map((t) => {
        if (t.category === 'Other font-sans') {
          return { ...t, category: 'Other' };
        }
        return t;
      });
    }

    if (nextState.expenses) {
      nextState.expenses = nextState.expenses.map((e) => {
        if ((e.category as string) === 'Other font-sans') {
          return { ...e, category: 'Other' };
        }
        return e;
      });
    }

    if (nextState.subscriptions) {
      nextState.subscriptions = nextState.subscriptions.map((s) => {
        if ((s.category as string) === 'Other font-sans') {
          return { ...s, category: 'Other' };
        }
        return s;
      });
    }

    if (nextState.budgets) {
      nextState.budgets = nextState.budgets.map((b) => {
        if ((b.category as string) === 'Other font-sans') {
          return { ...b, category: 'Other' };
        }
        return b;
      });
    }

    // 3. Auto-reconcile subscriptions with transactions on state pull/migration
    if (nextState.subscriptions && nextState.transactions) {
      nextState.subscriptions = reconcileSubscriptionsWithTransactions(nextState.subscriptions, nextState.transactions);
    }

    return nextState;
  };

  // App Lock: decide whether this account needs the lock-screen gate.
  // Returns true when the app-lock screen must be shown.
  const determineAppLock = async (email: string): Promise<boolean> => {
    try {
      const [status, trusted] = await Promise.all([getAppLockStatus(email), checkTrustedDevice()]);
      setAppLockStatus(status);
      const enabled = !!status?.appLockEnabled;
      // Always-ask mode overrides the trusted-device shortcut, so a remembered
      // browser still has to unlock on every app open.
      const alwaysLockOnOpen = !!status?.lockOnOpen;
      if (enabled && (alwaysLockOnOpen || !trusted.trusted)) {
        setIsAppLocked(true);
        return true;
      }
      setIsAppLocked(false);
      return false;
    } catch (err) {
      logger.warn('App-lock check failed, defaulting to no lock:', err);
      setIsAppLocked(false);
      return false;
    }
  };

  // Idle auto-lock: re-locks the vault after the configured timeout (seconds
  // take precedence over minutes). Trusted devices only skip the boot gate —
  // they still get idle-locked.
  const { notifyActivity } = useIdleAutoLock({
    enabled: isUnlocked && !isAppLocked && !!appLockStatus?.appLockEnabled,
    timeoutSeconds: resolveIdleTimeoutSeconds(appLockStatus),
    onLock: () => setIsAppLocked(true),
  });

  const handleAppLockUnlocked = () => {
    setIsAppLocked(false);
    setAppLockStatus((prev) => (prev ? { ...prev, failedAttempts: 0, lockedUntil: null } : prev));
    notifyActivity();
    showToast('Vault unlocked.', 'success');
    // Re-read status so idle-timeout changes made elsewhere (another device,
    // or while this tab sat on the lock screen) arm the hook with fresh values.
    void getAppLockStatus(userEmail)
      .then((s) => {
        if (s) setAppLockStatus(s);
      })
      .catch(() => {});
    if (!appLockStatus?.lockOnOpen) {
      void issueTrustedDevice(userEmail).catch((err) => {
        logger.warn('Could not issue trusted-device cookie:', err);
      });
    }
  };

  // Single logout authority. Clearing localStorage is not enough: the httpOnly
  // session_token and app_lock_trust cookies can only be expired server-side,
  // otherwise the boot verify-session silently logs the user back in and the
  // vault PIN becomes the only gate after a "logout".
  const performLogout = () => {
    const token = authSession.getToken();
    void fetchWithTimeout(apiUrl('/api/auth/logout'), {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({}),
    }).catch(() => {
      /* offline logout: local reset still applies; the cookie expires on its own */
    });
    localStorage.removeItem('auth_user_email');
    localStorage.removeItem('auth_session_token');
    localStorage.removeItem('auth_device_token');
    authSession.clear();
    ledgerGeneration.current++;
    hydrationInFlight.current = false;
    resetLoadedFromCloud();
    setState(DEFAULT_APP_STATE);
    setIsAppLocked(false);
    setAppLockStatus(null);
    setIsUnlocked(false);
  };

  const handleAppLockSwitchAccount = () => {
    performLogout();
  };

  const handleAppLockForgotPin = async () => {
    const r = await resetPin(userEmail);
    if (r.ok) {
      setIsAppLocked(false);
      notifyActivity();
      setAppLockStatus((prev) => (prev ? { ...prev, pinEnabled: false, hasPin: false } : prev));
      showToast('App-lock PIN cleared — set a new one in Settings → App Lock.', 'success');
    } else {
      showToast(r.error || 'Failed to reset the app-lock PIN.', 'error');
    }
  };

  // Verify remembered device on mount
  useEffect(() => {
    // StrictMode double-mounts effects in dev — run the boot chain once.
    if (bootChainStarted) return;
    bootChainStarted = true;
    const verifyDevice = async () => {
      // Load system-provided environments on mount to ensure fresh configuration matches backend
      try {
        const vRes = await fetchWithTimeout(
          apiUrl('/api/auth/verify-session'),
          {
            credentials: 'include',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          },
          6000, // session-verification request timeout budget
        );
        const vData = await safeJson(vRes);
        if (
          vData?.success &&
          typeof vData.token === 'string' &&
          vData.token &&
          typeof vData.email === 'string' &&
          vData.email
        ) {
          const activeToken = vData.token;
          const email = vData.email;
          authSession.setToken(activeToken);
          authSession.setEmail(email);
          setUserEmail(email);

          // APP-LOCK GATE: resolve the lock decision while the auth spinner is
          // still up ("Checking app locks…") so a locked account never paints
          // ledger DOM. determineAppLock falls open on any error; the 4s race
          // cap keeps a dead backend from stalling cold start.
          setIsAppLockInit(true);
          await Promise.race([
            determineAppLock(email),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 4000)),
          ]);
          setIsAppLockInit(false);

          // FAST PAINT: unlock immediately using the local mirror instead of
          // waiting for the full cloud round-trip (verify-session → 14-table
          // pull with retry backoff routinely took 10s+ on slow links). The
          // sync safety guard (isEmailLoadedFromCloud) still blocks auto-push
          // until a pull succeeds, so painting early cannot clobber cloud data.
          const localAtLogin = loadStateFromStorage(DEFAULT_APP_STATE, email);
          const localState = migrateStateCards(localAtLogin);
          setState(localState);
          setIsUnlocked(true);
          setIsCheckingAuth(false);

          // BACKGROUND HYDRATION: cloud pull + config + app-lock now run
          // without blocking the UI. If the user edits while this is in
          // flight, keep the local edit intact.
          const generation = ++ledgerGeneration.current;
          hydrationInFlight.current = true;

          void (async () => {
            try {
              await ensureSupabaseConfigFromBackend();

              const result = await syncStateFromSupabase(email, {
                localAtLogin,
                isCurrent: () => generation === ledgerGeneration.current,
              });
              if (generation !== ledgerGeneration.current) return;
              hydrationInFlight.current = false;
              if (result.success && result.state) {
                const cloud = migrateStateCards(result.state);
                setState((prev) => (isStateDirty(email) ? { ...prev } : cloud));
              } else {
                setRealtimeSyncStatus('error');
                setRealtimeSyncError(result.error || 'Could not load the cloud ledger.');
              }
            } catch (err) {
              hydrationInFlight.current = false;
              logger.warn('Background hydration failed (app stays on local mirror):', err);
            }
          })();
        } else {
          logger.warn('Session invalid or expired:', vData?.error);
          authSession.clear();
          setIsUnlocked(false);
          setIsAppLocked(false);
          setIsAppLockInit(false);
        }
      } catch (err) {
        logger.warn('Fatal error verifying session token:', err);
        setIsUnlocked(false);
      }
      setIsCheckingAuth(false);
    };

    verifyDevice();
    // Mount-only boot gate: migrateStateCards is a stable component-scoped
    // function; the session check must run exactly once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Scroll to the top of the page when the active tab/view changes
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    const mainEl = document.getElementById('full-workspace-view');
    if (mainEl) {
      mainEl.scrollTop = 0;
    }
  }, [activeTab]);

  // Synchronize state with Storage whenever it edits
  const updateState = (updater: (prev: AppState) => AppState) => {
    // Mark unsynced at edit time, not at push time. The push is debounced and
    // may never run (tab killed, offline, safety guard), and between the edit
    // and a confirmed server write the local copy is the only place this change
    // exists. Without a synchronous durable flag here, the next boot would see
    // a clean mirror and let the older cloud copy overwrite it.
    beginEdit(userEmail);
    setState((oldState) => {
      const nextState = updater(oldState);
      const sanitizedTransactions = nextState.transactions;

      // Reconcile subscriptions automatically with updated transactions
      const reconciledSubscriptions = reconcileSubscriptionsWithTransactions(
        nextState.subscriptions || [],
        sanitizedTransactions,
      );

      return {
        ...nextState,
        subscriptions: reconciledSubscriptions,
        transactions: sanitizedTransactions,
      };
    });
  };

  // Automatic background push to Supabase if config exists and auto-sync is checked
  useEffect(() => {
    if (!isUnlocked) {
      setRealtimeSyncStatus('idle');
      return;
    }

    const { url, key, autoSync } = getSupabaseConfig();

    if (!url || !key) {
      setRealtimeSyncStatus('disabled');
      return;
    }

    if (!autoSync) {
      setRealtimeSyncStatus('disabled');
      return;
    }

    if (!isStateDirty(userEmail)) {
      if (isEmailLoadedFromCloud(userEmail)) setRealtimeSyncStatus('synced');
      return;
    }
    if (hydrationInFlight.current || !isEmailLoadedFromCloud(userEmail)) return;
    setRealtimeSyncStatus('syncing');
    setRealtimeSyncError(null);
    let cancelled = false;
    const syncTimeout = setTimeout(() => {
      if (!userEmail) return;
      if (!isStateDirty(userEmail)) {
        setRealtimeSyncStatus('synced');
        return;
      }
      // Wait for the first successful cloud pull before any push; the hydration
      // setState re-fires this effect once isEmailLoadedFromCloud flips true.
      if (!isEmailLoadedFromCloud(userEmail)) {
        setRealtimeSyncStatus('idle');
        return;
      }
      syncStateToSupabase(userEmail, state)
        .then((res) => {
          if (cancelled) return;
          if (!res.success) {
            logger.warn('Real-time Supabase Auto-sync warned:', res.error);
            setRealtimeSyncStatus('error');
            setRealtimeSyncError(res.error || 'Failed to sync check RLS/Table');
          } else {
            setRealtimeSyncStatus('synced');
            setRealtimeSyncError(null);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          logger.error('Real-time Supabase Auto-sync failed:', err);
          setRealtimeSyncStatus('error');
          setRealtimeSyncError(err.message || 'Database error.');
        });
    }, 1500);

    return () => {
      cancelled = true;
      clearTimeout(syncTimeout);
    };
  }, [state, isSettingsOpen, isUnlocked, userEmail, isOnline, isSupabaseReachable]);

  // Local-first durability: mirror state to localStorage the moment it changes.
  // This write is deliberately NOT debounced. A debounced mirror is worthless on
  // mobile, where a swiped-away tab is killed without any unload hook firing, so
  // edits made in the trailing window would be lost from every layer at once.
  // The mirror is the safety net that lets the next boot replay offline edits.
  useEffect(() => {
    if (!isUnlocked) return;
    saveStateToStorage(state, userEmail);
  }, [state, isUnlocked, userEmail]);

  // Update-state and toast are recreated every render, so capture the current
  // versions in refs — the rollover interval can then stay mounted without
  // re-subscribing on every render while still writing through fresh versions.
  const updateStateRef = useRef(updateState);
  updateStateRef.current = updateState;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  // Automatic credit-card cycle rollover. On the deduction day — the 15th of
  // the month that contains the card's due date (see DEDUCTION_DAY) — the
  // ended cycle closes: revolving interest is applied to any carried balance
  // and the legacy late fee (Rs. 1,200 or 5% of the minimum) is added when the
  // minimum went unpaid. The due date advances one month, the minimum is
  // recomputed on the new balance, and the charges are recorded as
  // credit_card_charge transactions. Each card + deduction date rolls exactly
  // once (deduplicated via the rollover referenceId embedded in those
  // transactions).
  useEffect(() => {
    if (!isUnlocked || !isOnline || !isSupabaseReachable) return;

    const applyRollovers = () => {
      if (hydrationInFlight.current || !isEmailLoadedFromCloud(userEmail)) return;
      const today = todayLocal();
      const seen = new Set(
        (state.transactions || [])
          .filter((t) => t.type === 'credit_card_charge' && t.referenceId)
          .map((t) => t.referenceId),
      );

      const nowIso = new Date().toISOString();
      const nextTransactions: Transaction[] = [];
      let cards = state.cards;
      const cycledNames: string[] = [];
      let hadLateFee = false;

      for (const card of state.cards) {
        if (!card.dueDate) continue;
        const cycleEnd = deductionDate(card.dueDate);
        if (seen.has(`rollover::${card.id}::${cycleEnd}`)) continue;
        const roll = runCycleRollover(card, state.transactions, today);
        if (!roll || roll.charges.length === 0) continue;

        seen.add(`rollover::${card.id}::${cycleEnd}`);
        const charges = roll.charges.map((c, i) => ({ ...c, id: `chg::${card.id}::${cycleEnd}::${i}` }));

        for (const c of charges) {
          nextTransactions.push({
            id: generateUniqueId('trans'),
            type: 'credit_card_charge',
            title: c.name,
            amount: c.amount,
            date: c.appliedDate,
            category: 'Bank Charges & Interest',
            accountId: card.id,
            accountType: 'card',
            referenceId: `rollover::${card.id}::${cycleEnd}`,
            updated_at: nowIso,
            updatedAt: nowIso,
          });
        }

        if (roll.charges.some((c) => c.type === 'Late Payment Fee')) hadLateFee = true;
        cycledNames.push(card.cardName || card.id);

        cards = cards.map((c) =>
          c.id === card.id
            ? {
                ...c,
                currentBalance: roll.currentBalance,
                dueDate: roll.dueDate,
                minPayment: roll.minPayment,
                charges: [...(c.charges || []), ...charges],
              }
            : c,
        );
      }

      if (nextTransactions.length === 0) return;

      updateStateRef.current((prev) => {
        const prevSeen = new Set(
          (prev.transactions || [])
            .filter((t) => t.type === 'credit_card_charge' && t.referenceId)
            .map((t) => t.referenceId),
        );
        if (nextTransactions.every((t) => prevSeen.has(t.referenceId || ''))) return prev;
        return { ...prev, cards, transactions: [...nextTransactions, ...prev.transactions] };
      });

      showToastRef.current(
        'info',
        hadLateFee
          ? `Cycles closed: ${cycledNames.join(', ')} — revolving interest and late fees applied.`
          : `Cycles closed: ${cycledNames.join(', ')} — revolving interest applied.`,
      );
    };

    applyRollovers();
    const interval = window.setInterval(applyRollovers, 60000);

    return () => window.clearInterval(interval);
  }, [state, isUnlocked, isOnline, isSupabaseReachable, userEmail]);

  // Refresh a clean mirror when returning to a device. Never overwrite an edit
  // made while the request was outstanding or compete with a manual pull.
  useEffect(() => {
    if (!isUnlocked || !userEmail || isSettingsOpen) return;
    let stopped = false;
    let reading = false;
    const refresh = async () => {
      if (reading || document.hidden || hydrationInFlight.current || !getSupabaseConfig().autoSync) return;
      if (isStateDirty(userEmail) && isEmailLoadedFromCloud(userEmail)) return;
      const generation = ledgerGeneration.current;
      reading = true;
      try {
        const result = await syncStateFromSupabase(userEmail, {
          isCurrent: () => !stopped && generation === ledgerGeneration.current,
        });
        if (stopped || generation !== ledgerGeneration.current) return;
        if (result.success && result.state) {
          const cloud = migrateStateCards(result.state);
          setState((prev) => (isStateDirty(userEmail) ? { ...prev } : cloud));
        } else {
          setRealtimeSyncStatus('error');
          setRealtimeSyncError(result.error || 'Refresh failed.');
        }
      } finally {
        reading = false;
      }
    };
    // Keep foreground devices current even when nobody switches tabs.
    const timer = window.setInterval(() => {
      if (
        !navigator.onLine ||
        reading ||
        document.hidden ||
        hydrationInFlight.current ||
        !getSupabaseConfig().autoSync ||
        isStateDirty(userEmail)
      )
        return;
      void cloudRevisionChanged(userEmail).then((changed) => {
        if (!stopped && changed && !isStateDirty(userEmail)) void refresh();
      });
    }, 45000);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
    // migrateStateCards only uses the input ledger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isUnlocked, userEmail, isSettingsOpen]);

  // Flush on leave. beforeunload is the wrong tool for mobile: iOS Safari and
  // Android Chrome do not fire it when a tab is swiped away or the app is
  // backgrounded — the page is frozen and killed with no unload hook at all.
  // visibilitychange->hidden and pagehide are the events that actually fire on
  // those platforms, so the durable mirror write happens there. The network push
  // is strictly best-effort: an async request issued while the page is dying may
  // never complete, which is exactly why the localStorage mirror plus the dirty
  // marker (replayed on next boot) carry the real durability guarantee.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!isUnlocked) return;

    const flush = () => {
      saveStateToStorage(state, userEmail);
      if (
        !userEmail ||
        !isOnline ||
        !isSupabaseReachable ||
        !isStateDirty(userEmail) ||
        !getSupabaseConfig().autoSync ||
        hydrationInFlight.current
      )
        return;
      if (!isEmailLoadedFromCloud(userEmail)) return;
      void syncStateToSupabase(userEmail, state).catch(() => {});
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };

    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [state, isUnlocked, userEmail, isOnline, isSupabaseReachable]);

  // Budgets & Savings goals action logic
  const handleUpdateBudgetLimit = (id: string, limit: number) => {
    updateState((prev) => {
      const updatedBudgets = (prev.budgets || []).map((b) => (b.id === id ? { ...b, limit } : b));
      return { ...prev, budgets: updatedBudgets };
    });
  };

  const handleAddBudget = (category: CategoryExpense, limit: number, icon: string) => {
    const existing = (state.budgets || []).find((b) => b.category === category);
    if (existing) {
      showToast(`Budget allocation for ${category} already exists. Adjusting limit.`, 'warning');
      return;
    }
    const newBudget = {
      id: 'b' + Date.now(),
      category,
      limit,
      spent: 0,
      icon,
      subBreakdown: [],
    };
    updateState((prev) => ({
      ...prev,
      budgets: [...(prev.budgets || []), newBudget],
    }));
    showToast(`Monitoring created for category: ${category}`, 'success');
  };

  const handleRemoveBudget = (id: string) => {
    updateState((prev) => {
      const updatedBudgets = (prev.budgets || []).filter((b) => b.id !== id);
      return { ...prev, budgets: updatedBudgets };
    });
  };

  const handleAddGoal = (name: string, target: number, targetDate: string) => {
    const newGoal = {
      id: 'g' + Date.now(),
      name,
      target,
      current: 0,
      targetDate,
    };
    updateState((prev) => ({
      ...prev,
      savingsGoals: [...(prev.savingsGoals || []), newGoal],
    }));
    showToast(`Savings Jar: ${name} established!`, 'success');
  };

  const handleModifyGoalFunds = (id: string, amount: number, cashAccountId: string | null) => {
    const factor = amount > 0 ? -1 : 1; // saving (amount > 0) decrements wallet, withdrawing (amount < 0) increments wallet
    const absAmount = Math.abs(amount);

    const targetGoal = (state.savingsGoals || []).find((g) => g.id === id);
    if (!targetGoal) return;

    if (cashAccountId) {
      const account = state.cashAccounts.find((a) => a.id === cashAccountId);
      if (account && factor < 0 && compareMoney(account.balance, absAmount) < 0) {
        showToast('Insufficient wallet reserves for allocation transfer', 'error');
        return;
      }
    }

    updateState((prev) => {
      let finalCashAccounts = prev.cashAccounts;
      if (cashAccountId) {
        const account = prev.cashAccounts.find((a) => a.id === cashAccountId);
        if (account) {
          const newBal = addMoney(account.balance, amount);
          finalCashAccounts = prev.cashAccounts.map((a) => (a.id === cashAccountId ? { ...a, balance: newBal } : a));
        }
      }

      const updatedGoals = (prev.savingsGoals || []).map((g) => {
        if (g.id === id) {
          const newCurrent = Math.max(0, (toMinorUnits(g.current) + toMinorUnits(amount)) / 100);
          return { ...g, current: newCurrent };
        }
        return g;
      });

      return {
        ...prev,
        cashAccounts: finalCashAccounts,
        savingsGoals: updatedGoals,
      };
    });

    showToast(
      amount > 0 ? 'Reserves transferred into savings jar' : 'Reserves returned back to liquid wallet',
      'success',
    );
  };

  const handleRemoveGoal = (id: string) => {
    updateState((prev) => {
      const updatedGoals = (prev.savingsGoals || []).filter((g) => g.id !== id);
      return { ...prev, savingsGoals: updatedGoals };
    });
  };

  const handleClearAllBudgets = () => {
    updateState((prev) => {
      return { ...prev, budgets: [] };
    });
    showToast('All spending envelopes deleted successfully', 'success');
  };

  const handleClearAllGoals = () => {
    updateState((prev) => {
      return { ...prev, savingsGoals: [] };
    });
    showToast('All savings jars deleted successfully', 'success');
  };

  // 2. FINANCIAL IMPLEMENTATION LOGICS (SMART AUTOMATION RULES)

  // Rule: Add Income Inflow
  const handleAddIncome = (
    amount: number,
    date: string,
    source: string,
    category: CategoryIncome,
    targetAccountId: string,
    targetType: 'cash' | 'card',
  ) => {
    const eligible =
      targetType === 'card'
        ? state.cards.some((c) => c.id === targetAccountId && !c.isFrozen && !c.isCanceled)
        : state.cashAccounts.some((c) => c.id === targetAccountId);
    if (!eligible) {
      showToast('error', 'Choose an active account.');
      return false;
    }
    const incomeId = generateUniqueId('inc');
    const transactionId = generateUniqueId('trans');

    const nowIso = new Date().toISOString();

    const newIncome: Income = {
      id: incomeId,
      amount,
      date,
      source,
      category,
      targetAccountId,
      targetType,
      updated_at: nowIso,
      updatedAt: nowIso,
    };

    const newTransaction: Transaction = {
      id: transactionId,
      type: 'income',
      title: source,
      amount,
      date,
      category,
      accountId: targetAccountId,
      accountType: targetType,
      referenceId: incomeId,
      updated_at: nowIso,
      updatedAt: nowIso,
    };

    const validation = validateData(TransactionSchema, newTransaction);
    if (!validation.success) {
      showToast(validation.error, 'error');
      return false;
    }

    updateState((prev) => {
      // 1. Increment target account balances
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      if (targetType === 'cash') {
        updatedCash = updatedCash.map((c) =>
          c.id === targetAccountId ? { ...c, balance: (toMinorUnits(c.balance) + toMinorUnits(amount)) / 100 } : c,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === targetAccountId
            ? { ...c, currentBalance: (toMinorUnits(c.currentBalance) + toMinorUnits(amount)) / 100 }
            : c,
        );
      }

      // 2. Draft Transaction Record
      const nameOfTarget =
        targetType === 'cash'
          ? prev.cashAccounts.find((x) => x.id === targetAccountId)?.name || 'Cash'
          : prev.cards.find((x) => x.id === targetAccountId)?.cardName || 'Bank Card';

      const newTransaction: Transaction = {
        id: transactionId,
        type: 'income',
        title: source,
        amount,
        date,
        category,
        accountId: targetAccountId,
        accountType: targetType,
        referenceId: incomeId,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      // 3. Optional balance threshold triggers
      const newNotif: AppNotification = {
        id: `nt-${Date.now()}`,
        type: 'system',
        message: `Ledger balanced: Income of ${prev.currency} ${amount.toLocaleString()} credited to ${nameOfTarget}.`,
        date: todayLocal(),
        read: false,
      };

      return {
        ...prev,
        incomes: [...prev.incomes, newIncome],
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: [newTransaction, ...prev.transactions],
        notifications: [newNotif, ...prev.notifications],
      };
    });
    return true;
  };

  // Rule: Add Expense / Invoice
  const handleAddExpense = (
    title: string,
    description: string,
    amount: number,
    date: string,
    category: CategoryExpense,
    paymentMethodId: string,
    paymentMethodType: 'cash' | 'card',
    bankCharge: number = 0,
  ) => {
    const source =
      paymentMethodType === 'card'
        ? state.cards.find((c) => c.id === paymentMethodId && !c.isCanceled && !c.isFrozen)
        : state.cashAccounts.find((c) => c.id === paymentMethodId);
    if (!source || !Number.isFinite(bankCharge) || bankCharge < 0) {
      showToast('error', 'Check the selected account and fee.');
      return false;
    }
    const available =
      'balance' in source
        ? source.balance
        : source.currentBalance + (source.cardType === 'Credit' ? (source.limit ?? 0) : 0);
    if (compareMoney(available, addMoney(amount, bankCharge)) < 0) {
      showToast('error', 'Insufficient funds including fees.');
      return false;
    }
    const expenseId = generateUniqueId('exp');
    const transactionId = generateUniqueId('trans');

    const nowIso = new Date().toISOString();

    const newExpense: Expense = {
      id: expenseId,
      title,
      description,
      amount,
      date,
      category,
      paymentMethodId,
      paymentMethodType,
      updated_at: nowIso,
      updatedAt: nowIso,
    };

    const newTransaction: Transaction = {
      id: transactionId,
      type: 'expense',
      title,
      amount,
      date,
      category,
      accountId: paymentMethodId,
      accountType: paymentMethodType,
      referenceId: expenseId,
      charge: bankCharge > 0 ? bankCharge : undefined,
      updated_at: nowIso,
      updatedAt: nowIso,
    };

    const validation = validateData(TransactionSchema, newTransaction);
    if (!validation.success) {
      showToast(validation.error, 'error');
      return false;
    }

    updateState((prev) => {
      // 1. Deduct target account balances
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];
      const newAlertNotifications: AppNotification[] = [];

      const totalDeductionCents = toMinorUnits(amount) + toMinorUnits(bankCharge);

      if (paymentMethodType === 'cash') {
        updatedCash = updatedCash.map((c) => {
          if (c.id === paymentMethodId) {
            const nextVal = (toMinorUnits(c.balance) - totalDeductionCents) / 100;
            if (nextVal < 5000) {
              newAlertNotifications.push({
                id: `nt-alert-${Date.now()}`,
                type: 'alert',
                message: `Low balance alert! ${c.name} is critically low: ${prev.currency} ${nextVal.toLocaleString()}`,
                date: todayLocal(),
                read: false,
              });
            }
            return { ...c, balance: nextVal };
          }
          return c;
        });
      } else {
        updatedCards = updatedCards.map((c) => {
          if (c.id === paymentMethodId) {
            const isCredit = c.cardType === 'Credit';
            const nextVal = (toMinorUnits(c.currentBalance) - totalDeductionCents) / 100;

            const isLow = isCredit ? c.limit !== undefined && c.limit + nextVal < 1000 : nextVal < 10000;

            if (isLow) {
              const alertMsg = isCredit
                ? `Credit card alert! Card ${c.cardName} available credit is low: ${prev.currency} ${((c.limit ?? 0) + nextVal).toLocaleString()}`
                : `Low balance alert! Card ${c.cardName} balance is low: ${prev.currency} ${nextVal.toLocaleString()}`;
              newAlertNotifications.push({
                id: `nt-alert-${Date.now()}`,
                type: 'alert',
                message: alertMsg,
                date: todayLocal(),
                read: false,
              });
            }
            return { ...c, currentBalance: nextVal };
          }
          return c;
        });
      }

      // 2. Draft Transaction Record
      const newTransaction: Transaction = {
        id: transactionId,
        type: 'expense',
        title,
        amount,
        date,
        category,
        accountId: paymentMethodId,
        accountType: paymentMethodType,
        referenceId: expenseId,
        charge: bankCharge > 0 ? bankCharge : undefined,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const newExpenses = [...prev.expenses, newExpense];
      const newTransactions = [newTransaction];

      if (bankCharge > 0) {
        const chargeExpenseId = generateUniqueId('exp-charge');
        const chargeTransactionId = generateUniqueId('trans-charge');

        const chargeExpense: Expense = {
          id: chargeExpenseId,
          title: `Bank Charge: ${title}`,
          description: `Automatic bank charge fee for: ${title}`,
          amount: bankCharge,
          date,
          category: 'Bank Charges & Interest',
          paymentMethodId,
          paymentMethodType,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const chargeTransaction: Transaction = {
          id: chargeTransactionId,
          type: 'expense',
          title: `Bank Charge: ${title}`,
          amount: bankCharge,
          date,
          category: 'Bank Charges & Interest',
          accountId: paymentMethodId,
          accountType: paymentMethodType,
          referenceId: chargeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.push(chargeExpense);
        newTransactions.push(chargeTransaction);
      }

      return {
        ...prev,
        expenses: newExpenses,
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: [...newTransactions, ...prev.transactions],
        notifications: [...newAlertNotifications, ...prev.notifications],
      };
    });
    return true;
  };

  // Rule: Debt Registered
  const handleAddDebt = (debtData: Omit<Debt, 'id' | 'payments' | 'remainingAmount'>, postedDate = todayLocal()) => {
    const debtId = `debt-${Date.now()}`;
    const nowIso = new Date().toISOString();
    const newDebt: Debt = {
      ...debtData,
      id: debtId,
      remainingAmount: debtData.totalAmount,
      payments: [],
      status: debtData.totalAmount === 0 ? 'Fully Repaid' : 'Active',
      updated_at: nowIso,
      updatedAt: nowIso,
    };

    const validation = validateData(DebtSchema, newDebt);
    if (!validation.success) {
      showToast(validation.error, 'error');
      return false;
    }

    updateState((prev) => {
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];
      const newTransactions = [...prev.transactions];

      if (debtData.accountId && debtData.accountType) {
        if (debtData.accountType === 'cash') {
          updatedCash = updatedCash.map((c) =>
            c.id === debtData.accountId ? { ...c, balance: addMoney(c.balance, debtData.totalAmount) } : c,
          );
        } else {
          updatedCards = updatedCards.map((c) =>
            c.id === debtData.accountId
              ? { ...c, currentBalance: addMoney(c.currentBalance, debtData.totalAmount) }
              : c,
          );
        }

        // Add transaction for incoming liability funds
        const txId = `tx_debt_in_${Date.now()}`;
        const newTx: Transaction = {
          id: txId,
          type: 'financing',
          title: `Borrowed: ${debtData.debtSource}`,
          amount: debtData.totalAmount,
          date: postedDate,
          category: 'Other',
          accountId: debtData.accountId,
          accountType: debtData.accountType,
          referenceId: debtId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };
        newTransactions.unshift(newTx);
      }

      const newNotif: AppNotification = {
        id: `nt-${Date.now()}`,
        type: 'reminder',
        message: `Debt due alert set! Repay principal ${prev.currency} ${debtData.totalAmount.toLocaleString()} to ${debtData.debtSource} before ${debtData.dueDate}.`,
        date: todayLocal(),
        read: false,
      };

      return {
        ...prev,
        debts: [...prev.debts, newDebt],
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: newTransactions,
        notifications: [newNotif, ...prev.notifications],
      };
    });
    return true;
  };

  const handleDeleteDebt = (debtId: string) => {
    recordDeletions(userEmail, [debtId]);
    updateState((prev) => {
      const debtToDelete = prev.debts.find((d) => d.id === debtId);
      if (!debtToDelete) return prev;

      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      // 1. Reverse initial balance addition
      if (debtToDelete.accountId && debtToDelete.accountType) {
        if (debtToDelete.accountType === 'cash') {
          updatedCash = updatedCash.map((c) =>
            c.id === debtToDelete.accountId ? { ...c, balance: subtractMoney(c.balance, debtToDelete.totalAmount) } : c,
          );
        } else {
          updatedCards = updatedCards.map((c) =>
            c.id === debtToDelete.accountId
              ? { ...c, currentBalance: subtractMoney(c.currentBalance, debtToDelete.totalAmount) }
              : c,
          );
        }
      }

      // 2. Reverse any payments made on this debt
      if (debtToDelete.payments && debtToDelete.payments.length > 0) {
        debtToDelete.payments.forEach((p) => {
          if (p.paidFromType === 'cash') {
            updatedCash = updatedCash.map((c) =>
              c.id === p.paidFromId ? { ...c, balance: addMoney(c.balance, p.amount) } : c,
            );
          } else {
            updatedCards = updatedCards.map((c) =>
              c.id === p.paidFromId ? { ...c, currentBalance: addMoney(c.currentBalance, p.amount) } : c,
            );
          }
        });
      }

      // 3. Remove transactions referencing this debt or any of its payments
      const paymentIds = (debtToDelete.payments || []).map((p) => p.id);
      const updatedTransactions = prev.transactions.filter(
        (tx) => tx.referenceId !== debtId && !paymentIds.includes(tx.referenceId || ''),
      );

      const newNotif: AppNotification = {
        id: `nt_del_debt_${Date.now()}`,
        type: 'system',
        message: `Liability to ${debtToDelete.debtSource} was deleted. Balance adjustments successfully reversed.`,
        date: todayLocal(),
        read: false,
      };

      return {
        ...prev,
        debts: prev.debts.filter((d) => d.id !== debtId),
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: updatedTransactions,
        notifications: [newNotif, ...prev.notifications],
      };
    });
  };

  // Loans Receivables Actions
  const handleAddLoan = (
    loanData: Omit<LoanGiven, 'id' | 'remainingAmount' | 'status' | 'settlements'>,
    bankCharge: number = 0,
  ) => {
    const loanId = `loan_given_${Date.now()}`;
    const nowIso = new Date().toISOString();
    const newLoan: LoanGiven = {
      ...loanData,
      id: loanId,
      remainingAmount: loanData.totalAmount,
      status: 'Active',
      settlements: [],
      updated_at: nowIso,
      updatedAt: nowIso,
    };

    updateState((prev) => {
      if (loanData.sourceAccountType === 'opening') {
        return { ...prev, loansGiven: [...prev.loansGiven, newLoan] };
      }
      // 1. Deduct funds from selected account
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      const totalDeduction = loanData.totalAmount + bankCharge;

      if (loanData.sourceAccountType === 'cash') {
        updatedCash = updatedCash.map((c) =>
          c.id === loanData.sourceAccountId ? { ...c, balance: subtractMoney(c.balance, totalDeduction) } : c,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === loanData.sourceAccountId
            ? { ...c, currentBalance: subtractMoney(c.currentBalance, totalDeduction) }
            : c,
        );
      }

      // 2. Create Transaction log
      const txId = `tx_loan_${Date.now()}`;
      const newTx: Transaction = {
        id: txId,
        type: 'withdrawal',
        title: `Asset Loan: ${loanData.borrowerName}`,
        amount: loanData.totalAmount,
        date: loanData.dateGiven,
        category: 'Loan',
        accountId: loanData.sourceAccountId,
        accountType: loanData.sourceAccountType,
        referenceId: loanId,
        charge: bankCharge > 0 ? bankCharge : undefined,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      // Lending exchanges cash for a receivable. Only fees are spending.
      const newExpenses = [...prev.expenses];
      const newTransactions = [newTx];

      if (bankCharge > 0) {
        const chargeExpenseId = `exp-charge-${Date.now()}`;
        const chargeTransactionId = `trans-charge-${Date.now()}`;

        const chargeExpense: Expense = {
          id: chargeExpenseId,
          title: `Bank Charge: Loan to ${loanData.borrowerName}`,
          description: `Automatic bank charge fee for giving a loan`,
          amount: bankCharge,
          date: loanData.dateGiven,
          category: 'Bank Charges & Interest',
          paymentMethodId: loanData.sourceAccountId,
          paymentMethodType: loanData.sourceAccountType,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const chargeTransaction: Transaction = {
          id: chargeTransactionId,
          type: 'expense',
          title: `Bank Charge: Loan to ${loanData.borrowerName}`,
          amount: bankCharge,
          date: loanData.dateGiven,
          category: 'Bank Charges & Interest',
          accountId: loanData.sourceAccountId,
          accountType: loanData.sourceAccountType,
          referenceId: chargeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.unshift(chargeExpense);
        newTransactions.push(chargeTransaction);
      }

      // 4. Notification
      const newNotif: AppNotification = {
        id: `nt_loan_${Date.now()}`,
        type: 'system',
        message: `Registered loan given to ${loanData.borrowerName}: model tracks ${prev.currency} ${loanData.totalAmount.toLocaleString()} receivable.`,
        date: todayLocal(),
        read: false,
      };

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        loansGiven: [...(prev.loansGiven || []), newLoan],
        transactions: [...newTransactions, ...prev.transactions],
        expenses: newExpenses,
        notifications: [newNotif, ...prev.notifications],
      };
    });
  };

  const handleMakeLoanSettlement = (
    loanId: string,
    amount: number,
    receivedInId: string,
    receivedInType: 'cash' | 'card',
    receivedInName: string,
    bankCharge: number = 0,
    settlementDate = todayLocal(),
  ) => {
    const settlementId = `setl_${Date.now()}`;

    const nowIso = new Date().toISOString();

    updateState((prev) => {
      // Find the loan item to capture borrower info
      const targetLoan = (prev.loansGiven || []).find((l) => l.id === loanId);
      if (
        !targetLoan ||
        !hasWallet(prev, receivedInType, receivedInId) ||
        !validateMoneyAmount(amount) ||
        !validateOptionalCharge(bankCharge) ||
        compareMoney(amount, targetLoan.remainingAmount) > 0
      )
        return prev;

      // 1. Credit the received account
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      const netCredited = amount - bankCharge;

      if (receivedInType === 'cash') {
        updatedCash = updatedCash.map((c) =>
          c.id === receivedInId ? { ...c, balance: addMoney(c.balance, netCredited) } : c,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === receivedInId ? { ...c, currentBalance: addMoney(c.currentBalance, netCredited) } : c,
        );
      }

      // 2. Add settlement item
      const newSettlement: LoanSettlement = {
        id: settlementId,
        loanId,
        amount,
        date: settlementDate,
        receivedInId,
        receivedInType,
        receivedInName,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const updatedLoans: LoanGiven[] = (prev.loansGiven || []).map((loan) => {
        if (loan.id === loanId) {
          const newRemaining = Math.max(0, subtractMoney(loan.remainingAmount, amount));
          const newStatus = newRemaining <= 0 ? 'Settled' : 'Partially Settled';
          return {
            ...loan,
            remainingAmount: newRemaining,
            status: newStatus,
            settlements: [...(loan.settlements || []), newSettlement],
            updated_at: nowIso,
            updatedAt: nowIso,
          };
        }
        return loan;
      });

      // 3. Create Transaction log
      const txId = `tx_setl_${Date.now()}`;
      const newTx: Transaction = {
        id: txId,
        type: 'deposit',
        title: `Loan Settle Recv: ${targetLoan.borrowerName}`,
        amount: amount,
        date: settlementDate,
        category: 'Loan Settle',
        accountId: receivedInId,
        accountType: receivedInType,
        referenceId: settlementId,
        charge: bankCharge > 0 ? bankCharge : undefined,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const newExpenses = [...prev.expenses];
      const newTransactions = [newTx];

      if (bankCharge > 0) {
        const chargeExpenseId = `exp-charge-${Date.now()}`;
        const chargeTransactionId = `trans-charge-${Date.now()}`;

        const chargeExpense: Expense = {
          id: chargeExpenseId,
          title: `Bank Charge: Loan Settle ${targetLoan.borrowerName}`,
          description: `Automatic transaction fee on loan settlement deposit`,
          amount: bankCharge,
          date: settlementDate,
          category: 'Bank Charges & Interest',
          paymentMethodId: receivedInId,
          paymentMethodType: receivedInType,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const chargeTransaction: Transaction = {
          id: chargeTransactionId,
          type: 'expense',
          title: `Bank Charge: Loan Settle ${targetLoan.borrowerName}`,
          amount: bankCharge,
          date: settlementDate,
          category: 'Bank Charges & Interest',
          accountId: receivedInId,
          accountType: receivedInType,
          referenceId: chargeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.unshift(chargeExpense);
        newTransactions.push(chargeTransaction);
      }

      // 5. Notification
      const newNotif: AppNotification = {
        id: `nt_setl_${Date.now()}`,
        type: 'system',
        message: `Processed loan settlement installment of ${prev.currency} ${amount.toLocaleString()} from ${targetLoan.borrowerName}, credited to ${receivedInName}.`,
        date: settlementDate,
        read: false,
      };

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        loansGiven: updatedLoans,
        expenses: newExpenses,
        transactions: [...newTransactions, ...prev.transactions],
        notifications: [newNotif, ...prev.notifications],
      };
    });
  };

  const handleDeleteLoan = (loanId: string) => {
    const settlementRefs = new Set(state.loansGiven.find((l) => l.id === loanId)?.settlements.map((p) => p.id));
    const removed = state.transactions
      .filter((t) => t.referenceId === loanId || settlementRefs.has(t.referenceId || ''))
      .map((t) => t.id);
    recordDeletions(userEmail, [loanId, ...removed]);
    updateState((prev) => {
      const loanToDelete = (prev.loansGiven || []).find((l) => l.id === loanId);
      if (!loanToDelete) return prev;

      // 1. Refund the deducted funds (totalAmount + bankCharge from the original transaction)
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      // Find the original loan transaction to recover the bankCharge
      const loanTx = prev.transactions.find((t) => t.referenceId === loanId && t.category === 'Loan');
      const bankCharge = loanTx?.charge || 0;

      const totalRefund = loanToDelete.totalAmount + bankCharge;

      if (loanToDelete.sourceAccountType === 'opening') {
        // Only later advances actually left an account. The opening principal never did.
        for (const tx of prev.transactions) {
          if (tx.referenceId !== loanId || tx.category !== 'Loan' || !tx.accountId) continue;
          if (tx.accountType === 'cash')
            updatedCash = updatedCash.map((c) =>
              c.id === tx.accountId ? { ...c, balance: addMoney(c.balance, tx.amount) } : c,
            );
          if (tx.accountType === 'card')
            updatedCards = updatedCards.map((c) =>
              c.id === tx.accountId ? { ...c, currentBalance: addMoney(c.currentBalance, tx.amount) } : c,
            );
        }
      } else if (loanToDelete.sourceAccountType === 'cash') {
        updatedCash = updatedCash.map((c) =>
          c.id === loanToDelete.sourceAccountId ? { ...c, balance: addMoney(c.balance, totalRefund) } : c,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === loanToDelete.sourceAccountId ? { ...c, currentBalance: addMoney(c.currentBalance, totalRefund) } : c,
        );
      }

      // 2. Reverse all settlements - deduct from accounts that received settlement funds
      if (loanToDelete.settlements && loanToDelete.settlements.length > 0) {
        for (const settlement of loanToDelete.settlements) {
          const netCredited = settlement.amount; // The settlement amount credited to the account
          if (settlement.receivedInType === 'cash') {
            updatedCash = updatedCash.map((c) =>
              c.id === settlement.receivedInId ? { ...c, balance: subtractMoney(c.balance, netCredited) } : c,
            );
          } else {
            updatedCards = updatedCards.map((c) =>
              c.id === settlement.receivedInId
                ? { ...c, currentBalance: subtractMoney(c.currentBalance, netCredited) }
                : c,
            );
          }
        }
      }

      // 3. Add an audit transaction record
      const nowIso = new Date().toISOString();
      const refundTransaction: Transaction = {
        id: `trans-refund-${Date.now()}`,
        type: 'deposit',
        title: `Loan Refund: ${loanToDelete.borrowerName}`,
        amount: loanToDelete.totalAmount,
        date: todayLocal(),
        category: 'Loan Refund',
        accountId: loanToDelete.sourceAccountId,
        accountType: loanToDelete.sourceAccountType === 'opening' ? undefined : loanToDelete.sourceAccountType,
        referenceId: loanId,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      // 4. Remove settlement-related transactions
      const settlementIds = (loanToDelete.settlements || []).map((s) => s.id);
      const updatedTransactions = prev.transactions.filter(
        (tx) => tx.referenceId !== loanId && !settlementIds.includes(tx.referenceId || ''),
      );

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        loansGiven: (prev.loansGiven || []).filter((l) => l.id !== loanId),
        transactions:
          loanToDelete.sourceAccountType === 'opening'
            ? updatedTransactions
            : [refundTransaction, ...updatedTransactions],
      };
    });
  };

  const handleIncreaseLoan = (
    loanId: string,
    amount: number,
    sourceAccountId: string,
    sourceAccountType: 'cash' | 'card',
    sourceAccountName: string,
    notes?: string,
    bankCharge: number = 0,
  ) => {
    updateState((prev) => {
      // Find the loan item to capture borrower info
      const targetLoan = (prev.loansGiven || []).find((l) => l.id === loanId);
      if (!targetLoan) return prev;

      // 1. Deduct funds from selected account
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      const totalDeduction = amount + bankCharge;

      if (sourceAccountType === 'cash') {
        updatedCash = updatedCash.map((c) =>
          c.id === sourceAccountId ? { ...c, balance: subtractMoney(c.balance, totalDeduction) } : c,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === sourceAccountId ? { ...c, currentBalance: subtractMoney(c.currentBalance, totalDeduction) } : c,
        );
      }

      // 2. Update remaining amount & totalAmount
      const updatedLoans: LoanGiven[] = (prev.loansGiven || []).map((loan) => {
        if (loan.id === loanId) {
          const freshNotes = loan.notes ? `${loan.notes} | Added Lent Amount: ${notes}` : `Added Lent Amount: ${notes}`;
          const newTotal = addMoney(loan.totalAmount, amount);
          const newRemaining = addMoney(loan.remainingAmount, amount);
          const newStatus = newRemaining <= 0 ? 'Settled' : 'Partially Settled';
          return {
            ...loan,
            remainingAmount: newRemaining,
            totalAmount: newTotal,
            status: newStatus,
            notes: freshNotes,
          };
        }
        return loan;
      });

      // 3. Create Transaction log
      const nowIso = new Date().toISOString();
      const txId = `tx_loan_add_${Date.now()}`;
      const newTx: Transaction = {
        id: txId,
        type: 'withdrawal',
        title: `Lent More: ${targetLoan.borrowerName}`,
        amount: amount,
        date: todayLocal(),
        category: 'Loan',
        accountId: sourceAccountId,
        accountType: sourceAccountType,
        referenceId: loanId,
        charge: bankCharge > 0 ? bankCharge : undefined,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      // Lending exchanges cash for a receivable. Only fees are spending.
      const newExpenses = [...prev.expenses];
      const newTransactions = [newTx];

      if (bankCharge > 0) {
        const chargeExpenseId = `exp-charge-${Date.now()}`;
        const chargeTransactionId = `trans-charge-${Date.now()}`;

        const chargeExpense: Expense = {
          id: chargeExpenseId,
          title: `Bank Charge: Lent More ${targetLoan.borrowerName}`,
          description: `Automatic bank charge fee for lending additional capital`,
          amount: bankCharge,
          date: todayLocal(),
          category: 'Bank Charges & Interest',
          paymentMethodId: sourceAccountId,
          paymentMethodType: sourceAccountType,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const chargeTransaction: Transaction = {
          id: chargeTransactionId,
          type: 'expense',
          title: `Bank Charge: Lent More ${targetLoan.borrowerName}`,
          amount: bankCharge,
          date: todayLocal(),
          category: 'Bank Charges & Interest',
          accountId: sourceAccountId,
          accountType: sourceAccountType,
          referenceId: chargeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.unshift(chargeExpense);
        newTransactions.push(chargeTransaction);
      }

      // 5. Notification
      const newNotif: AppNotification = {
        id: `nt_loan_add_${Date.now()}`,
        type: 'system',
        message: `Dispatched additional ${prev.currency} ${amount.toLocaleString()} to ${targetLoan.borrowerName} under existing loan agreement.`,
        date: todayLocal(),
        read: false,
      };

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        loansGiven: updatedLoans,
        transactions: [...newTransactions, ...prev.transactions],
        expenses: newExpenses,
        notifications: [newNotif, ...prev.notifications],
      };
    });
  };

  const handleUpdateCard = (updatedCard: BankCard) => {
    updateState((prev) => ({
      ...prev,
      cards: prev.cards.map((c) => (c.id === updatedCard.id ? updatedCard : c)),
    }));
  };

  const handleApplyCardCharge = (cardId: string, charge: Charge) => {
    updateState((prev) => {
      const transactionId = `trans-${Date.now()}`;
      const nowIso = new Date().toISOString();
      const newTransaction: Transaction = {
        id: transactionId,
        type: 'credit_card_charge',
        title: `Credit Card Charge: ${charge.name} (${charge.type})`,
        amount: charge.amount,
        date: charge.appliedDate,
        category: 'Bank Charges & Interest',
        accountId: cardId,
        accountType: 'card',
        referenceId: charge.id,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const updatedCards = prev.cards.map((c) => {
        if (c.id === cardId) {
          const nextCharges = c.charges ? [...c.charges, charge] : [charge];
          return {
            ...c,
            currentBalance: subtractMoney(c.currentBalance, charge.amount),
            charges: nextCharges,
          };
        }
        return c;
      });

      return {
        ...prev,
        cards: updatedCards,
        transactions: [newTransaction, ...prev.transactions],
      };
    });
    showToast('success', 'Credit card charge applied and transaction recorded!');
  };

  const handleDeleteCardCharge = (cardId: string, chargeId: string) => {
    updateState((prev) => {
      const card = prev.cards.find((c) => c.id === cardId);
      if (!card) return prev;

      const chargeToDelete = (card.charges || []).find((ch) => ch.id === chargeId);
      if (!chargeToDelete) return prev;

      const updatedCards = prev.cards.map((c) => {
        if (c.id === cardId) {
          return {
            ...c,
            currentBalance: addMoney(c.currentBalance, chargeToDelete.amount),
            charges: (c.charges || []).filter((ch) => ch.id !== chargeId),
          };
        }
        return c;
      });

      const updatedTransactions = prev.transactions.filter(
        (t) => !(t.type === 'credit_card_charge' && t.referenceId === chargeId),
      );

      return {
        ...prev,
        cards: updatedCards,
        transactions: updatedTransactions,
      };
    });
    showToast('success', 'Charge removed and transaction reversed.');
  };

  // Subscriptions Actions Setup
  const handleAddSubscription = (subData: Omit<Subscription, 'id'>) => {
    const newSub: Subscription = {
      ...subData,
      id: generateUniqueId('sub'),
    };
    const validation = validateData(SubscriptionSchema, newSub);
    if (!validation.success) {
      showToast(validation.error, 'error');
      return;
    }
    updateState((prev) => ({
      ...prev,
      subscriptions: [...(prev.subscriptions || []), validation.data],
    }));
  };

  const handleDeleteSubscription = (id: string) => {
    recordDeletions(userEmail, [id]);
    updateState((prev) => {
      const subToDelete = (prev.subscriptions || []).find((s) => s.id === id);
      if (!subToDelete) return prev;

      const nowIso = new Date().toISOString();
      const auditTransaction: Transaction = {
        id: `trans-sub-del-${Date.now()}`,
        type: 'expense',
        title: `Subscription Cancelled: ${subToDelete.name}`,
        amount: 0,
        date: todayLocal(),
        category: 'Subscription Deletion',
        referenceId: id,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      return {
        ...prev,
        subscriptions: (prev.subscriptions || []).filter((sub) => sub.id !== id),
        transactions: [auditTransaction, ...prev.transactions],
      };
    });
  };

  const handleToggleSubscriptionStatus = (id: string, currentStatus: 'Active' | 'Paused' | 'Cancelled') => {
    if (currentStatus === 'Cancelled') return; // Cannot resurrect a cancelled subscription
    updateState((prev) => ({
      ...prev,
      subscriptions: (prev.subscriptions || []).map((sub) => {
        if (sub.id === id) {
          const nextStatus: 'Active' | 'Paused' | 'Cancelled' = currentStatus === 'Active' ? 'Paused' : 'Active';
          return { ...sub, status: nextStatus };
        }
        return sub;
      }),
    }));
  };

  const handlePaySubscription = (
    subId: string,
    accountId: string,
    accountType: 'cash' | 'card',
    paymentDate: string,
    bankCharge: number = 0,
  ) => {
    updateState((prev) => {
      const sub = (prev.subscriptions || []).find((s) => s.id === subId);
      if (!sub || !hasWallet(prev, accountType, accountId) || !validateOptionalCharge(bankCharge)) return prev;

      // Deduct TARGET card/cash balances
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];
      const newAlertNotifications: AppNotification[] = [];

      const totalDeductionCents = toMinorUnits(sub.amount) + toMinorUnits(bankCharge);

      let accountName = '';
      if (accountType === 'cash') {
        updatedCash = updatedCash.map((c) => {
          if (c.id === accountId) {
            accountName = c.name;
            const nextVal = (toMinorUnits(c.balance) - totalDeductionCents) / 100;
            if (nextVal < 5000) {
              newAlertNotifications.push({
                id: `nt-alert-${Date.now()}`,
                type: 'alert',
                message: `Low balance alert! ${c.name} is critically low: ${prev.currency} ${nextVal.toLocaleString()}`,
                date: todayLocal(),
                read: false,
              });
            }
            return { ...c, balance: nextVal };
          }
          return c;
        });
      } else {
        updatedCards = updatedCards.map((c) => {
          if (c.id === accountId) {
            accountName = `${c.bankName} - ${c.cardName}`;
            const nextVal = (toMinorUnits(c.currentBalance) - totalDeductionCents) / 100;
            if (nextVal < 10000) {
              newAlertNotifications.push({
                id: `nt-alert-${Date.now()}`,
                type: 'alert',
                message: `Low balance alert! Card ${c.cardName} balance is low: ${prev.currency} ${nextVal.toLocaleString()}`,
                date: todayLocal(),
                read: false,
              });
            }
            return { ...c, currentBalance: nextVal };
          }
          return c;
        });
      }

      // Update next due date and lastPaidDate for the paid subscription
      const currentDueDate = new Date(sub.dueDate);
      if (sub.billingCycle === 'Monthly') {
        currentDueDate.setMonth(currentDueDate.getMonth() + 1);
      } else {
        currentDueDate.setFullYear(currentDueDate.getFullYear() + 1);
      }
      const nextDueDateStr = currentDueDate.toISOString().split('T')[0];

      const updatedSubscriptions = (prev.subscriptions || []).map((s) => {
        if (s.id === subId) {
          return {
            ...s,
            dueDate: nextDueDateStr,
            lastPaidDate: paymentDate,
            paymentMethodId: accountId,
            paymentMethodType: accountType,
          };
        }
        return s;
      });

      // Draft unified Expense item
      const nowIso = new Date().toISOString();
      const expenseId = `exp-${Date.now()}`;
      const transactionId = `trans-${Date.now()}`;
      const newExpense: Expense = {
        id: expenseId,
        title: `Subscription: ${sub.name}`,
        description: `Recurring payment plan: ${sub.billingCycle} - paid from ${accountName}`,
        amount: sub.amount,
        date: paymentDate,
        category: sub.category,
        paymentMethodId: accountId,
        paymentMethodType: accountType,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      // Draft unified Journal ledger transaction record
      const newTransaction: Transaction = {
        id: transactionId,
        type: 'expense',
        title: `Subscription Settle: ${sub.name}`,
        amount: sub.amount,
        date: paymentDate,
        category: sub.category,
        accountId,
        accountType,
        referenceId: expenseId,
        charge: bankCharge > 0 ? bankCharge : undefined,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const newExpenses = [...prev.expenses, newExpense];
      const newTransactions = [newTransaction];

      if (bankCharge > 0) {
        const chargeExpenseId = `exp-charge-${Date.now()}`;
        const chargeTransactionId = `trans-charge-${Date.now()}`;

        const chargeExpense: Expense = {
          id: chargeExpenseId,
          title: `Bank Charge: Subscription ${sub.name}`,
          description: `Automatic transaction fee on subscription card payment`,
          amount: bankCharge,
          date: paymentDate,
          category: 'Bank Charges & Interest',
          paymentMethodId: accountId,
          paymentMethodType: accountType,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const chargeTransaction: Transaction = {
          id: chargeTransactionId,
          type: 'expense',
          title: `Bank Charge: Subscription ${sub.name}`,
          amount: bankCharge,
          date: paymentDate,
          category: 'Bank Charges & Interest',
          accountId,
          accountType,
          referenceId: chargeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.push(chargeExpense);
        newTransactions.push(chargeTransaction);
      }

      // Add a nice confirmation system notification
      const systemNotif: AppNotification = {
        id: `nt-sys-${Date.now()}`,
        type: 'system',
        message: `Subscription paid: ${sub.name} is settled (${prev.currency} ${sub.amount.toLocaleString()}). Next due: ${nextDueDateStr}.`,
        date: todayLocal(),
        read: false,
      };

      return {
        ...prev,
        subscriptions: updatedSubscriptions,
        expenses: newExpenses,
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: [...newTransactions, ...prev.transactions],
        notifications: [systemNotif, ...newAlertNotifications, ...prev.notifications],
      };
    });
  };

  const handleAddCreditCardPurchase = (purchase: Omit<CreditCardPurchase, 'id'>) => {
    updateState((prev) => {
      const updatedCards = prev.cards.map((c) =>
        c.id === purchase.cardId ? { ...c, currentBalance: subtractMoney(c.currentBalance, purchase.amount) } : c,
      );

      const nowIso = new Date().toISOString();
      const newTransaction: Transaction = {
        id: `trans-${Date.now()}`,
        type: 'expense',
        title: `Credit Card Purchase: ${purchase.description}`,
        amount: purchase.amount,
        date: purchase.date,
        category: 'Shopping', // Default category
        accountId: purchase.cardId,
        accountType: 'card',
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      return {
        ...prev,
        cards: updatedCards,
        creditCardPurchases: [
          ...prev.creditCardPurchases,
          { ...purchase, id: `ccp-${Date.now()}` } as CreditCardPurchase,
        ],
        transactions: [newTransaction, ...prev.transactions],
      };
    });
    showToast('success', 'Purchase recorded successfully!');
  };

  const handlePayCreditCard = (cardId: string, amount: number, fromId: string, fromType: 'cash' | 'card') => {
    if (fromType === 'card' && fromId === cardId) {
      showToast('Cannot pay a credit card using the same card as source.', 'error');
      return;
    }
    if (!validateMoneyAmount(amount)) {
      showToast('Payment amount must be a positive number.', 'error');
      return;
    }
    let overpaymentMsg = '';
    const rollSourceCard = state.cards.find((c) => c.id === cardId);
    const rollResult = rollSourceCard ? maybeRollCard(rollSourceCard, state.transactions, amount) : {};
    updateState((prev) => {
      if (!hasWallet(prev, fromType, fromId) || !hasWallet(prev, 'card', cardId)) return prev;
      const updatedCash = prev.cashAccounts.map((c) =>
        fromType === 'cash' && c.id === fromId ? { ...c, balance: subtractMoney(c.balance, amount) } : c,
      );

      const updatedCards = prev.cards.map((c) => {
        let cBal = c.currentBalance;
        if (fromType === 'card' && c.id === fromId) {
          cBal = subtractMoney(cBal, amount); // We paid using this card, so balance decreases
        }
        if (c.id === cardId) {
          const outstanding = c.currentBalance < 0 ? Math.abs(c.currentBalance) : 0;
          if (amount > outstanding) {
            overpaymentMsg = `Note: Payment of ${prev.currency}${amount.toLocaleString()} exceeds outstanding debt of ${prev.currency}${outstanding.toLocaleString()}, resulting in a positive credit balance of ${prev.currency}${subtractMoney(amount, outstanding).toLocaleString()}.`;
          }
          cBal = addMoney(cBal, amount); // We paid off this card
        }
        return {
          ...c,
          currentBalance: cBal,
          lastPaymentDate: c.id === cardId ? todayLocal() : c.lastPaymentDate,
          ...(c.id === cardId ? rollResult : {}),
        };
      });

      const targetCard = prev.cards.find((c) => c.id === cardId);
      const nowIso = new Date().toISOString();
      const newTransaction: Transaction = {
        id: generateUniqueId('trans'),
        type: 'debt_payment',
        title: `Credit Card Settlement: ${targetCard?.cardName || 'Card'}`,
        amount: amount,
        date: todayLocal(),
        category: 'Debt Repayment',
        accountId: fromId,
        accountType: fromType,
        targetAccountId: targetCard?.id || cardId,
        targetAccountType: 'card',
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: [newTransaction, ...prev.transactions],
      };
    });
    if (overpaymentMsg) {
      showToast('success', `Payment recorded! ${overpaymentMsg}`);
    } else if ('dueDate' in rollResult && rollResult.dueDate === undefined) {
      showToast('success', 'Card fully settled — no further minimum due.');
    } else if (
      rollSourceCard &&
      rollSourceCard.dueDate &&
      rollSourceCard.minPayment &&
      paymentsInCycle(state.transactions, cardId, rollSourceCard.dueDate, cycleAnchor(rollSourceCard)) + amount >=
        rollSourceCard.minPayment
    ) {
      showToast(
        'success',
        'Payment recorded! Minimum satisfied for this cycle — revolving interest applies to the remaining balance at cycle end.',
      );
    } else {
      showToast('success', 'Payment recorded successfully!');
    }
  };

  const handleCreateInstallmentPlan = (cardId: string, purchaseId: string, tenureMonths: 6 | 12 | 24 | 48) => {
    const purchase = state.creditCardPurchases.find((p) => p.id === purchaseId);
    const card = state.cards.find((c) => c.id === cardId);
    if (!purchase || !card) {
      showToast('error', 'Card or purchase not found');
      return;
    }

    const eligibility = isCardEligibleForInstallment(card, purchase.amount);
    if (!eligibility.eligible) {
      showToast(eligibility.reason || 'Card is not eligible for installment plans', 'error');
      return;
    }

    const processingFee = calculateInstallmentFee(purchase.amount, tenureMonths);
    const monthlyPayment = calculateMonthlyPayment(purchase.amount, tenureMonths);
    const installmentId = `inst-${Date.now()}`;
    const startDate = todayLocal();
    const nextPaymentDate = new Date(startDate);
    nextPaymentDate.setMonth(nextPaymentDate.getMonth() + 1);

    const newInstallment = {
      id: installmentId,
      cardId,
      purchaseId,
      originalAmount: purchase.amount,
      tenureMonths,
      processingFee,
      monthlyPayment,
      startDate,
      status: 'active' as const,
      nextPaymentDate: nextPaymentDate.toISOString().split('T')[0],
      paymentsMade: 0,
    };

    const schedulePayments = generateInstallmentSchedule(
      installmentId,
      monthlyPayment,
      tenureMonths,
      startDate,
      purchase.amount,
    );

    updateState((prev) => {
      const nowIso = new Date().toISOString();
      const newExpenses = [...prev.expenses];
      const newTransactions: Transaction[] = [];

      if (processingFee > 0) {
        const feeExpenseId = `exp-inst-fee-${Date.now()}`;
        const feeTransactionId = `trans-inst-fee-${Date.now()}`;

        const feeExpense: Expense = {
          id: feeExpenseId,
          title: `Installment Processing Fee`,
          description: `Bank processing fee for ${tenureMonths}-month installment plan`,
          amount: processingFee,
          date: todayLocal(),
          category: 'Bank Charges & Interest',
          paymentMethodId: cardId,
          paymentMethodType: 'card',
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const feeTransaction: Transaction = {
          id: feeTransactionId,
          type: 'expense',
          title: `Installment Processing Fee`,
          amount: processingFee,
          date: todayLocal(),
          category: 'Bank Charges & Interest',
          accountId: cardId,
          accountType: 'card',
          referenceId: feeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.push(feeExpense);
        newTransactions.push(feeTransaction);
      }

      return {
        ...prev,
        cards: prev.cards.map((c) =>
          c.id === cardId ? { ...c, currentBalance: subtractMoney(c.currentBalance, processingFee) } : c,
        ),
        creditCardInstallments: [...prev.creditCardInstallments, newInstallment],
        creditCardInstallmentPayments: [
          ...prev.creditCardInstallmentPayments,
          ...schedulePayments.map((p: Omit<CreditCardInstallmentPayment, 'id'>, i: number) => ({
            ...p,
            id: `instpay-${Date.now()}-${i}`,
          })),
        ],
        transactions: [...newTransactions, ...prev.transactions],
        expenses: newExpenses,
      };
    });

    showToast('success', `${tenureMonths}-month installment plan created!`);
  };

  const handlePayInstallmentPayment = (
    installmentId: string,
    paymentId: string,
    amount: number,
    paidFromId: string,
    paidFromType: 'cash' | 'card',
    bankCharge: number = 0,
  ) => {
    if (!validateMoneyAmount(amount) || !validateOptionalCharge(bankCharge)) {
      showToast('Installment payment amount must be a positive number and charges cannot be negative.', 'error');
      return;
    }
    updateState((prev) => {
      const installment = prev.creditCardInstallments.find((i) => i.id === installmentId);
      if (
        !installment ||
        !hasWallet(prev, paidFromType, paidFromId) ||
        !hasWallet(prev, 'card', installment.cardId) ||
        (paidFromType === 'card' && paidFromId === installment.cardId) ||
        !prev.creditCardInstallmentPayments.some(
          (p) => p.id === paymentId && p.installmentId === installmentId && p.status !== 'paid',
        )
      )
        return prev;

      const totalDeduction = amount + bankCharge;

      const updatedPayments = prev.creditCardInstallmentPayments.map((p) =>
        p.id === paymentId ? { ...p, amountPaid: amount, paidDate: todayLocal(), status: 'paid' as const } : p,
      );

      const paidCount = updatedPayments.filter((p) => p.installmentId === installmentId && p.status === 'paid').length;

      const totalPayments = updatedPayments.filter((p) => p.installmentId === installmentId).length;

      const isComplete = paidCount >= totalPayments;

      const updatedInstallments = prev.creditCardInstallments.map((i) =>
        i.id === installmentId
          ? {
              ...i,
              paymentsMade: paidCount,
              status: (isComplete ? 'completed' : 'active') as 'completed' | 'active',
              nextPaymentDate: isComplete
                ? ''
                : updatedPayments
                    .filter((p) => p.installmentId === installmentId && p.status === 'pending')
                    .sort((a, b) => a.paymentNumber - b.paymentNumber)[0]?.dueDate || '',
            }
          : i,
      );

      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      // Debit the funding source (cash balance or card currentBalance).
      if (paidFromType === 'cash') {
        updatedCash = updatedCash.map((acc) =>
          acc.id === paidFromId ? { ...acc, balance: subtractMoney(acc.balance, totalDeduction) } : acc,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === paidFromId ? { ...c, currentBalance: subtractMoney(c.currentBalance, totalDeduction) } : c,
        );
      }

      // Credit the installment card with the principal payment.
      updatedCards = updatedCards.map((c) =>
        c.id === installment.cardId ? { ...c, currentBalance: addMoney(c.currentBalance, amount) } : c,
      );

      const nowIso = new Date().toISOString();

      const newTransaction: Transaction = {
        id: `trans-${Date.now()}`,
        type: 'debt_payment' as const,
        title: `Installment Payment: ${installment.tenureMonths}-mo plan`,
        amount,
        date: todayLocal(),
        category: 'Debt Repayment',
        accountId: paidFromId,
        accountType: paidFromType,
        referenceId: paymentId,
        charge: bankCharge > 0 ? bankCharge : undefined,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const newExpenses = [...prev.expenses];
      const newTransactions = [newTransaction];

      if (bankCharge > 0) {
        const chargeExpenseId = `exp-charge-${Date.now()}`;
        const chargeTransactionId = `trans-charge-${Date.now()}`;

        const chargeExpense: Expense = {
          id: chargeExpenseId,
          title: `Bank Charge: Installment Plan`,
          description: `Automatic bank charge fee for installment payment`,
          amount: bankCharge,
          date: todayLocal(),
          category: 'Bank Charges & Interest',
          paymentMethodId: paidFromId,
          paymentMethodType: paidFromType,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const chargeTransaction: Transaction = {
          id: chargeTransactionId,
          type: 'expense',
          title: `Bank Charge: Installment Plan`,
          amount: bankCharge,
          date: todayLocal(),
          category: 'Bank Charges & Interest',
          accountId: paidFromId,
          accountType: paidFromType,
          referenceId: chargeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.push(chargeExpense);
        newTransactions.push(chargeTransaction);
      }

      return {
        ...prev,
        creditCardInstallments: updatedInstallments,
        creditCardInstallmentPayments: updatedPayments,
        cards: updatedCards,
        cashAccounts: updatedCash,
        transactions: [...newTransactions, ...prev.transactions],
        expenses: newExpenses,
      };
    });
    showToast('success', 'Installment payment recorded!');
  };

  const handleIncreaseDebt = (
    debtId: string,
    amount: number,
    newAccountId?: string,
    newAccountType?: 'cash' | 'card',
  ) => {
    if (!validateMoneyAmount(amount)) {
      showToast('Increase amount must be a positive number.', 'error');
      return;
    }
    updateState((prev) => {
      const debt = prev.debts.find((d) => d.id === debtId);
      if (!debt) return prev;

      let accountName: string | undefined;
      const targetAccountIdResolved = newAccountId || debt.accountId;
      const targetAccountTypeResolved = newAccountType || debt.accountType;
      if (targetAccountIdResolved && targetAccountTypeResolved) {
        if (targetAccountTypeResolved === 'cash')
          accountName = prev.cashAccounts.find((c) => c.id === targetAccountIdResolved)?.name;
        else
          accountName =
            prev.cards.find((c) => c.id === targetAccountIdResolved)?.bankName ||
            prev.cards.find((c) => c.id === targetAccountIdResolved)?.cardName;
      }
      const incEntry = { id: `inc-${Date.now()}`, amount, date: todayLocal(), accountName };

      const updatedDebt = {
        ...debt,
        totalAmount: Number(debt.totalAmount || 0) + Number(amount || 0),
        remainingAmount: Number(debt.remainingAmount || 0) + Number(amount || 0),
        status: Number(debt.remainingAmount || 0) + Number(amount || 0) > 0 ? 'Active' : debt.status,
        increaseHistory: [...(debt.increaseHistory || []), incEntry],
      };

      // Determine which account to update
      const targetAccountId = newAccountId || debt.accountId;
      const targetAccountType = newAccountType || debt.accountType;

      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];
      const newTransactions = [...prev.transactions];

      if (targetAccountId && targetAccountType) {
        if (targetAccountType === 'cash') {
          updatedCash = updatedCash.map((c) =>
            c.id === targetAccountId ? { ...c, balance: (toMinorUnits(c.balance) + toMinorUnits(amount)) / 100 } : c,
          );
        } else {
          updatedCards = updatedCards.map((c) =>
            c.id === targetAccountId
              ? { ...c, currentBalance: (toMinorUnits(c.currentBalance) + toMinorUnits(amount)) / 100 }
              : c,
          );
        }

        // Add transaction for additional borrowed liability funds
        const nowIso = new Date().toISOString();
        const txId = `tx_debt_inc_${Date.now()}`;
        const newTx: Transaction = {
          id: txId,
          type: 'financing',
          title: `Borrowed More: ${updatedDebt.debtSource}`,
          amount: amount,
          date: todayLocal(),
          category: 'Other',
          accountId: targetAccountId,
          accountType: targetAccountType,
          referenceId: debtId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };
        newTransactions.unshift(newTx);
      }

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: newTransactions,
        debts: prev.debts.map((d) => (d.id === debtId ? updatedDebt : d)),
      };
    });
  };

  // Rule: Partial Debt Repayment Deductions
  const handleMakeDebtPayment = (
    debtId: string,
    amount: number,
    paidFromId: string,
    paidFromType: 'cash' | 'card',
    bankCharge: number = 0,
    paymentDate = todayLocal(),
  ) => {
    if (!validateMoneyAmount(amount) || !validateOptionalCharge(bankCharge)) return;
    const paymentId = generateUniqueId('dp');
    const transactionId = `trans-${Date.now()}`;

    updateState((prev) => {
      const debt = prev.debts.find((d) => d.id === debtId);
      if (!debt || compareMoney(amount, debt.remainingAmount) > 0 || !hasWallet(prev, paidFromType, paidFromId))
        return prev;
      // 1. Deduct principal accounts
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      const totalDeduction = amount + bankCharge;

      if (paidFromType === 'cash') {
        updatedCash = updatedCash.map((c) =>
          c.id === paidFromId ? { ...c, balance: subtractMoney(c.balance, totalDeduction) } : c,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === paidFromId ? { ...c, currentBalance: subtractMoney(c.currentBalance, totalDeduction) } : c,
        );
      }

      // 2. Reduce remaining debt
      const updatedDebts = prev.debts.map((debt) => {
        if (debt.id === debtId) {
          const newPayment = {
            id: paymentId,
            debtId,
            amount,
            date: paymentDate,
            paidFromId,
            paidFromType,
          };
          const nextRemaining = Math.max(0, subtractMoney(debt.remainingAmount, amount));
          return {
            ...debt,
            remainingAmount: nextRemaining,
            payments: [...debt.payments, newPayment],
            status: nextRemaining === 0 ? 'Fully Repaid' : debt.status || 'Active',
          };
        }
        return debt;
      });

      const matchedDebt = prev.debts.find((d) => d.id === debtId);
      const nowIso = new Date().toISOString();
      const newTransaction: Transaction = {
        id: transactionId,
        type: 'debt_payment',
        title: `Debt Repayment - ${matchedDebt?.debtSource || 'Private Loan'}`,
        amount,
        date: paymentDate,
        category: 'Debt Repayment',
        accountId: paidFromId,
        accountType: paidFromType,
        referenceId: paymentId,
        charge: bankCharge > 0 ? bankCharge : undefined,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const newExpenses = [...prev.expenses];
      const newTransactions = [newTransaction];

      if (bankCharge > 0) {
        const chargeExpenseId = `exp-charge-${Date.now()}`;
        const chargeTransactionId = `trans-charge-${Date.now()}`;

        const chargeExpense: Expense = {
          id: chargeExpenseId,
          title: `Bank Charge: Repay ${matchedDebt?.debtSource || 'Private Loan'}`,
          description: `Automatic bank charge fee for debt repayment`,
          amount: bankCharge,
          date: paymentDate,
          category: 'Bank Charges & Interest',
          paymentMethodId: paidFromId,
          paymentMethodType: paidFromType,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        const chargeTransaction: Transaction = {
          id: chargeTransactionId,
          type: 'expense',
          title: `Bank Charge: Repay ${matchedDebt?.debtSource || 'Private Loan'}`,
          amount: bankCharge,
          date: paymentDate,
          category: 'Bank Charges & Interest',
          accountId: paidFromId,
          accountType: paidFromType,
          referenceId: chargeExpenseId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };

        newExpenses.push(chargeExpense);
        newTransactions.push(chargeTransaction);
      }

      const systemAlert: AppNotification = {
        id: `nt-${Date.now()}`,
        type: 'system',
        message: `Settle Repayment: Reduced loan from ${matchedDebt?.debtSource} by ${prev.currency} ${amount.toLocaleString()}.`,
        date: paymentDate,
        read: false,
      };

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        expenses: newExpenses,
        debts: updatedDebts,
        transactions: [...newTransactions, ...prev.transactions],
        notifications: [systemAlert, ...prev.notifications],
      };
    });
  };

  // Core cash account list modifiers
  const handleAddCashAccount = (name: string, balance: number) => {
    const newAcct: CashAccount = {
      id: generateUniqueId('cash'),
      name,
      balance,
    };
    const validation = validateData(CashAccountSchema, newAcct);
    if (!validation.success) {
      showToast(validation.error, 'error');
      return;
    }
    updateState((prev) => ({
      ...prev,
      cashAccounts: [...prev.cashAccounts, validation.data],
    }));
  };

  const handleEditCashAccount = (id: string, newBalance: number) => {
    updateState((prev) => {
      const match = prev.cashAccounts.find((c) => c.id === id);
      const delta = match ? newBalance - match.balance : 0;

      const updatedCash = prev.cashAccounts.map((c) => (c.id === id ? { ...c, balance: newBalance } : c));

      // Log adjustments trace on Transactions Audit ledger
      let updatedTrans = [...prev.transactions];
      if (delta !== 0) {
        const nowIso = new Date().toISOString();
        updatedTrans = [
          {
            id: generateUniqueId('trans-adjust'),
            type: delta > 0 ? 'deposit' : 'withdrawal',
            title: `Balance adjustment: ${match?.name || 'Cash'}`,
            amount: Math.abs(delta),
            date: todayLocal(),
            category: 'Adjustment',
            accountId: id,
            accountType: 'cash',
            updated_at: nowIso,
            updatedAt: nowIso,
          },
          ...prev.transactions,
        ];
      }

      return {
        ...prev,
        cashAccounts: updatedCash,
        transactions: updatedTrans,
      };
    });
  };

  const handleAddCard = (newCardData: Omit<BankCard, 'id'>) => {
    const rawCard: BankCard = {
      ...newCardData,
      id: generateUniqueId('card'),
    };
    const validation = validateData(BankCardSchema, rawCard);
    if (!validation.success) {
      showToast(validation.error, 'error');
      return false;
    }
    updateState((prev) => ({
      ...prev,
      cards: [...prev.cards, validation.data],
    }));
    return true;
  };

  const handleDeleteCard = async (idToDelete: string) => {
    updateState((prev) => {
      const updatedCards = prev.cards.map((card) => {
        if (String(card.id) === String(idToDelete)) {
          return { ...card, isCanceled: true };
        }
        return card;
      });
      return {
        ...prev,
        cards: updatedCards,
      };
    });

    // Explicit guaranteed database override for this critical action; await so
    // a network/RLS failure is surfaced instead of silently keeping the card live.
    if (userEmail) {
      try {
        await forceCancelCardInSupabase(userEmail, idToDelete);
      } catch (err: unknown) {
        showToast(
          'Failed to sync card cancellation to cloud: ' + (err instanceof Error ? err.message : 'unknown error'),
          'error',
        );
      }
    }
  };

  const handleDeleteCashAccount = (id: string) => {
    // Guard computed from current state (B5: no side effects inside updater)
    const accountToDelete = state.cashAccounts.find((c) => c.id === id);
    if (accountToDelete && accountToDelete.balance !== 0) {
      showToast(
        'error',
        `Cannot delete account "${accountToDelete.name}" with balance ${state.currency} ${accountToDelete.balance.toLocaleString()}. Please clear funds first.`,
      );
      return;
    }
    if (!accountToDelete) return;

    // The account row itself is hard-deleted; the audit transaction that records
    // this deletion only references the id, so tombstone the account alone.
    recordDeletions(userEmail, [id]);

    const nowIso = new Date().toISOString();
    const auditTransaction: Transaction = {
      id: `trans-cash-del-${Date.now()}`,
      type: 'expense',
      title: `Cash Account Deleted: ${accountToDelete.name}`,
      amount: 0,
      date: todayLocal(),
      category: 'Account Deletion',
      referenceId: id,
      updated_at: nowIso,
      updatedAt: nowIso,
    };

    updateState((prev) => ({
      ...prev,
      cashAccounts: prev.cashAccounts.filter((c) => c.id !== id),
      transactions: [auditTransaction, ...prev.transactions],
    }));
  };

  // Notification Modifiers
  const handleDeleteTransaction = (txId: string) => {
    // Tombstone the ledger row plus the underlying record it was generated from
    // (income/expense/purchase), both of which are hard-deleted below. Computed
    // from current state, outside the updater (B5).
    const target = state.transactions.find((t) => t.id === txId);
    const removedIds = new Set([txId]);
    if (target?.type === 'transfer' && target.referenceId) {
      for (const row of state.transactions) {
        if (
          row.referenceId === target.referenceId &&
          (row.type === 'transfer' || (row.type === 'expense' && row.category === 'Transfer Fee'))
        )
          removedIds.add(row.id);
      }
      recordDeletions(userEmail, [...removedIds]);
    } else if (target && (target.type === 'income' || target.type === 'expense') && target.referenceId) {
      recordDeletions(userEmail, [txId, target.referenceId]);
    } else if (target) {
      recordDeletions(userEmail, [txId]);
    }
    updateState((prev) => {
      const tx = prev.transactions.find((t) => t.id === txId);
      if (!tx) return prev;

      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];
      let updatedIncomes = [...prev.incomes];
      let updatedExpenses = [...prev.expenses];
      let updatedDebts = [...prev.debts];
      let updatedCreditCardPurchases = [...prev.creditCardPurchases];
      let updatedCreditCardInstallments = [...prev.creditCardInstallments];
      let updatedCreditCardInstallmentPayments = [...prev.creditCardInstallmentPayments];

      const reverseAmount = (amount: number, accountId: string, accountType: string, isIncome: boolean) => {
        if (accountType === 'cash') {
          updatedCash = updatedCash.map((c) =>
            c.id === accountId
              ? { ...c, balance: isIncome ? subtractMoney(c.balance, amount) : addMoney(c.balance, amount) }
              : c,
          );
        } else if (accountType === 'card') {
          updatedCards = updatedCards.map((c) =>
            c.id === accountId
              ? {
                  ...c,
                  currentBalance: isIncome
                    ? subtractMoney(c.currentBalance, amount)
                    : addMoney(c.currentBalance, amount),
                }
              : c,
          );
        }
      };

      if (tx.type === 'income') {
        updatedIncomes = updatedIncomes.filter((i) => i.id !== tx.referenceId);
        if (tx.accountId && tx.accountType) reverseAmount(tx.amount, tx.accountId, tx.accountType, true);
      } else if (tx.type === 'expense') {
        if (tx.title.startsWith('Credit Card Purchase:')) {
          // Liability purchase: previously subtracted from balance, need to add back
          updatedCards = updatedCards.map((c) =>
            c.id === tx.accountId ? { ...c, currentBalance: addMoney(c.currentBalance, tx.amount) } : c,
          );
          updatedCreditCardPurchases = updatedCreditCardPurchases.filter((p) => p.id !== tx.referenceId);
        } else {
          updatedExpenses = updatedExpenses.filter((e) => e.id !== tx.referenceId);
          if (tx.accountId && tx.accountType) reverseAmount(tx.amount, tx.accountId, tx.accountType, false);
        }
      } else if (tx.type === 'credit_card_charge') {
        updatedCards = updatedCards.map((c) =>
          c.id === tx.accountId
            ? {
                ...c,
                currentBalance: addMoney(c.currentBalance, tx.amount),
                charges: (c.charges || []).filter((ch) => ch.id !== tx.referenceId),
              }
            : c,
        );
      } else if (tx.type === 'debt_payment') {
        if (tx.title.startsWith('Credit Card Settlement:')) {
          // Put the money back into the source wallet/account that made the payment
          if (tx.accountId && tx.accountType) {
            reverseAmount(tx.amount, tx.accountId, tx.accountType, false);
          }
          // Restore the outstanding balance of the settled credit card (subtract the settled amount from the card)
          // Prefer the explicit target card id recorded at creation time; fall back to
          // the historical cardName match for legacy transactions that predate it.
          let targetCc: BankCard | undefined = undefined;
          if (tx.targetAccountId && tx.targetAccountType === 'card') {
            targetCc = prev.cards.find((c) => c.id === tx.targetAccountId);
          }
          if (!targetCc) {
            const cardNamePart = tx.title.replace('Credit Card Settlement:', '').trim();
            targetCc = prev.cards.find((c) => c.cardName === cardNamePart && c.cardType === 'Credit');
          }
          if (targetCc) {
            updatedCards = updatedCards.map((c) =>
              c.id === targetCc.id ? { ...c, currentBalance: subtractMoney(c.currentBalance, tx.amount) } : c,
            );
          }
        } else if (tx.referenceId && prev.creditCardInstallmentPayments.some((p) => p.id === tx.referenceId)) {
          // Installment payment: refund the funding source (below), revert the payment
          // record, and remove the credit that was applied to the installment card.
          if (tx.accountId && tx.accountType) reverseAmount(tx.amount, tx.accountId, tx.accountType, false);
          const revertedPaymentId = tx.referenceId;
          updatedCreditCardInstallmentPayments = prev.creditCardInstallmentPayments.map((p) =>
            p.id === revertedPaymentId ? { ...p, amountPaid: 0, paidDate: undefined, status: 'pending' as const } : p,
          );
          const instPay = prev.creditCardInstallmentPayments.find((p) => p.id === revertedPaymentId);
          if (instPay) {
            const installment = prev.creditCardInstallments.find((i) => i.id === instPay.installmentId);
            if (installment) {
              const instPaymentRecords = updatedCreditCardInstallmentPayments.filter(
                (p) => p.installmentId === installment.id,
              );
              const paidCount = instPaymentRecords.filter((p) => p.status === 'paid').length;
              const nextPending = instPaymentRecords
                .filter((p) => p.status === 'pending')
                .sort((a, b) => a.paymentNumber - b.paymentNumber)[0];
              updatedCreditCardInstallments = prev.creditCardInstallments.map((i) =>
                i.id === installment.id
                  ? {
                      ...i,
                      paymentsMade: paidCount,
                      status: paidCount >= i.tenureMonths ? ('completed' as const) : ('active' as const),
                      nextPaymentDate: nextPending?.dueDate || '',
                    }
                  : i,
              );
              updatedCards = updatedCards.map((c) =>
                c.id === installment.cardId ? { ...c, currentBalance: subtractMoney(c.currentBalance, tx.amount) } : c,
              );
            }
          }
        } else {
          if (tx.accountId && tx.accountType) reverseAmount(tx.amount, tx.accountId, tx.accountType, false);
          updatedDebts = updatedDebts.map((d) => {
            const removedPayment = d.payments?.find((p) => p.id === tx.referenceId);
            if (removedPayment) {
              const nextRemaining = d.remainingAmount + Math.abs(removedPayment.amount);
              return {
                ...d,
                remainingAmount: nextRemaining,
                payments: d.payments.filter((p) => p.id !== tx.referenceId),
                status: nextRemaining > 0 ? 'Active' : d.status,
              };
            }
            return d;
          });
        }
      } else if (tx.type === 'deposit') {
        if (tx.accountId) reverseAmount(tx.amount, tx.accountId, 'cash', true);
      } else if (tx.type === 'withdrawal') {
        if (tx.accountId) reverseAmount(tx.amount, tx.accountId, 'cash', false);
      } else if (tx.type === 'financing') {
        // Financing credited funds to the account; reverse by taking them out.
        if (tx.accountId && tx.accountType) {
          if (tx.accountType === 'cash') {
            updatedCash = updatedCash.map((c) =>
              c.id === tx.accountId ? { ...c, balance: subtractMoney(c.balance, tx.amount) } : c,
            );
          } else {
            updatedCards = updatedCards.map((c) =>
              c.id === tx.accountId ? { ...c, currentBalance: subtractMoney(c.currentBalance, tx.amount) } : c,
            );
          }
        }
      } else if (tx.type === 'transfer') {
        // Reverse both signed legs and the separate fee once. Older fees were stored negative.
        for (const row of prev.transactions) {
          if (removedIds.has(row.id) && row.accountId && row.accountType) {
            reverseAmount(
              Math.abs(row.amount),
              row.accountId,
              row.accountType,
              row.type === 'transfer' && row.amount > 0,
            );
          }
        }
      }

      const nowIso = new Date().toISOString();
      const auditTransaction: Transaction = {
        id: `trans-del-${Date.now()}`,
        type: 'expense',
        title: `Transaction Deleted: ${tx.title}`,
        amount: 0,
        date: todayLocal(),
        category: 'Transaction Deletion',
        referenceId: txId,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      return {
        ...prev,
        transactions: [auditTransaction, ...prev.transactions.filter((t) => !removedIds.has(t.id))],
        cashAccounts: updatedCash,
        cards: updatedCards,
        incomes: updatedIncomes,
        expenses: updatedExpenses,
        debts: updatedDebts,
        creditCardPurchases: updatedCreditCardPurchases,
        creditCardInstallments: updatedCreditCardInstallments,
        creditCardInstallmentPayments: updatedCreditCardInstallmentPayments,
      };
    });
    setEditingTransactionId(null);
  };

  // Rule: Internal Transfers
  const handleTransferFunds = (
    fromId: string,
    fromType: 'cash' | 'card',
    toId: string,
    toType: 'cash' | 'card',
    amount: number,
    note: string,
    date: string,
    charge: number = 0,
  ) => {
    if (fromId === toId && fromType === toType) {
      showToast('error', 'Source and destination accounts cannot be the same.');
      return false;
    }

    const transferId = `trans-grp-${Date.now()}`;
    const transOutId = `trans-${Date.now()}-out`;
    const transInId = `trans-${Date.now()}-in`;

    // 1. Validate balance (computed from current state; B5: no side effects inside updater)
    const account = (id: string, type: 'cash' | 'card') =>
      type === 'cash'
        ? state.cashAccounts.find((c) => c.id === id)
        : state.cards.find((c) => c.id === id && !c.isCanceled && !c.isFrozen);
    const source = account(fromId, fromType);
    if (
      !source ||
      !account(toId, toType) ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      !Number.isFinite(charge) ||
      charge < 0
    ) {
      showToast('error', 'Check both accounts, amount and fee.');
      return false;
    }
    const sourceAccountBalance =
      'balance' in source
        ? source.balance
        : source.currentBalance + (source.cardType === 'Credit' ? (source.limit ?? 0) : 0);
    if (compareMoney(sourceAccountBalance, addMoney(amount, charge)) < 0) {
      showToast('error', 'Insufficient balance in the source account including transfer charges.');
      return false;
    }

    updateState((prev) => {
      // 2. Perform transfer
      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      // Deduct from source (amount + charge)
      if (fromType === 'cash') {
        updatedCash = updatedCash.map((c) =>
          c.id === fromId ? { ...c, balance: subtractMoney(c.balance, addMoney(amount, charge)) } : c,
        );
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === fromId ? { ...c, currentBalance: subtractMoney(c.currentBalance, addMoney(amount, charge)) } : c,
        );
      }

      // Add to destination
      if (toType === 'cash') {
        updatedCash = updatedCash.map((c) => (c.id === toId ? { ...c, balance: addMoney(c.balance, amount) } : c));
      } else {
        updatedCards = updatedCards.map((c) =>
          c.id === toId ? { ...c, currentBalance: addMoney(c.currentBalance, amount) } : c,
        );
      }

      // 3. Transactions
      const fromName =
        fromType === 'cash'
          ? prev.cashAccounts.find((x) => x.id === fromId)?.name || 'Cash'
          : prev.cards.find((x) => x.id === fromId)?.cardName || 'Bank Card';
      const toName =
        toType === 'cash'
          ? prev.cashAccounts.find((x) => x.id === toId)?.name || 'Cash'
          : prev.cards.find((x) => x.id === toId)?.cardName || 'Bank Card';

      const nowIso = new Date().toISOString();

      const transOut: Transaction = {
        id: transOutId,
        type: 'transfer',
        title: `Transfer to ${toName}: ${note}`,
        amount: -amount,
        charge,
        date,
        category: 'Transfer Out',
        accountId: fromId,
        accountType: fromType,
        targetAccountId: toId,
        targetAccountType: toType,
        referenceId: transferId,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const transIn: Transaction = {
        id: transInId,
        type: 'transfer',
        title: `Transfer from ${fromName}: ${note}`,
        amount: amount,
        charge,
        date,
        category: 'Transfer In',
        accountId: toId,
        accountType: toType,
        targetAccountId: fromId,
        targetAccountType: fromType,
        referenceId: transferId,
        updated_at: nowIso,
        updatedAt: nowIso,
      };

      const newTransactions: Transaction[] = [transOut, transIn];

      if (charge > 0) {
        const transFeeId = `trans-${Date.now()}-char`;
        const transFee: Transaction = {
          id: transFeeId,
          type: 'expense',
          title: `Transfer Fee/Charge: ${fromName} to ${toName}`,
          amount: charge,
          date,
          category: 'Transfer Fee',
          accountId: fromId,
          accountType: fromType,
          referenceId: transferId,
          updated_at: nowIso,
          updatedAt: nowIso,
        };
        newTransactions.push(transFee);
      }

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        transactions: [...newTransactions, ...prev.transactions],
      };
    });
    return true;
  };
  const handleEditTransaction = (txId: string, newData: TransactionUpdate) => {
    updateState((prev) => {
      const tx = prev.transactions.find((t) => t.id === txId);
      if (!tx) return prev;

      let updatedCash = [...prev.cashAccounts];
      let updatedCards = [...prev.cards];

      const changeBalance = (amountAdded: number, accountId: string, accountType: string) => {
        if (accountType === 'cash') {
          updatedCash = updatedCash.map((c) =>
            c.id === accountId ? { ...c, balance: addMoney(c.balance, amountAdded) } : c,
          );
        } else if (accountType === 'card') {
          updatedCards = updatedCards.map((c) =>
            c.id === accountId ? { ...c, currentBalance: addMoney(c.currentBalance, amountAdded) } : c,
          );
        }
      };

      if (tx.type === 'transfer') {
        const stamp = new Date().toISOString();
        return {
          ...prev,
          transactions: prev.transactions.map((row) => {
            if (row.id === tx.id)
              return {
                ...row,
                title: newData.title,
                date: newData.date,
                category: newData.category,
                updated_at: stamp,
                updatedAt: stamp,
              };
            if (
              tx.referenceId &&
              row.referenceId === tx.referenceId &&
              (row.type === 'transfer' || row.category === 'Transfer Fee')
            )
              return { ...row, date: newData.date, updated_at: stamp, updatedAt: stamp };
            return row;
          }),
        };
      }
      // 1. Reverse the old transaction
      if (tx.type === 'income' || tx.type === 'deposit' || tx.type === 'financing') {
        if (tx.accountId && tx.accountType) changeBalance(-tx.amount, tx.accountId, tx.accountType);
      } else if (tx.type === 'expense' || tx.type === 'debt_payment' || tx.type === 'withdrawal') {
        if (tx.accountId && tx.accountType) changeBalance(tx.amount, tx.accountId, tx.accountType);
      }

      // 2. Apply the new transaction
      if (tx.type === 'income' || tx.type === 'deposit' || tx.type === 'financing') {
        changeBalance(newData.amount, newData.accountId, newData.accountType);
      } else if (tx.type === 'expense' || tx.type === 'debt_payment' || tx.type === 'withdrawal') {
        changeBalance(-newData.amount, newData.accountId, newData.accountType);
      }

      let updatedIncomes = [...prev.incomes];
      let updatedExpenses = [...prev.expenses];
      let updatedDebts = [...prev.debts];

      const nowIso = new Date().toISOString();

      if (tx.type === 'income') {
        updatedIncomes = updatedIncomes.map((income) =>
          income.id === tx.referenceId
            ? {
                ...income,
                amount: newData.amount,
                source: newData.title,
                category: newData.category as CategoryIncome,
                date: newData.date,
                targetAccountId: newData.accountId,
                targetType: newData.accountType,
                updated_at: nowIso,
                updatedAt: nowIso,
              }
            : income,
        );
      } else if (tx.type === 'expense') {
        updatedExpenses = updatedExpenses.map((e) =>
          e.id === tx.referenceId
            ? {
                ...e,
                amount: newData.amount,
                title: newData.title,
                date: newData.date,
                category: newData.category as CategoryExpense,
                paymentMethodId: newData.accountId,
                paymentMethodType: newData.accountType,
                updated_at: nowIso,
                updatedAt: nowIso,
              }
            : e,
        );
      } else if (tx.type === 'debt_payment') {
        updatedDebts = updatedDebts.map((d) => {
          const removedPayment = d.payments?.find((p) => p.id === tx.referenceId);
          if (removedPayment) {
            const difference = newData.amount - tx.amount;
            const nextRemaining = Math.max(0, d.remainingAmount - difference);
            return {
              ...d,
              remainingAmount: nextRemaining,
              updated_at: nowIso,
              updatedAt: nowIso,
              payments: d.payments.map((p) =>
                p.id === tx.referenceId
                  ? {
                      ...p,
                      amount: newData.amount,
                      date: newData.date,
                      paidFromId: newData.accountId,
                      paidFromType: newData.accountType,
                      updated_at: nowIso,
                      updatedAt: nowIso,
                    }
                  : p,
              ),
              status: nextRemaining === 0 ? 'Fully Repaid' : 'Active',
            };
          }
          return d;
        });
      }

      return {
        ...prev,
        cashAccounts: updatedCash,
        cards: updatedCards,
        incomes: updatedIncomes,
        expenses: updatedExpenses,
        debts: updatedDebts,
        transactions: prev.transactions.map((t) =>
          t.id === txId
            ? {
                ...t,
                ...newData,
                updated_at: nowIso,
                updatedAt: nowIso,
              }
            : t,
        ),
      };
    });
    setEditingTransactionId(null);
  };

  const handleMarkNotificationRead = (id: string) => {
    updateState((prev) => ({
      ...prev,
      notifications: prev.notifications.map((n) => (n.id === id ? { ...n, read: true } : n)),
    }));
  };

  const handleClearNotification = (id: string) => {
    updateState((prev) => ({
      ...prev,
      notifications: prev.notifications.filter((n) => n.id !== id),
    }));
  };

  const handleClearAllNotifications = () => {
    const count = state.notifications.length;
    updateState((prev) => ({
      ...prev,
      notifications: [],
    }));
    showToast(`Cleared ${count} notification${count === 1 ? '' : 's'}`, 'success');
  };

  // JSON state upload restoration
  const handleJSONRestore = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const loaded = JSON.parse(event.target?.result as string);
        const validation = validateData(LedgerRestorePayloadSchema, loaded);
        if (!validation.success) {
          showToast('error', 'Invalid backup file. Expected a ledger export object.');
          return;
        }
        const loadedJson = loaded;

        let stateToLoad: Record<string, unknown> | null = null;
        let originalOwner = '';

        if (loadedJson.version === 'EM_BUDGET_SECURE_EX_V1' && loadedJson.data) {
          stateToLoad = loadedJson.data;
          originalOwner = loadedJson.exportedBy || '';
        } else if (loadedJson.cashAccounts && loadedJson.cards && loadedJson.transactions) {
          stateToLoad = loadedJson;
        }

        if (stateToLoad) {
          const sanitizedState: Record<string, unknown> = { ...DEFAULT_APP_STATE };
          let droppedTotal = 0;
          for (const field of LEDGER_COLLECTION_FIELDS) {
            if (stateToLoad[field] === undefined) continue;
            const { records, dropped } = sanitizeImportedList(stateToLoad[field]);
            droppedTotal += dropped;
            sanitizedState[field] = records;
          }
          // Carry over any remaining non-collection fields (pinCode, pinEnabled,
          // currency, version, timestamps, etc.).
          for (const key of Object.keys(stateToLoad)) {
            if (!(LEDGER_COLLECTION_FIELDS as readonly string[]).includes(key)) {
              sanitizedState[key] = stateToLoad[key];
            }
          }

          savePreRestoreBackup(state);
          updateState(() => sanitizedState as unknown as AppState);

          if (droppedTotal > 0) {
            showToast('warning', `Backup imported with ${droppedTotal} invalid record(s) skipped.`);
          } else {
            showToast(
              'success',
              originalOwner && originalOwner !== 'Anonymous'
                ? `Personal ledger belonging to ${originalOwner} imported successfully! All records linked to your active identity.`
                : 'Database restored successfully! Ledger tracks have re-balanced.',
            );
          }

          // Trigger manual push to ensure data is synced to cloud immediately
          const { autoSync } = getSupabaseConfig();
          if (autoSync && userEmail) {
            syncStateToSupabase(userEmail, sanitizedState as unknown as AppState, true).then((res) => {
              if (res.success) {
                showToast('success', 'Imported data pushed to cloud automatically!');
              } else {
                logger.warn('Auto-push failed after import:', res.error);
                showToast('error', 'Imported data failed to push to cloud.');
              }
            });
          }
        } else {
          showToast('error', 'Invalid backup file. Requisite database structures were missing.');
        }
      } catch {
        showToast('error', 'File decode failure. Try with a valid export JSON backup.');
      }
    };
    reader.readAsText(file);
  };

  // 3. AGGREGATES & BALANCES COMPUTERS
  const now = new Date();
  const currentMonthLabel = now.toLocaleString('default', { month: 'long' });
  const currentMonthFormat = `-${String(now.getMonth() + 1).padStart(2, '0')}-`;

  const netWorthBreakdown = calculateNetWorth(state);
  const totalCashAmount = netWorthBreakdown.cash;
  const totalDebitCardsAmount = netWorthBreakdown.debitCards;
  const totalCreditCardsAmount = netWorthBreakdown.creditCardLiabilities;
  const totalDebtsAmount = netWorthBreakdown.debts;
  const totalLoansGiven = netWorthBreakdown.loansGiven;
  const aggregateActiveWealth = netWorthBreakdown.netWorth;

  // The generic transaction editor cannot adjust a linked principal balance.
  const openLedgerEntry = (id: string | null) => {
    const row = state.transactions.find((t) => t.id === id);
    if (row?.referenceId) {
      const ref = row.referenceId;
      if (state.loansGiven.some((l) => l.id === ref || l.settlements.some((p) => p.id === ref))) {
        setActiveTab('loans');
        showToast('info', 'Manage linked loan transactions in Loans.');
        return;
      }
      if (state.debts.some((d) => d.id === ref || d.payments.some((p) => p.id === ref))) {
        setActiveTab('debts');
        showToast('info', 'Manage linked debt transactions in Debts.');
        return;
      }
    }
    setEditingTransactionId(id);
  };
  const currentMonthInflow = state.transactions
    .filter((t) => t.type === 'income' && t.date.includes(currentMonthFormat))
    .reduce((sum, t) => sum + t.amount, 0);

  const currentMonthOutflow = state.transactions
    .filter((t) => t.type === 'expense' && t.date.includes(currentMonthFormat))
    .reduce((sum, t) => sum + t.amount, 0);

  // Compute live budgets dynamically from database transactions and subscriptions
  const computedBudgets = (state.budgets || []).map((budget) => {
    const budgetCategoryLower = budget.category.toLowerCase().trim();

    // Sum transactions under this category
    const matchingTx = state.transactions.filter((t) => {
      if (!t.category) return false;
      const tCategoryLower = t.category.toLowerCase().trim();
      return tCategoryLower === budgetCategoryLower && t.type === 'expense';
    });

    const txSpentSum = matchingTx.reduce((sum, t) => sum + Math.abs(t.amount), 0);

    // Sum active subscriptions under this category
    const matchingSubs = (state.subscriptions || []).filter((s) => {
      if (!s.category || s.status !== 'Active') return false;
      return s.category.toLowerCase().trim() === budgetCategoryLower;
    });

    const subsSpentSum = matchingSubs.reduce((sum, s) => sum + s.amount, 0);

    const totalSpent = txSpentSum + subsSpentSum;

    // Map itemized records
    const subBreakdown = [
      ...matchingTx.map((t) => ({
        name: t.title || 'Transaction spend',
        spent: Math.abs(t.amount),
      })),
      ...matchingSubs.map((s) => ({
        name: `${s.name} (Subscription)`,
        spent: s.amount,
      })),
    ];

    return {
      ...budget,
      spent: matchingTx.length > 0 || matchingSubs.length > 0 ? totalSpent : budget.spent,
      subBreakdown: subBreakdown.length > 0 ? subBreakdown : budget.subBreakdown || [],
    };
  });

  const applyCloudLedger = (cloud: AppState) => {
    ledgerGeneration.current++;
    hydrationInFlight.current = false;
    setState(migrateStateCards(cloud));
    setRealtimeSyncStatus('synced');
    setRealtimeSyncError(null);
  };
  // Minimal auth gate — center card with mono
  if (isCheckingAuth) {
    return (
      <div id="auth-loading-screen" className="min-h-screen bg-[var(--bg)] flex items-center justify-center p-6">
        <div className="card p-8 text-center w-full max-w-[360px]">
          <div
            className="w-7 h-7 rounded-full border border-[var(--line)] border-t-[var(--ink)] animate-spin mx-auto motion-reduce:animate-none"
            aria-hidden
          />
          <p className="eyebrow mt-4">{isAppLockInit ? 'Verifying locks' : 'Checking session'}</p>
          <p className="mono text-[12px] text-[var(--ink-2)] mt-1.5">
            {isAppLockInit ? 'Checking app locks…' : 'Verifying secure device…'}
          </p>
        </div>
      </div>
    );
  }

  // ======================= APP-LOCK GATE =======================
  // Rendered INSTEAD of the whole workspace while locked: no ledger DOM mounts
  // until the PIN/passkey is verified. isUnlocked stays true, so background
  // sync/realtime effects keep the session warm underneath the gate.
  if (isAppLocked) {
    return (
      <LockScreen
        email={userEmail}
        appLockEnabled={!!appLockStatus?.appLockEnabled}
        pinEnabled={!!appLockStatus?.pinEnabled}
        hasBiometric={(appLockStatus?.biometricCount ?? 0) > 0}
        onUnlocked={handleAppLockUnlocked}
        onSwitchAccount={handleAppLockSwitchAccount}
        onForgotPin={handleAppLockForgotPin}
      />
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <div
        id="full-workspace-view"
        className="min-h-[100dvh] w-full max-w-full bg-[var(--bg)] text-[var(--ink)] flex flex-col lg:flex-row font-sans selection:bg-[var(--ink)] selection:text-[var(--bg)] antialiased relative"
      >
        <div className="workspace-shell">
          <div className="masthead" inert={!isUnlocked}>
            <header id="header-brand-rail">
              <button aria-label="Go to overview" onClick={() => setActiveTab('dashboard')}>
                <Brand />
              </button>

              <div id="header-sync-pill" className="hidden md:flex items-center justify-center flex-1 px-4">
                <span
                  className="mono text-[11px] inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)]"
                  title={syncView.detail}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${syncView.dotClass} motion-reduce:animate-none`}
                    aria-hidden
                  />
                  {syncView.label}
                </span>
              </div>

              {/* right: controls */}
              <div className="flex items-center gap-2 shrink-0">
                {/* theme toggle — pill with 180ms rotate */}
                <button
                  onClick={toggleTheme}
                  aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
                  className="w-9 h-9 rounded-full bg-[var(--surface-2)] border border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ink)]"
                  title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
                >
                  <motion.span
                    key={theme}
                    initial={{ rotate: -90, opacity: 0 }}
                    animate={{ rotate: 0, opacity: 1 }}
                    exit={{ rotate: 90, opacity: 0 }}
                    transition={{ duration: 0.18, ease: 'easeOut' }}
                    className="flex items-center justify-center"
                  >
                    {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                  </motion.span>
                </button>

                {/* command / search */}
                <button
                  onClick={() => setIsCommandPaletteOpen(true)}
                  aria-label="Open command palette"
                  className="hidden md:inline-flex items-center gap-1.5 btn-ghost px-3 py-1.5 text-[12px] h-8"
                >
                  <Search size={17} />
                  <span className="hidden md:inline">Search</span>
                  <span className="mono text-[10px] px-1 py-0.5 rounded border border-[var(--line)] bg-[var(--surface-2)] hidden lg:inline">
                    {' '}
                    Ctrl K
                  </span>
                </button>
                {/* mobile search icon */}
                <button
                  onClick={() => setIsCommandPaletteOpen(true)}
                  aria-label="Search"
                  className="md:hidden w-9 h-9 rounded-full bg-[var(--surface-2)] border border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)] flex items-center justify-center"
                >
                  <Search size={14} />
                </button>

                {/* notifications */}
                <button
                  onClick={() => setIsNotifOpen(true)}
                  aria-label={`Notifications${state.notifications.filter((n) => !n.read).length ? ` (${state.notifications.filter((n) => !n.read).length} unread)` : ''}`}
                  className="relative w-9 h-9 rounded-full bg-[var(--surface-2)] border border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)] flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ink)]"
                  id="header-notification-trigger"
                >
                  <Bell size={14} />
                  {state.notifications.filter((n) => !n.read).length > 0 && (
                    <span
                      className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-[var(--danger)] border-2 border-[var(--surface)] rounded-full motion-reduce:animate-none"
                      aria-hidden
                    />
                  )}
                </button>

                {/* profile avatar + sync dot */}
                <div className="relative shrink-0" id="header-profile-cluster">
                  <button
                    onClick={() => setIsProfileOpen(true)}
                    aria-label="Open profile"
                    title={userEmail}
                    className="w-9 h-9 rounded-full overflow-hidden border border-[var(--line)] bg-[var(--surface-2)] flex items-center justify-center text-[11px] font-bold text-[var(--ink)] hover:border-[var(--line-strong)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ink)]"
                    id="header-profile-trigger"
                  >
                    {state.userProfile?.avatarUrl ? (
                      <img
                        src={state.userProfile.avatarUrl}
                        alt={state.userProfile.name || 'Profile'}
                        className="w-full h-full object-cover"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <span>{(state.userProfile?.name?.charAt(0) || 'U').toUpperCase()}</span>
                    )}
                  </button>

                  {/* Sync is only ever shown as text on md+ (the pill) and in a footer
                  that scrolls away, so on a phone there was no way to tell whether a
                  saved edit had reached the cloud. The dot carries the colour at every
                  width; tapping it reads out the reason, since mobile has no hover. */}
                  <button
                    type="button"
                    onClick={() =>
                      showToast(
                        syncView.detail,
                        syncView.tone === 'synced' ? 'success' : syncView.tone === 'pending' ? 'info' : 'warning',
                      )
                    }
                    title={syncView.detail}
                    aria-label={`Cloud sync: ${syncView.label}. ${syncView.detail}`}
                    className="absolute -bottom-1.5 -right-1.5 flex items-center justify-center p-1.5 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ink)]"
                    id="header-sync-indicator"
                  >
                    <span
                      className={`w-2.5 h-2.5 rounded-full border-2 border-[var(--surface)] ${syncView.dotClass} motion-reduce:animate-none`}
                      aria-hidden
                    />
                  </button>
                </div>
              </div>
              <button
                className="settings-trigger"
                title="Settings"
                aria-label="Settings"
                onClick={() => setIsSettingsOpen(true)}
              >
                <Settings size={18} />
              </button>
            </header>
            {isUnlocked && (
              <Navigation
                active={activeTab}
                navigate={setActiveTab}
                compact={isNavCollapsed}
                toggle={() => setIsNavCollapsed((v) => !v)}
              />
            )}
          </div>

          {/* Profile Modal */}
          {isProfileOpen && (
            <div
              className="fixed inset-0 bg-[var(--ink)]/40 backdrop-blur-[2px] flex items-center justify-center z-50 p-4"
              onClick={() => setIsProfileOpen(false)}
            >
              <div
                ref={profileRef}
                role="dialog"
                aria-label="Profile"
                aria-modal="true"
                onClick={(e) => e.stopPropagation()}
                className="profile-dialog"
              >
                <React.Suspense fallback={null}>
                  <ProfileSection
                    state={{ ...state, userProfile: { ...state.userProfile, email: userEmail } }}
                    updateState={updateState}
                    onOpenSettings={() => {
                      setIsProfileOpen(false);
                      setIsSettingsOpen(true);
                    }}
                    onLogout={() => {
                      performLogout();
                      setIsProfileOpen(false);
                    }}
                    onClose={() => setIsProfileOpen(false)}
                  />
                </React.Suspense>
              </div>
            </div>
          )}

          {/* ======================= RE-LOCK SCREEN INTERACTION ======================= */}
          {!isUnlocked && (
            <EmailLogin
              onUnlocked={async (email, token, rememberMe, deviceToken, googleProfile) => {
                if (googleProfile?.name || googleProfile?.picture) {
                  pendingGoogleProfile.current = googleProfile;
                }
                authSession.setToken(token);
                authSession.setEmail(email);
                localStorage.setItem('auth_user_email', email);
                localStorage.setItem('auth_session_token', token);
                if (rememberMe && deviceToken) {
                  localStorage.setItem('auth_device_token', deviceToken);
                  authSession.setDeviceToken(deviceToken);
                }
                setUserEmail(email);
                // FAST PAINT: unlock right away from the local mirror, then let
                // the cloud sync land in the background (same pattern as the
                // mount boot gate). Keep pending local edits intact.
                const localAtLogin = loadStateFromStorage(DEFAULT_APP_STATE, email);
                const localState = migrateStateCards(localAtLogin);
                setState(localState);
                setIsUnlocked(true);
                setActiveTab('dashboard');
                const generation = ++ledgerGeneration.current;
                hydrationInFlight.current = true;

                void (async () => {
                  try {
                    await ensureSupabaseConfigFromBackend();
                    const result = await syncStateFromSupabase(email, {
                      localAtLogin,
                      isCurrent: () => generation === ledgerGeneration.current,
                    });
                    if (generation !== ledgerGeneration.current) return;
                    hydrationInFlight.current = false;
                    if (result.success && result.state) {
                      const cloud = migrateStateCards(result.state);
                      setState((prev) => (isStateDirty(email) ? { ...prev } : cloud));
                    } else {
                      setRealtimeSyncStatus('error');
                      setRealtimeSyncError(result.error || 'Could not load the cloud ledger.');
                    }
                  } catch (err) {
                    hydrationInFlight.current = false;
                    logger.warn('Fatal error syncing from database, continuing offline...', err);
                  }
                })();
                // App-lock is intentionally NOT gated here: after a fresh password
                // login the user goes straight into the app. The lock screen is
                // shown only on reload/app-reopen (see verifyDevice mount gate) or
                // after the configured idle auto-lock timeout (see useIdleAutoLock).
                // Remember this device for future app-lock skips
                if (rememberMe) {
                  try {
                    await issueTrustedDevice(email);
                  } catch (err) {
                    logger.warn('Could not issue trusted-device cookie:', err);
                  }
                }
              }}
            />
          )}

          {/* 2. MAIN VIEWPORT AREA */}
          <main className="workspace-main" inert={!isUnlocked}>
            {/* =================== WEB CONTENT CANVAS =================== */}
            {isUnlocked && (
              <section className="space-y-6 w-full animate-fade-in" id="central-web-canvas">
                {/* Header block for current active tab */}
                {activeTab !== 'dashboard' && (
                  <div className="page-title" key={`title-${activeTab}`} id="tab-header-block">
                    <div className="min-w-0 pr-3 space-y-1">
                      <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-[var(--ink)] capitalize leading-none">
                        {activeTab === 'accounts'
                          ? 'Wallets'
                          : activeTab === 'inflow_outflow'
                            ? 'Transactions'
                            : activeTab === 'budgets'
                              ? 'Budgets'
                              : activeTab === 'goals'
                                ? 'Savings goals'
                                : activeTab === 'debts'
                                  ? 'Debts'
                                  : activeTab === 'loans'
                                    ? 'Loans given'
                                    : 'Reports'}
                      </h1>
                    </div>
                  </div>
                )}

                {/* Supabase Error Diagnostics Banner */}
                {realtimeSyncStatus === 'error' && (
                  <details
                    open={reviewExpanded}
                    onToggle={(e) => expandReview(e.currentTarget.open)}
                    id="supabase-sync-error-diagnostic-panel"
                    className="sync-warning"
                  >
                    <summary>
                      <CloudOff size={17} />
                      Cloud sync paused <span>Review</span>
                    </summary>
                    <p className="text-sm text-[var(--ink-2)] break-words">
                      {realtimeSyncError ||
                        'Your changes may only be on this device. Check Settings before continuing.'}
                    </p>
                    {realtimeSyncError === conflictMessage && (
                      <SyncReview key={userEmail} email={userEmail} local={state} onLoad={applyCloudLedger} />
                    )}
                    <button className="btn-ghost" onClick={() => exportStateAsJSON(state, userEmail)}>
                      Export local backup
                    </button>
                  </details>
                )}

                {/* Active Canvas Body */}
                <div key={activeTab} className="page-body" data-view={activeTab}>
                  {/* =================== CASE: TAB: DASHBOARD =================== */}
                  {activeTab === 'dashboard' && (
                    <LazyTab>
                      <Dashboard
                        onSms={() => {
                          openSms.current = true;
                          setActiveTab('inflow_outflow');
                        }}
                        onRecover={(prior, id) => {
                          const t = prior.transactions.find((row) => row.id === id);
                          if (
                            !t ||
                            !t.accountId ||
                            !t.accountType ||
                            !t.referenceId ||
                            t.charge ||
                            t.targetAccountId ||
                            prior.currency !== state.currency ||
                            state.transactions.some((row) => row.id === id || row.referenceId === t.referenceId) ||
                            state.expenses.some((row) => row.id === t.referenceId) ||
                            state.incomes.some((row) => row.id === t.referenceId)
                          ) {
                            showToast('Check the currency and linked records before restoring.', 'error');
                            return;
                          }
                          const wallet =
                            t.accountType === 'card'
                              ? state.cards.find((row) => row.id === t.accountId)?.cardName
                              : state.cashAccounts.find((row) => row.id === t.accountId)?.name;
                          if (!wallet) {
                            showToast('The original wallet is unavailable.', 'error');
                            return;
                          }
                          if (
                            !window.confirm(
                              'Re-enter ' +
                                t.title +
                                ' as a new ' +
                                t.type +
                                ' of ' +
                                formatMoney(state.currency, t.amount) +
                                ' in ' +
                                wallet +
                                '? This will change the wallet balance.',
                            )
                          )
                            return;
                          const expense = prior.expenses.find(
                            (row) =>
                              row.id === t.referenceId &&
                              row.paymentMethodId === t.accountId &&
                              row.amount === t.amount,
                          );
                          const income = prior.incomes.find(
                            (row) =>
                              row.id === t.referenceId &&
                              row.targetAccountId === t.accountId &&
                              row.amount === t.amount,
                          );
                          if (t.type === 'expense' && expense)
                            handleAddExpense(
                              expense.title,
                              expense.description,
                              t.amount,
                              t.date,
                              expense.category,
                              t.accountId,
                              t.accountType,
                            );
                          else if (t.type === 'income' && income)
                            handleAddIncome(
                              t.amount,
                              t.date,
                              income.source,
                              income.category,
                              t.accountId,
                              t.accountType,
                            );
                          else showToast('Original record unavailable. Review the saved version.', 'error');
                        }}
                        onRestore={(snapshot) => {
                          if (
                            isStateDirty(userEmail) ||
                            realtimeSyncStatus === 'error' ||
                            !isEmailLoadedFromCloud(userEmail)
                          ) {
                            showToast('Finish syncing before restoring a version.', 'error');
                            return;
                          }
                          if (
                            snapshot.userProfile.email.trim().toLowerCase() !== userEmail.trim().toLowerCase() ||
                            !window.confirm(
                              'Restore this entire financial ledger on all synced devices? A backup of your current ledger will download first.',
                            )
                          )
                            return;
                          exportStateAsJSON(state, userEmail);
                          savePreRestoreBackup(state);
                          updateState((prev) => ({
                            ...snapshot,
                            userProfile: prev.userProfile,
                            pinEnabled: prev.pinEnabled,
                            pinCode: prev.pinCode,
                            notifications: prev.notifications,
                          }));
                        }}
                        state={state}
                        userEmail={userEmail}
                        aggregateActiveWealth={aggregateActiveWealth}
                        totalCashAmount={totalCashAmount}
                        totalDebitCardsAmount={totalDebitCardsAmount}
                        totalCreditCardsAmount={totalCreditCardsAmount}
                        totalDebtsAmount={totalDebtsAmount}
                        totalLoansGiven={totalLoansGiven}
                        currentMonthLabel={currentMonthLabel}
                        currentMonthInflow={currentMonthInflow}
                        currentMonthOutflow={currentMonthOutflow}
                        setActiveTab={setActiveTab}
                        onTransfer={showTransfer}
                        setEditingTransactionId={openLedgerEntry}
                        onNotificationClick={() => setIsNotifOpen(true)}
                        onAddIncome={handleAddIncome}
                        onAddExpense={handleAddExpense}
                      />
                    </LazyTab>
                  )}

                  {/* =================== CASE: TAB: BUDGETS =================== */}
                  {activeTab === 'budgets' && (
                    <LazyTab>
                      <BudgetsSection
                        budgets={computedBudgets}
                        currency={state.currency}
                        onUpdateBudgetLimit={handleUpdateBudgetLimit}
                        onAddBudget={handleAddBudget}
                        onRemoveBudget={handleRemoveBudget}
                        onClearAllBudgets={handleClearAllBudgets}
                      />
                    </LazyTab>
                  )}

                  {/* =================== CASE: TAB: GOALS =================== */}
                  {activeTab === 'goals' && (
                    <LazyTab>
                      <GoalsSection
                        goals={state.savingsGoals || []}
                        currency={state.currency}
                        cashAccounts={state.cashAccounts}
                        onAddGoal={handleAddGoal}
                        onModifyGoalFunds={handleModifyGoalFunds}
                        onRemoveGoal={handleRemoveGoal}
                        onClearAllGoals={handleClearAllGoals}
                      />
                    </LazyTab>
                  )}

                  {/* =================== CASE: TAB: ACCOUNTS =================== */}
                  {activeTab === 'accounts' && (
                    <LazyTab>
                      <div className="space-y-6">
                        <CashCardManagement
                          action={walletAction}
                          clearAction={setWalletAction}
                          cashAccounts={state.cashAccounts}
                          cards={state.cards}
                          onAddCashAccount={handleAddCashAccount}
                          onEditCashAccount={handleEditCashAccount}
                          onAddCard={handleAddCard}
                          onDeleteCard={handleDeleteCard}
                          onDeleteCashAccount={handleDeleteCashAccount}
                          currency={state.currency}
                          onUpdateCard={handleUpdateCard}
                          onApplyCardCharge={handleApplyCardCharge}
                          onDeleteCardCharge={handleDeleteCardCharge}
                        />
                        <TransferFunds
                          cashAccounts={state.cashAccounts}
                          cards={state.cards}
                          currency={state.currency}
                          onTransferFunds={handleTransferFunds}
                        />
                      </div>
                    </LazyTab>
                  )}

                  {/* =================== CASE: TAB: INFLOWS_OUTFLOWS =================== */}
                  {activeTab === 'inflow_outflow' && (
                    <LazyTab>
                      <div className="entry-workspace">
                        <div className="col-span-1 lg:col-span-5 xl:col-span-4 w-full">
                          <InflowsOutflows
                            openSms={openSms}
                            transactions={state.transactions}
                            loans={state.loansGiven}
                            debts={state.debts}
                            onMove={handleTransferFunds}
                            onFinance={(purpose, card, amount, date, person, linked, due) => {
                              if (purpose === 'lend' && person.length >= 3) {
                                handleAddLoan({
                                  borrowerName: person,
                                  totalAmount: amount,
                                  dateGiven: date,
                                  sourceAccountId: card.id,
                                  sourceAccountType: 'card',
                                  sourceAccountName: card.cardName,
                                  notes: '',
                                });
                                return true;
                              }
                              if (purpose === 'borrow' && person.length >= 3 && due >= date)
                                return handleAddDebt(
                                  {
                                    debtSource: person,
                                    totalAmount: amount,
                                    dueDate: due,
                                    notes: '',
                                    accountId: card.id,
                                    accountType: 'card',
                                    accountName: card.cardName,
                                  },
                                  date,
                                );
                              if (
                                purpose === 'repaid' &&
                                state.loansGiven.some(
                                  (l) => l.id === linked && compareMoney(l.remainingAmount, amount) >= 0,
                                )
                              ) {
                                handleMakeLoanSettlement(linked, amount, card.id, 'card', card.cardName, 0, date);
                                return true;
                              }
                              if (
                                purpose === 'pay' &&
                                state.debts.some((d) => d.id === linked && compareMoney(d.remainingAmount, amount) >= 0)
                              ) {
                                handleMakeDebtPayment(linked, amount, card.id, 'card', 0, date);
                                return true;
                              }
                              showToast('error', 'Check the name, dates and outstanding balance.');
                              return false;
                            }}
                            cashAccounts={state.cashAccounts}
                            cards={state.cards}
                            onAddIncome={handleAddIncome}
                            onAddExpense={handleAddExpense}
                            currency={state.currency}
                          />
                        </div>
                        <div className="col-span-1 lg:col-span-7 xl:col-span-8 w-full">
                          <SubscriptionManagement
                            subscriptions={state.subscriptions || []}
                            cashAccounts={state.cashAccounts}
                            cards={state.cards}
                            currency={state.currency}
                            onAddSubscription={handleAddSubscription}
                            onDeleteSubscription={handleDeleteSubscription}
                            onToggleSubscriptionStatus={handleToggleSubscriptionStatus}
                            onPaySubscription={handlePaySubscription}
                          />
                        </div>
                      </div>
                    </LazyTab>
                  )}

                  {/* =================== CASE: TAB: DEBTS =================== */}
                  {activeTab === 'debts' && (
                    <LazyTab>
                      <div className="space-y-6">
                        <DebtTracker
                          debts={state.debts}
                          cashAccounts={state.cashAccounts}
                          cards={state.cards}
                          onAddDebt={handleAddDebt}
                          onIncreaseDebt={handleIncreaseDebt}
                          onMakeDebtPayment={handleMakeDebtPayment}
                          onDeleteDebt={handleDeleteDebt}
                          currency={state.currency}
                        />
                        <CreditCardManagement
                          creditCards={state.cards.filter((c) => c.cardType === 'Credit')}
                          cashAccounts={state.cashAccounts}
                          cards={state.cards}
                          currency={state.currency}
                          transactions={state.transactions}
                          creditCardPurchases={state.creditCardPurchases}
                          creditCardInstallments={state.creditCardInstallments}
                          creditCardInstallmentPayments={state.creditCardInstallmentPayments}
                          onPayCard={handlePayCreditCard}
                          onAddPurchase={handleAddCreditCardPurchase}
                          onUpdateCard={handleUpdateCard}
                          onCreateInstallmentPlan={handleCreateInstallmentPlan}
                          onPayInstallmentPayment={handlePayInstallmentPayment}
                        />
                      </div>
                    </LazyTab>
                  )}

                  {/* =================== CASE: TAB: LOANS =================== */}
                  {activeTab === 'loans' && (
                    <LazyTab>
                      <div className="space-y-6">
                        <LoansTracker
                          loans={state.loansGiven || []}
                          cashAccounts={state.cashAccounts}
                          cards={state.cards}
                          onAddLoan={handleAddLoan}
                          onAddSettlement={handleMakeLoanSettlement}
                          onDeleteLoan={handleDeleteLoan}
                          onIncreaseLoan={handleIncreaseLoan}
                          currency={state.currency}
                        />
                      </div>
                    </LazyTab>
                  )}

                  {/* =================== CASE: TAB: REPORTS =================== */}
                  {activeTab === 'reports' && (
                    <LazyTab>
                      <ReportsCentre
                        transactions={state.transactions}
                        incomes={state.incomes}
                        expenses={state.expenses}
                        debts={state.debts}
                        loansGiven={state.loansGiven || []}
                        currency={state.currency}
                        cashAccounts={state.cashAccounts}
                        cards={state.cards}
                        onSelectTransaction={openLedgerEntry}
                        subscriptions={state.subscriptions || []}
                        onToggleSubscriptionStatus={handleToggleSubscriptionStatus}
                        onPaySubscription={handlePaySubscription}
                      />
                    </LazyTab>
                  )}
                </div>

                {isMobileNavOpen && (
                  <WorkspaceMenu
                    active={activeTab}
                    navigate={setActiveTab}
                    close={() => setIsMobileNavOpen(false)}
                    settings={() => setIsSettingsOpen(true)}
                    profile={() => setIsProfileOpen(true)}
                    alerts={() => setIsNotifOpen(true)}
                    logout={performLogout}
                  >
                    {/* Compact Interactive Quick Statistics */}
                    <div className="p-4 bg-[var(--surface-2)] border border-[var(--line)] rounded-2xl flex justify-around items-center gap-3">
                      <div className="text-center">
                        <span className="eyebrow block mb-0.5">Net Worth</span>
                        <span
                          className={`text-xs font-mono font-bold leading-none ${aggregateActiveWealth < 0 ? 'text-[var(--danger)]' : 'text-[var(--ink)]'}`}
                        >
                          {formatMoney(state.currency, aggregateActiveWealth, { maxFractionDigits: 0 })}
                        </span>
                      </div>
                      <div className="w-px h-6 bg-[var(--line)]" />
                      <div className="text-center">
                        <span className="eyebrow block mb-0.5">Cashflow</span>
                        <span
                          className={`text-xs mono font-bold leading-none ${currentMonthInflow - currentMonthOutflow >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-[var(--danger)]'}`}
                        >
                          {formatMoney(state.currency, currentMonthInflow - currentMonthOutflow, {
                            maxFractionDigits: 0,
                          })}
                        </span>
                      </div>
                      <div className="w-px h-6 bg-[var(--line)]" />
                      <div className="text-center">
                        <span className="eyebrow block mb-0.5">Savings Rate</span>
                        <span className="text-xs font-semibold mono text-[var(--ink)] leading-none">
                          {currentMonthInflow > 0
                            ? Math.round(((currentMonthInflow - currentMonthOutflow) / currentMonthInflow) * 100)
                            : 0}
                          %
                        </span>
                      </div>
                    </div>
                  </WorkspaceMenu>
                )}
                {/* Notification sheet slideover drawer */}
                <NotificationDrawer
                  notifications={state.notifications}
                  onMarkRead={handleMarkNotificationRead}
                  onClear={handleClearNotification}
                  onClearAll={handleClearAllNotifications}
                  isOpen={isNotifOpen}
                  onClose={() => setIsNotifOpen(false)}
                />

                {/* System Settings overlay modal */}
                {isSettingsOpen && (
                  <React.Suspense fallback={null}>
                    <SettingsModal
                      onCloudLoaded={applyCloudLedger}
                      onLedgerWiped={(empty) => {
                        ledgerGeneration.current++;
                        hydrationInFlight.current = false;
                        setState(empty);
                      }}
                      state={state}
                      userEmail={userEmail}
                      updateState={updateState}
                      exportStateAsJSON={exportStateAsJSON}
                      handleJSONRestore={handleJSONRestore}
                      isOpen={isSettingsOpen}
                      onClose={() => {
                        setIsSettingsOpen(false);
                        // Pick up app-lock changes (PIN, always-lock, idle timeout)
                        // without needing a reload.
                        if (userEmail) {
                          void getAppLockStatus(userEmail).then((s) => {
                            if (s) setAppLockStatus(s);
                          });
                        }
                      }}
                      onLogout={() => {
                        performLogout();
                        setIsSettingsOpen(false);
                      }}
                    />
                  </React.Suspense>
                )}
              </section>
            )}
          </main>

          {editingTransactionId && state.transactions.some((t) => t.id === editingTransactionId) && (
            <React.Suspense fallback={null}>
              <TransactionEditModal
                transaction={state.transactions.find((t) => t.id === editingTransactionId)!}
                cashAccounts={state.cashAccounts}
                cards={state.cards}
                onClose={() => setEditingTransactionId(null)}
                onDelete={handleDeleteTransaction}
                onSave={handleEditTransaction}
                currency={state.currency}
              />
            </React.Suspense>
          )}

          {/* Global Command Palette System */}
          <CommandPalette
            isOpen={isCommandPaletteOpen}
            onClose={() => setIsCommandPaletteOpen(false)}
            onSelectAction={(actionId) => {
              if (actionId === 'add-expense' || actionId === 'add-income') {
                setQuickEntry(actionId === 'add-expense' ? 'expense' : 'income');
              } else if (actionId === 'transfer-funds') {
                showTransfer();
              } else if (actionId === 'add-card') {
                setWalletAction('card');
                setActiveTab('accounts');
              } else if (actionId === 'nav-dashboard') {
                setActiveTab('dashboard');
              } else if (actionId === 'nav-transactions') {
                setActiveTab('reports');
              } else if (actionId === 'nav-budgets') {
                setActiveTab('budgets');
              } else if (actionId === 'nav-reports') {
                setActiveTab('reports');
              }
            }}
          />

          {/* Mobile Bottom Navigation Bar */}
          {isUnlocked && (
            <QuickActionModal
              isOpen={!!quickEntry}
              initialType={quickEntry ?? 'expense'}
              onClose={() => setQuickEntry(null)}
              state={state}
              onAddIncome={handleAddIncome}
              onAddExpense={handleAddExpense}
              onCreateWallet={() => {
                setQuickEntry(null);
                setActiveTab('accounts');
              }}
            />
          )}
          <BottomNavigation
            activeTab={
              activeTab === 'accounts'
                ? 'wallets'
                : activeTab === 'inflow_outflow'
                  ? 'transactions'
                  : activeTab === 'dashboard'
                    ? 'dashboard'
                    : 'more'
            }
            isMoreOpen={isMobileNavOpen}
            onTabChange={(tabId) => {
              setIsMobileNavOpen(false);
              if (tabId === 'home' || tabId === 'dashboard') setActiveTab('dashboard');
              else if (tabId === 'wallets') setActiveTab('accounts');
              else if (tabId === 'transactions') setActiveTab('inflow_outflow');
              else if (tabId === 'reports') setActiveTab('reports');
            }}
            onMoreClick={() => setIsMobileNavOpen(!isMobileNavOpen)}
            onQuickActionClick={() => setQuickEntry('expense')}
            inert={!isUnlocked}
          />

          {/* 3. WORKSPACE FOOTER CORE STATUS */}
          <footer
            className="bg-[var(--surface)] border-t border-[var(--line)] px-6 py-3.5 z-10 flex flex-col md:flex-row justify-between items-center text-[11px] text-[var(--ink-2)] mono gap-3"
            inert={!isUnlocked}
          >
            <div className="flex items-center gap-2">
              <CircleDot size={12} className={`${syncView.textClass} motion-reduce:animate-none`} />
              <span title={syncView.detail}>{syncView.detail}</span>
            </div>
            <div className="flex gap-4">
              <span>
                © 2026 — Designed & Developed by{' '}
                <a
                  href="https://emalyaditha.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[var(--ink)] hover:underline transition-colors inline-block py-3 -my-2 px-1"
                >
                  Emal Yaditha
                </a>
                . All rights reserved.
              </span>
            </div>
          </footer>
        </div>{' '}
        {/* End of content wrapper canvas area */}
      </div>
    </MotionConfig>
  );
}
