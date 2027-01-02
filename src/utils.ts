import { archive, historyKey, localKey } from './lib/financialPlan';
import type {
  AppState,
  Transaction,
  CashAccount,
  BankCard,
  Debt,
  LoanGiven,
  Subscription,
  Budget,
  SavingsGoal,
  Income,
  Expense,
} from './types';
import { downloadBlob, escapeCsvRow } from './lib/download';
import { logger } from './lib/logger';

// Local-timezone "YYYY-MM-DD" date for today. Replaces the widespread
// `new Date().toISOString().split('T')[0]` pattern, which returns the UTC date
// and can be YESTERDAY for UTC+5:30 users in the morning — misdating entries.
export function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const SYNC_BASE = 'em_budget_confirmed_v1';
const STORAGE_KEY = 'cashflow_manager_state_v1';
const STORAGE_OWNER_KEY = 'cashflow_manager_state_owner_v1';
const STORAGE_DIRTY_OWNER_KEY = 'cashflow_manager_state_dirty_owner_v1';

// Durable "local is ahead of cloud" marker.
//
// Mobile browsers do not reliably fire beforeunload (a swiped-away tab on iOS /
// Android Chrome is simply killed), so an in-flight or debounced push can be lost
// with no hook left to retry it. On the next boot the app cannot tell whether the
// local mirror is merely stale or holds edits the cloud has never seen — and the
// hydration path replaces local with cloud unless it knows the difference. This
// flag closes that gap: it is set the instant state changes and cleared only when
// the server confirms the push, so an interrupted sync survives the reload.
export function markStateDirty(ownerEmail?: string) {
  if (!ownerEmail) return;
  try {
    localStorage.setItem(STORAGE_DIRTY_OWNER_KEY, ownerEmail.trim().toLowerCase());
  } catch (error) {
    logger.error('Failed to record unsynced state marker:', error);
  }
}

export function clearStateDirty(ownerEmail?: string) {
  if (!ownerEmail) return;
  try {
    if (isStateDirty(ownerEmail)) localStorage.removeItem(STORAGE_DIRTY_OWNER_KEY);
  } catch (error) {
    logger.error('Failed to clear unsynced state marker:', error);
  }
}

export function isStateDirty(ownerEmail?: string): boolean {
  if (!ownerEmail) return false;
  try {
    const dirtyOwner = (localStorage.getItem(STORAGE_DIRTY_OWNER_KEY) || '').trim().toLowerCase();
    return dirtyOwner !== '' && dirtyOwner === ownerEmail.trim().toLowerCase();
  } catch {
    return false;
  }
}

const DELETED_IDS_KEY = 'cashflow_manager_deleted_ids_v1';

// Deletion tombstones. A merge that unions local and cloud by id has no way to
// distinguish "this record was deleted locally" from "this record was never seen
// locally", so any cloud copy of a deleted row is resurrected on the next sync.
// Deletions therefore need their own durable record, kept until a push confirms
// the removal reached the server.
function readTombstones(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(DELETED_IDS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [email, ids] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(ids)) out[email.trim().toLowerCase()] = ids.filter((x): x is string => typeof x === 'string');
    }
    return out;
  } catch {
    return {};
  }
}

export function recordDeletions(ownerEmail: string | undefined, ids: Iterable<string>) {
  if (!ownerEmail) return;
  const newIds = [...ids];
  if (newIds.length === 0) return;
  try {
    const key = ownerEmail.trim().toLowerCase();
    const all = readTombstones();
    const existing = new Set(all[key] || []);
    for (const id of newIds) existing.add(id);
    all[key] = [...existing];
    localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(all));
  } catch (error) {
    logger.error('Failed to record deletion tombstones:', error);
  }
}

export function getTombstonedIds(ownerEmail?: string): Set<string> {
  if (!ownerEmail) return new Set();
  return new Set(readTombstones()[ownerEmail.trim().toLowerCase()] || []);
}

export function clearTombstones(ownerEmail?: string) {
  if (!ownerEmail) return;
  try {
    const key = ownerEmail.trim().toLowerCase();
    const all = readTombstones();
    if (!(key in all)) return;
    delete all[key];
    localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(all));
  } catch (error) {
    logger.error('Failed to clear deletion tombstones:', error);
  }
}

