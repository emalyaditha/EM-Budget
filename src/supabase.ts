import { StatementFeesSchema } from './validators';
import type { SupabaseClient, SupabaseClientOptions } from '@supabase/supabase-js';
import { createClient } from '@supabase/supabase-js';
import type { AppState, Budget, LoanGiven, SavingsGoal, Subscription } from './types';
import { createDefaultAppState, DEFAULT_APP_STATE } from './initialData';
import { authSession } from './services/authSession';
import { safeJson, fetchWithTimeout, withTimeout, retryWithBackoff } from './lib/api';
import { logger } from './lib/logger';
import {
  beginEdit,
  confirmedLedger,
  canAcceptPull,
  canResumeFromCloud,
  conflictMessage,
  editId,
  expectedVersion,
  readSnapshot,
  rememberVersion,
  resetVersions,
  sameLedger,
} from './lib/ledgerVersion';
import { mergeIndependent } from './lib/mergeIndependent';
import {
  saveStateToStorage,
  clearStateDirty,
  clearTombstones,
  markStateDirty,
  generateUniqueId,
  isStateDirty,
} from './utils';

const URL_STORAGE_KEY = 'cashflow_supabase_url_v1';
const KEY_STORAGE_KEY = 'cashflow_supabase_key_v1';
const AUTO_SYNC_KEY = 'cashflow_supabase_auto_sync_v1';

// Synchronized states cache to prevent redundant pushes
let lastSyncedStatesCache: { [email: string]: string } = {};

// Per-email serialized sync chains. The transactional sync RPC performs a
// per-user delete-all + mirror re-insert, so two in-flight syncs can clobber
// each other when an older one completes after a newer one (last-writer-wins by
// network timing, not edit order). Chaining guarantees syncs run in initiation
// order and the newest state is always the last committed.
const syncChains: { [email: string]: Promise<unknown> } = {};

// Survives HMR module re-execution so a re-created client is detected across
// hot reloads (module-level state resets, globalThis does not).
const globalCache = globalThis as { __lastClientKey?: string };

export function clearSyncedStatesCache() {
  lastSyncedStatesCache = {};
}

// Session safety guard to prevent background pushes with empty state before a successful fetch
const loadedFromCloudEmails = new Set<string>();
const pulls = new Map<string, symbol>();

export function markEmailAsLoadedFromCloud(email: string) {
  loadedFromCloudEmails.add(email.trim().toLowerCase());
}

export function isEmailLoadedFromCloud(email: string): boolean {
  return loadedFromCloudEmails.has(email.trim().toLowerCase());
}

export function resetLoadedFromCloud() {
  loadedFromCloudEmails.clear();
  resetVersions();
  pulls.clear();
}