// Synchronize state with offline-first client-side storage. The mirror is
// tagged with the owning account so a shared device never paints one user's
// ledger for another (the boot fast-path reads this mirror before the cloud
// sync completes, so the owner check must be enforced here).
export function saveStateToStorage(state: AppState, ownerEmail?: string) {
  try {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (ownerEmail) archive(previous, state, ownerEmail);
    if (ownerEmail) localStorage.setItem(STORAGE_OWNER_KEY, ownerEmail.trim().toLowerCase());
  } catch (error) {
    // A recoverable comparison cache must never crowd out pending edits.
    try {
      if (ownerEmail) localStorage.removeItem(historyKey(ownerEmail));
      localStorage.removeItem(SYNC_BASE);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      if (ownerEmail) localStorage.setItem(STORAGE_OWNER_KEY, ownerEmail.trim().toLowerCase());
      return;
    } catch {
      logger.error('Failed to preserve financial state offline:', error);
    }
  }
}

export function loadStateFromStorage(defaultState: AppState, ownerEmail?: string): AppState {
  try {
    const serialized = localStorage.getItem(STORAGE_KEY);
    if (!serialized) return defaultState;
    // Owner guard: a mirror written by a different account must not be shown
    // for this user. Drop it instead of revealing another user's data.
    const owner = (localStorage.getItem(STORAGE_OWNER_KEY) || '').trim().toLowerCase();
    if (ownerEmail && owner && owner !== ownerEmail.trim().toLowerCase()) {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(STORAGE_OWNER_KEY);
      localStorage.removeItem(SYNC_BASE);
      return defaultState;
    }
    const parsed = JSON.parse(serialized);

    // Check if the persisted data is the old default seed test data (containing specific seed IDs)
    const containsOldSeedData =
      (parsed.cashAccounts && parsed.cashAccounts.some((a: { id?: string }) => a.id === 'cash-wallet')) ||
      (parsed.cards && parsed.cards.some((c: { id?: string }) => c.id === 'card-hnb'));

    if (containsOldSeedData) {
      localStorage.removeItem(STORAGE_KEY);
      return defaultState;
    }

    // Ensure vital nodes exist
    return {
      ...defaultState,
      ...parsed,
      cashAccounts: parsed.cashAccounts || defaultState.cashAccounts,
      cards: parsed.cards || defaultState.cards,
      creditCards: parsed.creditCards || defaultState.creditCards || [],
      creditCardPurchases: parsed.creditCardPurchases || defaultState.creditCardPurchases || [],
      incomes: parsed.incomes || defaultState.incomes,
      expenses: parsed.expenses || defaultState.expenses,
      debts: parsed.debts || defaultState.debts,
      transactions: parsed.transactions || defaultState.transactions,
      notifications: parsed.notifications || defaultState.notifications,
      subscriptions: parsed.subscriptions || defaultState.subscriptions || [],
      loansGiven: parsed.loansGiven || defaultState.loansGiven || [],
      budgets: parsed.budgets || defaultState.budgets || [],
      savingsGoals: parsed.savingsGoals || defaultState.savingsGoals || [],
    };
  } catch (error) {
    logger.error('Failed to retrieve financial state, reverting to genesis defaults:', error);
    return defaultState;
  }
}

const RESTORE_BACKUP_KEY = 'em_budget_restore_backup_v1';

export function clearLocalLedger(email: string) {
  const key = email.trim().toLowerCase();
  const owner = localStorage.getItem(STORAGE_OWNER_KEY)?.trim().toLowerCase();
  if (!owner || owner === key) localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(SYNC_BASE);
  localStorage.removeItem(historyKey(key));
  localStorage.removeItem(localKey(key));
  localStorage.removeItem('em_checked:' + key);
  const backup = localStorage.getItem(RESTORE_BACKUP_KEY);
  if (backup && JSON.parse(backup)?.userProfile?.email?.trim().toLowerCase() === key)
    localStorage.removeItem(RESTORE_BACKUP_KEY);
}

export function savePreRestoreBackup(state: AppState) {
  try {
    localStorage.setItem(RESTORE_BACKUP_KEY, JSON.stringify(state));
  } catch (error) {
    logger.error('Failed to preserve pre-restore backup:', error);
  }
}

export function generateUniqueId(prefix = ''): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    const uuid = crypto.randomUUID();
    return prefix ? `${prefix}-${uuid}` : uuid;
  }
  const rand = Math.random().toString(36).substring(2, 9);
  return prefix ? `${prefix}-${Date.now()}-${rand}` : `${Date.now()}-${rand}`;
}

// Download state as backup JSON file
export function exportStateAsJSON(state: AppState, userEmail?: string) {
  // Strip sensitive security PIN from exports
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured solely to omit it from sanitizedState
  const { pinCode, ...sanitizedState } = state;
  const payload = {
    version: 'EM_BUDGET_SECURE_EX_V1',
    exportedBy: userEmail || 'Anonymous',
    exportedAt: new Date().toISOString(),
    data: sanitizedState,
  };
  const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(payload, null, 2));
  const downloadAnchor = document.createElement('a');
  downloadAnchor.setAttribute('href', dataStr);
  const stamp = new Date().toISOString().split('T')[0];
  const emailPrefix = userEmail ? `${userEmail.split('@')[0]}_` : '';
  downloadBlob(
    JSON.stringify(payload, null, 2),
    `em_budget_${emailPrefix}backup_${stamp}.json`,
    'application/json;charset=utf-8',
  );
}

// Export Transactions to CSV / Excel spreadsheet
export function exportTransactionsToCSV(transactions: Transaction[], currency: string = 'Rs.') {
  const headers = ['Transaction ID', 'Type', 'Title', 'Amount', 'Date', 'Category', 'Paid From'];
  const rows = transactions.map((t) => [
    t.id,
    t.type.toUpperCase(),
    t.title,
    `${currency} ${t.amount}`,
    t.date,
    t.category,
    t.accountId ? `${t.accountType === 'card' ? 'Card' : 'Cash Account'}: ${t.accountId}` : 'N/A',
  ]);

  const csvContent = [escapeCsvRow(headers), ...rows.map(escapeCsvRow)].join('\n');
  const stamp = todayLocal();
  downloadBlob(csvContent, `finance_statement_${stamp}.csv`, 'text/csv;charset=utf-8;');
}

// ---- Collection CSV export helpers (formula-injection sanitized) ----

function exportCollectionAsCSV(filename: string, headers: string[], rows: (string | number)[][]) {
  const csvContent = [escapeCsvRow(headers), ...rows.map(escapeCsvRow)].join('\n');
  const stamp = todayLocal();
  downloadBlob(csvContent, `${filename}_${stamp}.csv`, 'text/csv;charset=utf-8;');
}

export function exportCashAccountsCSV(accounts: CashAccount[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'cash_accounts',
    ['Account ID', 'Name', 'Balance'],
    accounts.map((a) => [a.id, a.name, `${currency} ${a.balance}`]),
  );
}

export function exportCardsCSV(cards: BankCard[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'cards',
    ['Card ID', 'Card Name', 'Bank', 'Type', 'Current Balance', 'Limit', 'Status'],
    cards.map((c) => [
      c.id,
      c.cardName,
      c.bankName,
      c.cardType,
      `${currency} ${c.currentBalance}`,
      c.limit != null ? `${currency} ${c.limit}` : '',
      c.isCanceled ? 'Cancelled' : c.isFrozen ? 'Frozen' : 'Active',
    ]),
  );
}

export function exportDebtsCSV(debts: Debt[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'debts',
    ['Debt ID', 'Source', 'Total', 'Remaining', 'Due Date', 'Status'],
    debts.map((d) => [
      d.id,
      d.debtSource,
      `${currency} ${d.totalAmount}`,
      `${currency} ${d.remainingAmount}`,
      d.dueDate,
      d.status || 'Active',
    ]),
  );
}

export function exportLoansCSV(loans: LoanGiven[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'loans_given',
    ['Loan ID', 'Borrower', 'Total', 'Remaining', 'Date Given', 'Status'],
    loans.map((l) => [
      l.id,
      l.borrowerName,
      `${currency} ${l.totalAmount}`,
      `${currency} ${l.remainingAmount}`,
      l.dateGiven,
      l.status,
    ]),
  );
}

export function exportSubscriptionsCSV(subs: Subscription[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'subscriptions',
    ['Plan ID', 'Name', 'Amount', 'Billing Cycle', 'Due Date', 'Status'],
    subs.map((s) => [s.id, s.name, `${currency} ${s.amount}`, s.billingCycle, s.dueDate, s.status]),
  );
}