// Default provided by the user
export function getSupabaseConfig() {
  let url = (localStorage.getItem(URL_STORAGE_KEY) || import.meta.env.VITE_SUPABASE_URL || '').trim();
  let key = (localStorage.getItem(KEY_STORAGE_KEY) || import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

  // Guard against stringified 'undefined' or 'null'
  if (url === 'undefined' || url === 'null') url = '';
  if (key === 'undefined' || key === 'null') key = '';

  // Auto-swapped or misconfigured variable detection
  if (url.startsWith('eyJ') && (key.startsWith('http://') || key.startsWith('https://'))) {
    const temp = url;
    url = key;
    key = temp;
  }

  // Decode JWT to extract the Project Reference ID if URL is a JWT
  if (url.startsWith('eyJ')) {
    try {
      const parts = url.split('.');
      if (parts.length >= 2) {
        const payloadStr = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
        const payload = JSON.parse(payloadStr);
        if (payload && payload.ref) {
          if (!key || key === '' || key === url) {
            key = url;
          }
          url = `https://${payload.ref}.supabase.co`;
        }
      }
    } catch (e) {
      logger.error('[Supabase Autocorrect] Failed to decode JWT payload:', e);
    }
  }

  const storedAutoSync = localStorage.getItem(AUTO_SYNC_KEY);
  const autoSync = storedAutoSync === null ? true : storedAutoSync === 'true';

  if (!url) {
    logger.warn('[CONFIG] Supabase URL is missing!');
  } else if (!url.startsWith('https://') && !url.startsWith('http://')) {
    logger.warn('[CONFIG] Supabase URL must start with http:// or https://');
  }

  if (!key) {
    logger.warn('[CONFIG] Supabase ANON Key is missing!');
  }

  return { url, key, autoSync };
}

export function saveSupabaseConfig(url: string, key: string, autoSync: boolean) {
  localStorage.setItem(URL_STORAGE_KEY, url.trim());
  localStorage.setItem(KEY_STORAGE_KEY, key.trim());
  localStorage.setItem(AUTO_SYNC_KEY, String(autoSync));
}

// Resolve Supabase config from the backend when the current device has no
// build-time VITE_ env vars baked in and nothing saved in localStorage yet.
// The anon key is public (VITE_ prefix), so /api/config returns it freely.
export async function ensureSupabaseConfigFromBackend(): Promise<void> {
  const current = getSupabaseConfig();
  if (current.url && current.key) return;
  try {
    const base = import.meta.env.VITE_API_URL || '';
    const res = await fetchWithTimeout(
      `${base}/api/config`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      5000,
    );
    const data = await safeJson(res);
    if (!data) return;
    const newUrl = (data.supabaseUrl || '').trim();
    const newKey = (data.supabaseKey || '').trim();
    if (!newUrl) return;
    const cfg = getSupabaseConfig();
    saveSupabaseConfig(newUrl, newKey || cfg.key, cfg.autoSync);
  } catch (e) {
    logger.warn('[Config] Failed to auto-load Supabase config from backend:', e);
  }
}

// Pull the user's subscriptions from the database through the backend, which
// uses the service-role key (bypasses RLS). Returns the canonical Subscription
// objects, or [] on any failure so callers can proceed harmlessly.
export async function refreshSubscriptionsFromBackend(email: string, token: string): Promise<Subscription[]> {
  try {
    const base = import.meta.env.VITE_API_URL || '';
    const res = await fetchWithTimeout(
      `${base}/api/sync/refresh-subscriptions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ email }),
      },
      8000,
    );
    const data = await safeJson(res);
    if (data && data.success && Array.isArray(data.subscriptions)) {
      return data.subscriptions;
    }
    return [];
  } catch (e) {
    logger.warn('[Sync] Backend subscription refresh failed:', e);
    return [];
  }
}

let supabaseClientInstance: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient | null {
  const { url, key } = getSupabaseConfig();
  if (!url || !key || (!url.startsWith('https://') && !url.startsWith('http://'))) {
    return null;
  }
  try {
    const token = authSession.getToken();
    const email = authSession.getEmail() || '';
    const clientKey = `${url}:${token}:${email}`;

    if (!supabaseClientInstance || globalCache.__lastClientKey !== clientKey) {
      const config: SupabaseClientOptions<'public'> = {
        auth: {
          persistSession: false,
        },
      };

      if (token) {
        config.global = {
          headers: {
            'x-user-email': email,
            'x-session-token': token,
          },
        };
      }

      supabaseClientInstance = createClient(url, key, config);
      globalCache.__lastClientKey = clientKey;
    }
    return supabaseClientInstance;
  } catch (error) {
    logger.error('Failed to create Supabase client:', error);
    return null;
  }
}

// Static column contract derived from supabase/migrations. The sync path relies
// on these exact names, so any edit must ship a matching migration.
// bank_cards carries credit-card metadata (due_date, min_payment, apr,
// last_payment_date) that round-trips with the app's card fields.
const SCHEMA_COLUMNS: { [tableName: string]: string[] } = {
  ledger_states: ['id', 'user_email', 'state', 'updated_at'],
  bank_cards: [
    'id',
    'user_email',
    'card_name',
    'bank_name',
    'card_type',
    'current_balance',
    'card_number',
    'is_canceled',
    'limit',
    'is_limit_locked',
    'is_frozen',
    'card_theme',
    'updated_at',
    'locked_amount',
    'due_date',
    'min_payment',
    'apr',
    'last_payment_date',
  ],
  cash_accounts: ['id', 'user_email', 'name', 'balance', 'updated_at'],
  transactions: [
    'id',
    'user_email',
    'type',
    'title',
    'amount',
    'charge',
    'transfer_charge',
    'date',
    'category',
    'account_id',
    'account_type',
    'target_account_id',
    'target_account_type',
    'reference_id',
    'updated_at',
  ],
  debts: [
    'id',
    'user_email',
    'debt_source',
    'total_amount',
    'remaining_amount',
    'due_date',
    'notes',
    'payments',
    'account_id',
    'account_type',
    'account_name',
    'updated_at',
  ],
  incomes: [
    'id',
    'user_email',
    'amount',
    'date',
    'source',
    'category',
    'target_account_id',
    'target_type',
    'updated_at',
  ],
  expenses: [
    'id',
    'user_email',
    'title',
    'description',
    'amount',
    'date',
    'category',
    'payment_method_id',
    'payment_method_type',
    'updated_at',
  ],
  notifications: ['id', 'user_email', 'type', 'message', 'date', 'read', 'updated_at'],
  subscriptions: [
    'id',
    'user_email',
    'name',
    'amount',
    'billing_cycle',
    'due_date',
    'category',
    'status',
    'payment_method_id',
    'payment_method_type',
    'last_paid_date',
    'updated_at',
  ],
  loans_given: [
    'id',
    'user_email',
    'borrower_name',
    'total_amount',
    'remaining_amount',
    'date_given',
    'source_account_id',
    'source_account_type',
    'source_account_name',
    'status',
    'notes',
    'settlements',
    'updated_at',
  ],
  spending_envelopes: ['id', 'user_email', 'category', 'limit', 'spent', 'icon', 'sub_breakdown', 'updated_at'],
  credit_card_installments: [
    'id',
    'user_email',
    'card_id',
    'purchase_id',
    'original_amount',
    'tenure_months',
    'processing_fee',
    'monthly_payment',
    'start_date',
    'status',
    'next_payment_date',
    'payments_made',
    'updated_at',
  ],
  credit_card_installment_payments: [
    'id',
    'installment_id',
    'payment_number',
    'amount_due',
    'amount_paid',
    'due_date',
    'paid_date',
    'status',
    'updated_at',
  ],
};

/**
 * Returns the migration-verified column list for a table.
 * Synchronous (no network I/O); returns a copy so callers cannot mutate the
 * canonical schema.
 */
export function getSchemaColumns(tableName: string): string[] {
  return (SCHEMA_COLUMNS[tableName] || []).slice();
}

/**
 * Deterministic mapper: translates camelCase state properties to snake_case
 * database columns, limited to the migration-verified static schema.
 */
function mapObjectToColumns(
  item: object,
  columns: string[],
  email: string,
  mappingRules: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const i = item as Record<string, unknown>;

  // Set identity binding
  if (columns.includes('user_email')) {
    result['user_email'] = email;
  } else if (columns.includes('userEmail')) {
    result['userEmail'] = email;
  }

  // Set timestamp marker: ONLY default to current timestamp if the item DOES NOT ALREADY HAVE an updated_at or updatedAt value or date!
  const getExistingTs = (obj: Record<string, unknown>): string | undefined => {
    if (!obj) return undefined;
    const ts = obj.updated_at || obj.updatedAt || obj.created_at || obj.createdAt;
    if (typeof ts === 'string' && ts) return ts;
    if (typeof ts === 'number' && !isNaN(ts)) return new Date(ts).toISOString();
    const dateVal = obj.date;
    if (typeof dateVal === 'string' || typeof dateVal === 'number') {
      try {
        const d = new Date(dateVal);
        if (!isNaN(d.getTime())) return d.toISOString();
      } catch {
        // ignore
      }
      if (typeof dateVal === 'string') return dateVal;
    }
    const dateGiven = obj.dateGiven;
    if (typeof dateGiven === 'string' || typeof dateGiven === 'number') {
      try {
        const d = new Date(dateGiven);
        if (!isNaN(d.getTime())) return d.toISOString();
      } catch {
        // ignore
      }
      if (typeof dateGiven === 'string') return dateGiven;
    }
    return undefined;
  };

  const existingTimestamp = getExistingTs(i);
  if (columns.includes('updated_at')) {
    result['updated_at'] = existingTimestamp || new Date().toISOString();
  } else if (columns.includes('updatedAt')) {
    result['updatedAt'] = existingTimestamp || new Date().toISOString();
  }

  // Pre-load explicit mapping overrides
  for (const [colName, val] of Object.entries(mappingRules)) {
    // If the database has it
    if (columns.includes(colName)) {
      result[colName] = val;
    }
  }

  // Set individual properties matching either format
  for (const col of columns) {
    if (col === 'user_email' || col === 'userEmail' || col === 'updated_at' || col === 'updatedAt') {
      continue;
    }
    if (result[col] !== undefined) {
      continue;
    }
    if (i[col] !== undefined) {
      result[col] = i[col];
      continue;
    }

    // Automatically match snake <-> camel casings
    const camel = col.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    const snake = col.replace(/([A-Z])/g, '_$1').toLowerCase();

    if (i[camel] !== undefined) {
      result[col] = i[camel];
    } else if (i[snake] !== undefined) {
      result[col] = i[snake];
    }
  }

  return result;
}

/**
 * Explicitly forces a card cancellation directly in the database
 */
export async function forceCancelCardInSupabase(email: string, cardId: string): Promise<void> {
  const client = getSupabaseClient();
  if (!client) return;
  try {
    const { error } = await client
      .from('bank_cards')
      .update({ is_canceled: true })
      .eq('user_email', email)
      .eq('id', cardId)
      .select();
    if (error) {
      logger.warn(`Supabase explicit cancel update failed:`, error);
    }
  } catch (err) {
    logger.warn(`Failed to execute explicit card cancel override`, err);
  }
}

/**
 * Updates the user name and optional avatar_url in the auth_accounts table
 */
export async function updateAuthAccountName(email: string, name: string, avatarUrl?: string): Promise<void> {
  const client = getSupabaseClient();
  if (!client) return;
  try {
    const updatePayload: Record<string, unknown> = { name };
    if (avatarUrl !== undefined) {
      updatePayload.avatar_url = avatarUrl;
    }
    const { error } = await client.from('auth_accounts').update(updatePayload).eq('email', email);
    if (error) {
      throw error;
    }
  } catch (err) {
    logger.warn(`Failed to update profile in auth_accounts`, err);
    throw err;
  }
}

const wiping = new Set<string>();

export async function truncateAllDataInSupabase(email: string, previous: AppState) {
  const key = email.trim().toLowerCase();
  if (!key || wiping.has(key))
    return { success: false as const, error: 'Invalid account or wipe already in progress.' };
  const empty = {
    ...createDefaultAppState(),
    userProfile: { ...previous.userProfile, email: key },
    currency: previous.currency,
    pinCode: previous.pinCode,
    pinEnabled: previous.pinEnabled,
  };
  // Always queue a real transaction behind older writes, even for a cached empty ledger.
  delete lastSyncedStatesCache[key];
  const pending = syncStateToSupabase(key, empty, true, true);
  wiping.add(key);
  try {
    const result = await pending;
    if (!result.success) return { success: false as const, error: result.error };
    return { success: true as const, state: empty };
  } finally {
    wiping.delete(key);
  }
}

/**
 * Retry budget for the single sync path (transactional sync_complete_ledger
 * RPC, B2). Exported so tests can shrink the retry delay; the RPC is the only
 * write path, so transient failures are retried with exponential backoff
 * before the error is surfaced to the caller.
 */
export const SYNC_RPC_RETRY = {
  maxRetries: 2,
  baseDelayMs: 500,
};

/**
 * Pushes the current application state to the supabase ledger_states table
 * AND synchronizes all relational tables: bank_cards, cash_accounts, transactions
 */
export async function syncStateToSupabase(
  email: string,
  state: AppState,
  bypassSafetyGuard = false,
  wipe = false,
): Promise<{ success: boolean; error?: string }> {
  if (wiping.has(email.trim().toLowerCase())) return { success: false, error: 'Ledger wipe in progress.' };
  // 0. Safety check: prevent overwriting the database if the state was never loaded in this session
  if (!bypassSafetyGuard && !isEmailLoadedFromCloud(email)) {
    logger.warn(
      '[SYNC SAFETY GUARD] Aborted push/auto-sync because the database state has not been successfully pulled or synchronized in this session yet. This prevents blank local state from destroying existing user data.',
    );
    return { success: false, error: 'Database state has not been successfully fetched in this session.' };
  }

  const client = getSupabaseClient();
  if (!client) {
    return { success: false, error: 'Supabase URL or Anon Key is missing or invalid.' };
  }

  const currentStateString = JSON.stringify(state);
  const cacheKey = email.trim().toLowerCase();
  const originalEdit = editId(cacheKey);
  const revision = generateUniqueId();
  const confirm = () => {
    lastSyncedStatesCache[cacheKey] = currentStateString;
    if (editId(cacheKey) === originalEdit) {
      clearStateDirty(email);
      clearTombstones(email);
    }
    return { success: true };
  };
  markStateDirty(email);
  const doPush = async (): Promise<{ success: boolean; error?: string }> => {
    try {
      if (!wipe && editId(cacheKey) !== originalEdit)
        return { success: false, error: 'A newer local edit is waiting to sync.' };
      if (!wipe && lastSyncedStatesCache[cacheKey] === currentStateString) {
        const remote = await readSnapshot(client, email);
        if (remote.version !== (expectedVersion(cacheKey) ?? 'empty')) {
          if (!sameLedger(state, remote.state, cacheKey)) return { success: false, error: conflictMessage };
          rememberVersion(cacheKey, remote.version, state);
        }
        return confirm();
      }
      // 1. Map all arrays for modern transactional database sync
      const cardsCols = getSchemaColumns('bank_cards');
      const spendingEnvelopesCols = getSchemaColumns('spending_envelopes');

      const recordsSpendingEnvelopes = (state.budgets || []).map((b) =>
        mapObjectToColumns(b, spendingEnvelopesCols, email, {
          id: b.id,
          category: b.category,
          limit: b.limit,
          spent: b.spent || 0,
          icon: b.icon || 'TrendingUp',
          sub_breakdown: b.subBreakdown || [],
        }),
      );

      const recordsCards = (state.cards || []).map((card) => {
        const mapped = mapObjectToColumns(card, cardsCols, email, {
          id: card.id,
          current_balance: card.currentBalance,
          currentBalance: card.currentBalance,
          card_name: card.cardName,
          cardName: card.cardName,
          bank_name: card.bankName,
          bankName: card.bankName,
          card_type: card.cardType,
          cardType: card.cardType,
          card_number: card.cardNumber || null,
          cardNumber: card.cardNumber || null,
          card_theme: card.cardTheme || 'obsidian',
        });
        mapped.is_canceled = Boolean(
          card.isCanceled === true || (card as unknown as Record<string, unknown>).is_canceled === true,
        );
        delete mapped.is_cancelled;
        delete mapped.isCanceled;
        if (cardsCols.includes('limit')) mapped.limit = card.limit !== undefined ? card.limit : null;
        if (cardsCols.includes('is_limit_locked'))
          mapped.is_limit_locked = card.isLimitLocked !== undefined ? Boolean(card.isLimitLocked) : true;
        if (cardsCols.includes('is_frozen'))
          mapped.is_frozen = card.isFrozen !== undefined ? Boolean(card.isFrozen) : false;
        if (cardsCols.includes('locked_amount'))
          mapped.locked_amount = card.lockedAmount !== undefined ? card.lockedAmount : null;
        if (cardsCols.includes('due_date')) mapped.due_date = card.dueDate !== undefined ? card.dueDate : null;
        if (cardsCols.includes('min_payment'))
          mapped.min_payment = card.minPayment !== undefined ? card.minPayment : null;
        if (cardsCols.includes('apr')) mapped.apr = card.apr !== undefined ? card.apr : null;
        if (cardsCols.includes('last_payment_date'))
          mapped.last_payment_date = card.lastPaymentDate !== undefined ? card.lastPaymentDate : null;
        return mapped;
      });

      const cashCols = getSchemaColumns('cash_accounts');
      const recordsCash = (state.cashAccounts || []).map((acc) =>
        mapObjectToColumns(acc, cashCols, email, {
          id: acc.id,
          name: acc.name,
          balance: acc.balance,
        }),
      );

      const txCols = getSchemaColumns('transactions');
      const recordsTx = (state.transactions || []).map((tx) =>
        mapObjectToColumns(tx, txCols, email, {
          id: tx.id,
          type: tx.type,
          title: tx.title,
          amount: tx.amount,
          charge: tx.charge || 0,
          transfer_charge: (tx as unknown as Record<string, unknown>).transferCharge || tx.charge || 0,
          date: tx.date,
          category: tx.category,
          account_id: tx.accountId || null,
          accountType: tx.accountType || null,
          account_type: tx.accountType || null,
          target_account_id: tx.targetAccountId || null,
          targetAccountType: tx.targetAccountType || null,
          target_account_type: tx.targetAccountType || null,
          reference_id: tx.referenceId || null,
        }),
      );

      const debtsCols = getSchemaColumns('debts');
      const recordsDebts = (state.debts || []).map((debt) =>
        mapObjectToColumns(debt, debtsCols, email, {
          id: debt.id,
          debt_source: debt.debtSource,
          total_amount: debt.totalAmount,
          remaining_amount: debt.remainingAmount,
          due_date: debt.dueDate,
          notes: debt.notes || null,
          payments: debt.payments || [],
          account_id: debt.accountId || null,
          account_type: debt.accountType || null,
          account_name: debt.accountName || null,
        }),
      );

      const incomesCols = getSchemaColumns('incomes');
      const recordsIncomes = (state.incomes || []).map((inc) =>
        mapObjectToColumns(inc, incomesCols, email, {
          id: inc.id,
          amount: inc.amount,
          date: inc.date,
          source: inc.source,
          category: inc.category,
          target_account_id: inc.targetAccountId,
          target_type: inc.targetType,
        }),
      );

      const expensesCols = getSchemaColumns('expenses');
      const recordsExpenses = (state.expenses || []).map((exp) =>
        mapObjectToColumns(exp, expensesCols, email, {
          id: exp.id,
          title: exp.title,
          description: exp.description || null,
          amount: exp.amount,
          date: exp.date,
          category: exp.category,
          payment_method_id: exp.paymentMethodId,
          payment_method_type: exp.paymentMethodType,
        }),
      );

      const notificationsCols = getSchemaColumns('notifications');
      const recordsNotifications = (state.notifications || []).map((notif) =>
        mapObjectToColumns(notif, notificationsCols, email, {
          id: notif.id,
          type: notif.type,
          message: notif.message,
          date: notif.date,
          read: notif.read,
        }),
      );

      const subscriptionsCols = getSchemaColumns('subscriptions');
      const recordsSubscriptions = (state.subscriptions || []).map((sub) =>
        mapObjectToColumns(sub, subscriptionsCols, email, {
          id: sub.id,
          name: sub.name,
          amount: sub.amount,
          billing_cycle: sub.billingCycle,
          due_date: sub.dueDate,
          category: sub.category,
          status: sub.status,
          payment_method_id: sub.paymentMethodId || null,
          payment_method_type: sub.paymentMethodType || null,
          last_paid_date: sub.lastPaidDate || null,
          instance_type: sub.instanceType || null,
        }),
      );

      const loansCols = getSchemaColumns('loans_given');
      const recordsLoans = (state.loansGiven || []).map((loan) =>
        mapObjectToColumns(loan, loansCols, email, {
          id: loan.id,
          borrower_name: loan.borrowerName,
          total_amount: loan.totalAmount,
          remaining_amount: loan.remainingAmount,
          date_given: loan.dateGiven,
          source_account_id: loan.sourceAccountId,
          source_account_type: loan.sourceAccountType,
          source_account_name: loan.sourceAccountName,
          status: loan.status,
          notes: loan.notes || null,
          settlements: loan.settlements || [],
        }),
      );

      const installmentsCols = getSchemaColumns('credit_card_installments');
      const recordsInstallments = (state.creditCardInstallments || []).map((inst) =>
        mapObjectToColumns(inst, installmentsCols, email, {
          id: inst.id,
          card_id: inst.cardId,
          purchase_id: inst.purchaseId,
          original_amount: inst.originalAmount,
          tenure_months: inst.tenureMonths,
          processing_fee: inst.processingFee,
          monthly_payment: inst.monthlyPayment,
          start_date: inst.startDate,
          status: inst.status,
          next_payment_date: inst.nextPaymentDate || null,
          payments_made: inst.paymentsMade,
        }),
      );

      const instPaymentsCols = getSchemaColumns('credit_card_installment_payments');
      const recordsInstPayments = (state.creditCardInstallmentPayments || []).map((pay) =>
        mapObjectToColumns(pay, instPaymentsCols, email, {
          id: pay.id,
          installment_id: pay.installmentId,
          payment_number: pay.paymentNumber,
          amount_due: pay.amountDue,
          amount_paid: pay.amountPaid,
          due_date: pay.dueDate,
          paid_date: pay.paidDate || null,
          status: pay.status,
        }),
      );

      const sanitizedState = {
        ...state,
        pinCode: '',
        syncRevision: revision,
        syncParent: expectedVersion(cacheKey) ?? 'empty',
      };

      // 2. SINGLE SYNC PATH: the transactional sync_complete_ledger RPC
      // (SECURITY DEFINER, 14-param, migration 20260905240000) mirrors every
      // relational table for this user inside one Postgres transaction and is
      // the only write path (B2). The former row-by-row client fallback was
      // removed because it could drift from the RPC (partial writes, stale
      // delete semantics, per-table column guessing). On transient failure the
      // RPC is retried with exponential backoff, then the error is surfaced.
      const rpcPayload = {
        p_email: email,
        p_state: sanitizedState,
        p_cards: recordsCards,
        p_cash_accounts: recordsCash,
        p_transactions: recordsTx,
        p_debts: recordsDebts,
        p_incomes: recordsIncomes,
        p_expenses: recordsExpenses,
        p_notifications: recordsNotifications,
        p_subscriptions: recordsSubscriptions,
        p_loans_given: recordsLoans,
        p_spending_envelopes: recordsSpendingEnvelopes,
        p_installments: recordsInstallments,
        p_installment_payments: recordsInstPayments,
      };

      let committedVersion = revision;
      try {
        const conflict = await retryWithBackoff(
          async () => {
            const remote = await readSnapshot(client, email);
            if (remote.version === revision) return; // response lost after commit
            if (!wipe && remote.version !== sanitizedState.syncParent) {
              if (!sameLedger(state, remote.state, cacheKey)) return conflictMessage;
              committedVersion = remote.version;
              return;
            }
            if (wipe) sanitizedState.syncParent = remote.version;
            const { data: rpcRes, error: rpcErr } = await client.rpc('sync_complete_ledger', rpcPayload);
            if (rpcErr) {
              throw new Error(rpcErr.message);
            }
            if (!rpcRes || rpcRes.success !== true) {
              throw new Error(rpcRes?.error || 'Unknown RPC result structure');
            }
          },
          {
            maxRetries: SYNC_RPC_RETRY.maxRetries,
            baseDelayMs: SYNC_RPC_RETRY.baseDelayMs,
            onRetry: (attempt, err) => {
              logger.warn(
                `[TRANSACTIONAL SYNC ENGINE] sync_complete_ledger attempt ${attempt} failed (${err.message}); retrying...`,
              );
            },
          },
        );
        if (conflict) return { success: false, error: conflict };
      } catch (rpcErr) {
        const rpcErrorMsg = rpcErr instanceof Error ? rpcErr.message : String(rpcErr);
        logger.error('[TRANSACTIONAL SYNC ENGINE] sync_complete_ledger failed after retries:', rpcErrorMsg);
        return { success: false, error: rpcErrorMsg };
      }

      // The RPC commits the snapshot and relational records together. A second
      // upsert here could overwrite the next device's newer transaction.
      rememberVersion(cacheKey, committedVersion, state);
      return confirm();
    } catch (err) {
      logger.error('Supabase State Push Error:', err);
      return { success: false, error: err instanceof Error ? err.message : 'Database transaction error.' };
    }
  };

  // Serialize per-email: run this push only after any previously-started push
  // for the same account has settled, so the most recent state wins and an
  // older in-flight sync can never clobber a newer one.
  const run = (syncChains[cacheKey] ?? Promise.resolve()).then(() =>
    retryWithBackoff(doPush, { maxRetries: 2, baseDelayMs: 2000, maxDelayMs: 5000 }),
  );
  // The chain must never be poisoned by a rejected prior sync.
  syncChains[cacheKey] = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Generic mapper to convert database snake_case records to camelCase for AppState.
 */
function mapDatabaseResultToState(item: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const numericFields = new Set([
    'totalAmount',
    'remainingAmount',
    'amount',
    'balance',
    'currentBalance',
    'limit',
    'charge',
    'transferCharge',
    'lockedAmount',
    'apr',
    'minPayment',
  ]);

  for (const key of Object.keys(item)) {
    const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

    let val = item[key];
    if (numericFields.has(camelKey)) {
      if (typeof val === 'string') {
        const parsed = Number(val);
        val = isNaN(parsed) ? 0 : parsed;
      } else if (typeof val === 'number' && isNaN(val)) {
        val = 0;
      } else if (val === null || val === undefined) {
        val = 0;
      }
    }

    result[camelKey] = val;
  }

  // Safe-guard aliases for common typos and boolean transformations
  if (result.isCancelled !== undefined && result.isCanceled === undefined) {
    result.isCanceled = result.isCancelled;
  }
  if (result.isFrozen === undefined) {
    result.isFrozen = false;
  } else {
    result.isFrozen = Boolean(result.isFrozen);
  }

  const timestamp = item.updated_at || item.updatedAt || item.created_at || item.createdAt;
  if (timestamp) {
    result.updated_at = timestamp;
    result.updatedAt = timestamp;
  }

  return result;
}

// Poll just the revision, never the full payment history on an idle device.
export async function cloudRevisionChanged(email: string) {
  const client = getSupabaseClient();
  const key = email.trim().toLowerCase();
  const expected = expectedVersion(key);
  if (!client) return false;
  if (!expected || expected.startsWith('legacy:')) return true;
  try {
    const { data, error } = await withTimeout(
      Promise.resolve(
        client
          .from('ledger_states')
          .select('revision:state->>syncRevision')
          .eq('user_email', key)
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ),
      8000,
      'Check ledger revision',
    );
    return !error && !!data && data.revision !== expected;
  } catch {
    return false;
  }
}

/**
 * Pulls the latest state from the supabase ledger_states table AND all relational tables.
 */
export async function syncStateFromSupabase(
  email: string,
  options: {
    replacePending?: boolean;
    manual?: boolean;
    isCurrent?: () => boolean;
    reviewedVersion?: string;
    localAtLogin?: AppState;
    matchingCopy?: AppState;
    reconcileLocal?: AppState;
  } = {},
): Promise<{ success: boolean; state?: AppState; error?: string }> {
  const client = getSupabaseClient();
  if (!client) {
    return { success: false, error: 'Supabase URL or Anon Key is missing or invalid.' };
  }

  const cacheKey = email.trim().toLowerCase();
  let matchingCopy = options.matchingCopy;
  const ticket = Symbol();
  pulls.set(cacheKey, ticket);
  const started = editId(cacheKey);
  const pending = syncChains[cacheKey];
  await pending;
  const SYNC_TIMEOUT = 15000;

  const doSync = async (): Promise<{ success: boolean; state?: AppState; error?: string }> => {
    try {
      const { version, state: snapshot } = await readSnapshot(client, email);
      const accept = (result: AppState) => {
        if (version === 'empty' && expectedVersion(cacheKey) && expectedVersion(cacheKey) !== 'empty')
          return { success: false, error: 'Your saved cloud ledger could not be read. Local data retained.' };
        if (
          options.isCurrent?.() === false ||
          pulls.get(cacheKey) !== ticket ||
          syncChains[cacheKey] !== pending ||
          wiping.has(cacheKey) ||
          (options.manual &&
            (started !== editId(cacheKey) ||
              (!options.replacePending && !options.matchingCopy && !options.reconcileLocal && isStateDirty(email))))
        )
          return { success: false, error: 'The ledger changed during pull. Please try again.' };
        if (options.reviewedVersion !== undefined && options.reviewedVersion !== version)
          return { success: false, error: 'The cloud copy changed again. Review the latest copy first.' };
        if (options.reconcileLocal) {
          const base = confirmedLedger(cacheKey);
          if (
            !base ||
            !snapshot ||
            !isStateDirty(email) ||
            !getSupabaseConfig().autoSync ||
            !options.manual ||
            options.reviewedVersion !== version ||
            version === expectedVersion(cacheKey)
          )
            return { success: false, error: conflictMessage };
          const merged = mergeIndependent(base, options.reconcileLocal, result, cacheKey);
          if (!merged) return { success: false, error: conflictMessage };
          if (!canResumeFromCloud(merged, result, cacheKey)) {
            // Persist the combined copy before moving the revision forward. It
            // stays dirty until the ordinary guarded upload is acknowledged.
            saveStateToStorage(merged, cacheKey);
            if (localStorage.getItem('cashflow_manager_state_v1') !== JSON.stringify(merged))
              return { success: false, error: 'Free device storage and retry sync.' };
            beginEdit(cacheKey);
            rememberVersion(cacheKey, version, result);
            markEmailAsLoadedFromCloud(email);
            lastSyncedStatesCache[cacheKey] = JSON.stringify(result);
            return { success: true, state: merged };
          }
          matchingCopy = merged;
        }
        // A mobile browser can close after commit and before the response.
        // Keep pending profile edits on the normal upload path when the
        // version is still current. Resolve stale copies only after a full check.
        const alreadySaved =
          options.localAtLogin &&
          started === undefined &&
          editId(cacheKey) === undefined &&
          isStateDirty(email) &&
          (sameLedger(options.localAtLogin, snapshot, cacheKey) ||
            (!canAcceptPull(cacheKey, version) && canResumeFromCloud(options.localAtLogin, snapshot, cacheKey)));
        if (matchingCopy && !canResumeFromCloud(matchingCopy, snapshot, cacheKey))
          return { success: false, error: 'The copies differ. Refresh the comparison.' };
        if (!options.replacePending && !matchingCopy && !alreadySaved && !canAcceptPull(cacheKey, version))
          return { success: false, error: conflictMessage };
        if (options.replacePending || matchingCopy || alreadySaved) {
          clearStateDirty(email);
          clearTombstones(email);
        }
        rememberVersion(cacheKey, version, result);
        lastSyncedStatesCache[cacheKey] = JSON.stringify(result);
        markEmailAsLoadedFromCloud(email);
        return { success: true, state: result };
      };
      // One committed row keeps linked records, balances and repayments together.
      if (
        snapshot &&
        Array.isArray(snapshot.cards) &&
        Array.isArray(snapshot.transactions) &&
        Array.isArray(snapshot.cashAccounts) &&
        Array.isArray(snapshot.debts)
      ) {
        const complete = {
          ...DEFAULT_APP_STATE,
          ...snapshot,
          userProfile: { ...DEFAULT_APP_STATE.userProfile, ...snapshot.userProfile, email },
        };
        Reflect.deleteProperty(complete, 'syncRevision');
        Reflect.deleteProperty(complete, 'syncParent');
        for (const [field, value] of Object.entries(DEFAULT_APP_STATE)) {
          if (Array.isArray(value) && !Array.isArray(complete[field as keyof AppState]))
            throw new Error('Invalid collection in cloud ledger.');
        }
        return accept(complete);
      }
      // Legacy accounts with no full snapshot still use the relational reader.
      const fetchTable = async (tableName: string) => {
        const cols = getSchemaColumns(tableName);
        if (!cols || cols.length === 0) {
          logger.warn(`Table ${tableName} does not exist in the remote database yet, skipping query.`);
          return [];
        }
        // Only filter by the user column when the table actually has one (RLS scopes
        // by session user; a literal user_email fallback raised PGRST 42703 and
        // silently dropped installment payments on pull).
        const userCol = cols.find((c) => c.toLowerCase() === 'user_email' || c.toLowerCase() === 'useremail');
        const emailField = userCol || null;

        let query = client.from(tableName).select('*');
        if (emailField) query = query.eq(emailField, email);

        const { data, error } = await withTimeout(Promise.resolve(query), 5000, `fetchTable:${tableName}`);
        if (error) {
          if (
            error.code === '42P01' ||
            (error.message && (error.message.includes('does not exist') || error.message.includes('schema cache')))
          ) {
            logger.warn(`Table ${tableName} does not exist, skipped.`);
            return [];
          }
          throw error;
        }
        return data || [];
      };

      const [
        cards,
        cash,
        transactions,
        debts,
        incomes,
        expenses,
        notifications,
        envelopes,
        installments,
        instPayments,
      ] = await Promise.all([
        fetchTable('bank_cards'),
        fetchTable('cash_accounts'),
        fetchTable('transactions'),
        fetchTable('debts'),
        fetchTable('incomes'),
        fetchTable('expenses'),
        fetchTable('notifications'),
        fetchTable('spending_envelopes'),
        fetchTable('credit_card_installments'),
        fetchTable('credit_card_installment_payments'),
      ]);

      // 2. Parallel fetch for remaining tables (subscriptions, profile, ledger state, loans)
      let fetchedSubs: Record<string, unknown>[] = [];
      let profileName = 'User';
      let profileAvatarUrl = '';
      let fullJsonStateStr: Record<string, unknown> | null = null;
      let fetchedBudgets: Record<string, unknown>[] = [];
      let fetchedSavingsGoals: Record<string, unknown>[] = [];
      let fetchedLoansGiven: Record<string, unknown>[] = [];
      let fetchedAvatarUrl: string | undefined = undefined;
      let hasLedgerStateRecord = false;

      const fetchSubs = async () => {
        try {
          const subResult = await withTimeout(
            Promise.resolve(client.from('subscriptions').select('*').eq('user_email', email)),
            5000,
            'fetchSubscriptions',
          );
          if (!subResult.error && subResult.data) fetchedSubs = subResult.data;
        } catch (e) {
          logger.warn('Subscriptions fetch skipped:', e);
        }
      };

      const fetchProfile = async () => {
        try {
          const { data: authAcc } = await withTimeout(
            Promise.resolve(client.from('auth_accounts').select('*').eq('email', email).maybeSingle()),
            5000,
            'fetchProfile',
          );
          if (authAcc) {
            if (authAcc.name) profileName = authAcc.name;
            if (authAcc.avatar_url) profileAvatarUrl = authAcc.avatar_url;
          }
        } catch (e) {
          logger.warn('Profile fetch skipped:', e);
        }
      };

      if (snapshot) {
        hasLedgerStateRecord = true;
        fullJsonStateStr = snapshot;
        fetchedAvatarUrl = snapshot.userProfile?.avatarUrl;
        fetchedBudgets = (snapshot.budgets ?? []) as unknown as Record<string, unknown>[];
        fetchedSavingsGoals = (snapshot.savingsGoals ?? []) as unknown as Record<string, unknown>[];
        fetchedLoansGiven = (snapshot.loansGiven ?? []) as unknown as Record<string, unknown>[];
      }

      const fetchLoans = async () => {
        try {
          const loansResult = await withTimeout(
            Promise.resolve(client.from('loans_given').select('*').eq('user_email', email)),
            5000,
            'fetchLoansGiven',
          );
          if (!loansResult.error && loansResult.data && loansResult.data.length > 0) {
            fetchedLoansGiven = loansResult.data.map(mapDatabaseResultToState);
          }
        } catch (e) {
          logger.warn('Loans given fetch skipped:', e);
        }
      };

      await Promise.all([fetchSubs(), fetchProfile(), fetchLoans()]);

      const jsonState = fullJsonStateStr as Record<string, unknown> | null;

      // Determine if the user has a real database setup (to differentiate new users from loaded empty states)
      const hasUserDatabaseRecords =
        hasLedgerStateRecord || cards.length > 0 || cash.length > 0 || transactions.length > 0 || debts.length > 0;

      // Helper helper to map or fallback to ledger_states json
      const getListField = <T>(tableData: Record<string, unknown>[], jsonField: unknown): T[] => {
        if (tableData && tableData.length > 0) {
          return tableData.map(mapDatabaseResultToState) as T[];
        }
        if (jsonField && Array.isArray(jsonField) && jsonField.length > 0) {
          return jsonField as T[];
        }
        return [];
      };

      // Subscriptions can come from two sources: the relational `subscriptions`
      // table and the `ledger_states.state` JSON snapshot. Either one may be
      // blocked/empty (e.g. RLS blocks the relational read), so union both by id
      // to guarantee nothing is lost when reconstructing state from the database.
      const mergeSubscriptions = <T>(relational: Record<string, unknown>[], jsonField: unknown): T[] => {
        const relationalMapped = relational && relational.length > 0 ? relational.map(mapDatabaseResultToState) : [];
        const jsonArr = jsonField && Array.isArray(jsonField) ? jsonField : [];
        const byId = new Map<string, T>();
        for (const s of [...relationalMapped, ...jsonArr]) {
          if (s && s.id) {
            const existing = byId.get(s.id);
            if (!existing) byId.set(s.id, s);
            else if (relationalMapped.some((r) => r && r.id === s.id)) byId.set(s.id, s);
          }
        }
        return Array.from(byId.values());
      };

      const reconstructedState: AppState = {
        ...DEFAULT_APP_STATE,
        userProfile: {
          name: profileName,
          email: email,
          avatarUrl: profileAvatarUrl || fetchedAvatarUrl || undefined,
        },
        cards: getListField<AppState['cards'][number]>(cards, jsonState?.cards).map((card) => {
          // These settings are stored in the user snapshot, outside the bank_cards columns.
          const snapshot = Array.isArray(jsonState?.cards)
            ? jsonState.cards.find((row) => row?.id === card.id)
            : undefined;
          const fees = StatementFeesSchema.safeParse(snapshot?.statementFees);
          return {
            ...card,
            ...(fees.success ? { statementFees: fees.data } : {}),
            ...(typeof snapshot?.statementCloseDate === 'string'
              ? { statementCloseDate: snapshot.statementCloseDate }
              : {}),
          };
        }),
        cashAccounts: getListField(cash, jsonState?.cashAccounts),
        transactions: getListField(transactions, jsonState?.transactions),
        debts: getListField(debts, jsonState?.debts),
        incomes: getListField(incomes, jsonState?.incomes),
        expenses: getListField(expenses, jsonState?.expenses),
        notifications: getListField(notifications, jsonState?.notifications),
        subscriptions: mergeSubscriptions(fetchedSubs, jsonState?.subscriptions),
        loansGiven:
          fetchedLoansGiven && fetchedLoansGiven.length > 0
            ? (fetchedLoansGiven as unknown as LoanGiven[])
            : jsonState && Array.isArray(jsonState.loansGiven)
              ? jsonState.loansGiven
              : [],
        budgets:
          envelopes && envelopes.length > 0
            ? (envelopes.map(mapDatabaseResultToState) as unknown as Budget[])
            : fetchedBudgets && fetchedBudgets.length > 0
              ? (fetchedBudgets as unknown as Budget[])
              : jsonState && Array.isArray(jsonState.budgets) && jsonState.budgets.length > 0
                ? jsonState.budgets
                : hasUserDatabaseRecords
                  ? []
                  : DEFAULT_APP_STATE.budgets,
        savingsGoals:
          fetchedSavingsGoals && fetchedSavingsGoals.length > 0
            ? (fetchedSavingsGoals as unknown as SavingsGoal[])
            : jsonState && Array.isArray(jsonState.savingsGoals) && jsonState.savingsGoals.length > 0
              ? jsonState.savingsGoals
              : hasUserDatabaseRecords
                ? []
                : DEFAULT_APP_STATE.savingsGoals,
        creditCardInstallments: getListField(installments, jsonState?.creditCardInstallments),
        creditCardInstallmentPayments: getListField(instPayments, jsonState?.creditCardInstallmentPayments),
        pinCode: jsonState && typeof jsonState.pinCode === 'string' ? jsonState.pinCode : DEFAULT_APP_STATE.pinCode,
        pinEnabled:
          jsonState && typeof jsonState.pinEnabled === 'boolean' ? jsonState.pinEnabled : DEFAULT_APP_STATE.pinEnabled,
        currency: jsonState && typeof jsonState.currency === 'string' ? jsonState.currency : DEFAULT_APP_STATE.currency,
      };

      if ((await readSnapshot(client, email)).version !== version)
        return { success: false, error: 'Cloud changed during pull. Please try again.' };
      return accept(reconstructedState);
    } catch (err) {
      logger.error('Supabase State Pull Error:', err);
      return { success: false, error: err instanceof Error ? err.message : 'Database transaction error.' };
    }
  };

  return withTimeout(
    retryWithBackoff(doSync, { maxRetries: 2, baseDelayMs: 2000, maxDelayMs: 5000 }),
    SYNC_TIMEOUT,
    'syncStateFromSupabase',
  )
    .catch((err: Error) => ({ success: false, error: err.message }))
    .finally(() => {
      if (pulls.get(cacheKey) === ticket) pulls.delete(cacheKey);
    });
}