export function exportBudgetsCSV(budgets: Budget[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'budgets',
    ['Budget ID', 'Category', 'Limit', 'Spent', 'Remaining'],
    budgets.map((b) => [
      b.id,
      b.category,
      `${currency} ${b.limit}`,
      `${currency} ${b.spent}`,
      `${currency} ${Math.max(0, b.limit - b.spent)}`,
    ]),
  );
}

export function exportGoalsCSV(goals: SavingsGoal[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'goals',
    ['Goal ID', 'Name', 'Target', 'Current', 'Target Date', 'Progress %'],
    goals.map((g) => [
      g.id,
      g.name,
      `${currency} ${g.target}`,
      `${currency} ${g.current}`,
      g.targetDate,
      g.target > 0 ? `${Math.round((g.current / g.target) * 100)}%` : '',
    ]),
  );
}

export function exportIncomesCSV(incomes: Income[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'incomes',
    ['Income ID', 'Source', 'Category', 'Amount', 'Date'],
    incomes.map((i) => [i.id, i.source, i.category, `${currency} ${i.amount}`, i.date]),
  );
}

export function exportExpensesCSV(expenses: Expense[], currency: string = 'Rs.') {
  exportCollectionAsCSV(
    'expenses',
    ['Expense ID', 'Title', 'Category', 'Amount', 'Date'],
    expenses.map((e) => [e.id, e.title, e.category, `${currency} ${e.amount}`, e.date]),
  );
}

// Standard category colors configuration
export const EXPENSE_COLORS: Record<string, string> = {
  Food: '#F59E0B', // Amber
  Transport: '#3B82F6', // Blue
  Shopping: '#EC4899', // Pink
  Utilities: '#A855F7', // Purple
  Rent: '#EF4444', // Red
  Entertainment: '#14B8A6', // Teal
  Medical: '#10B981', // Green
  Education: '#6366F1', // Indigo
  'Bank Charges & Interest': '#E11D48', // Crimson/Rose
  Other: '#6B7280', // Gray
};

// Canonical category lists. These are the single source of truth for category
// <select>s across the app. They must match the zod enums in
// src/validators/index.ts so that exact-string budget/audit matching works.
export const EXPENSE_CATEGORIES = [
  'Food',
  'Transport',
  'Shopping',
  'Utilities',
  'Rent',
  'Entertainment',
  'Medical',
  'Education',
  'Insurance',
  'Loan',
  'Bank Charges & Interest',
  'Other',
] as const;

export const INCOME_CATEGORIES = [
  'Salary',
  'Freelance',
  'Business',
  'Bonus',
  'Commission',
  'Loan Settle',
  'Other',
] as const;

export interface NetWorthBreakdown {
  cash: number;
  debitCards: number;
  creditCardAssets: number;
  creditCardLiabilities: number;
  debts: number;
  loansGiven: number;
  netWorth: number;
}

export function calculateNetWorth(state: Partial<AppState>): NetWorthBreakdown {
  const cashAccounts = state.cashAccounts || [];
  const cards = state.cards || [];
  const debts = state.debts || [];
  const loansGiven = state.loansGiven || [];

  const cash = cashAccounts.reduce((sum, c) => sum + c.balance, 0);

  const debitCards = cards
    .filter((c) => !c.isCanceled && c.cardType === 'Debit')
    .reduce((sum, c) => sum + (c.currentBalance - (Number(c.lockedAmount) || 0)), 0);

  const creditCardLiabilities = cards
    .filter((c) => !c.isCanceled && c.cardType === 'Credit')
    .reduce((sum, c) => sum + (c.currentBalance < 0 ? Math.abs(c.currentBalance) : 0), 0);

  const creditCardAssets = cards
    .filter((c) => !c.isCanceled && c.cardType === 'Credit')
    .reduce((sum, c) => sum + (c.currentBalance > 0 ? c.currentBalance : 0), 0);

  const debtsAmount = debts.reduce((sum, d) => sum + d.remainingAmount, 0);
  const loansGivenAmount = loansGiven.reduce(
    (sum, l) => sum + (l.remainingAmount !== undefined ? l.remainingAmount : l.totalAmount),
    0,
  );

  const netWorth = cash + debitCards + creditCardAssets - creditCardLiabilities - debtsAmount + loansGivenAmount;

  return {
    cash,
    debitCards,
    creditCardAssets,
    creditCardLiabilities,
    debts: debtsAmount,
    loansGiven: loansGivenAmount,
    netWorth,
  };
}
