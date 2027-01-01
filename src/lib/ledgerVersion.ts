import { DEFAULT_APP_STATE } from '../initialData';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppState } from '../types';
import { SYNC_BASE, generateUniqueId, isStateDirty, markStateDirty } from '../utils';
import { withTimeout } from './api';

export const conflictMessage = 'The cloud ledger changed. Your local edits are saved on this device.';
const bases = new Map<string, string>();
const edits = new Map<string, string>();
const storageKey = (key: string) => 'cashflow_base_v1:' + key;
export function resetVersions() {
  bases.clear();
  edits.clear();
}
export function editId(key: string) {
  return edits.get(key);
}
export function beginEdit(email: string) {
  const key = email.trim().toLowerCase();
  edits.set(key, generateUniqueId());
  markStateDirty(key);
}
export function confirmedLedger(key: string) {
  try {
    const data = JSON.parse(localStorage.getItem(SYNC_BASE) || 'null');
    if (data?.email === key && data.version === expectedVersion(key) && data.version !== 'empty')
      return data.state as AppState;
  } catch {
    /* Missing history requires manual review. */
  }
}
export function rememberVersion(key: string, version: string, state: AppState) {
  bases.set(key, version);
  try {
    localStorage.setItem(storageKey(key), version);
    localStorage.setItem('em_checked:' + key, JSON.stringify(new Date().toISOString()));
    localStorage.setItem(
      SYNC_BASE,
      JSON.stringify({
        email: key,
        version,
        state: { ...state, pinCode: '', userProfile: { email: key, name: '' } },
      }),
    );
  } catch {
    /* session still protected */
  }
}
export function expectedVersion(key: string) {
  if (bases.has(key)) return bases.get(key);
  try {
    return localStorage.getItem(storageKey(key)) ?? undefined;
  } catch {
    return undefined;
  }
}
export function canAcceptPull(key: string, version: string) {
  // Never rebase a pending full-ledger write onto a newer version implicitly.
  if (!isStateDirty(key)) return true;
  return (expectedVersion(key) ?? 'empty') === version;
}
export async function readSnapshot(client: SupabaseClient, email: string) {
  const { data, error } = await withTimeout(
    Promise.resolve(
      client
        .from('ledger_states')
        .select('state,updated_at')
        .eq('user_email', email)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ),
    8000,
    'Read cloud ledger',
  );
  if (error) throw new Error(error.message);
  if (!data) return { version: 'empty', state: null };
  const state = typeof data.state === 'string' ? JSON.parse(data.state) : data.state;
  if (!state || typeof state !== 'object' || Array.isArray(state))
    throw new Error('Invalid cloud ledger. Local data retained.');
  const version = typeof state.syncRevision === 'string' ? state.syncRevision : 'legacy:' + data.updated_at;
  return { version, state: state as Partial<AppState> };
}

// PostgreSQL JSONB can reorder object keys. Keep array order and all ledger
// fields significant, including balances, payment links and deletion history.
export function comparable(value: unknown): string {
  return JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    );
  });
}

export function sameLedger(local: AppState, remote: Partial<AppState> | null, email: string) {
  if (
    !remote ||
    local.userProfile?.email?.trim().toLowerCase() !== email ||
    remote.userProfile?.email?.trim().toLowerCase() !== email
  )
    return false;
  return comparable(ledgerContent(local)) === comparable(ledgerContent(remote));
}

// Only a pull may adopt the server's presentation data. Pushes still compare
// every field so they cannot overwrite a newer remote profile or notification.
export function canResumeFromCloud(local: AppState, remote: Partial<AppState> | null, email: string) {
  if (
    !remote ||
    local.userProfile?.email?.trim().toLowerCase() !== email ||
    remote.userProfile?.email?.trim().toLowerCase() !== email ||
    !Array.isArray(remote.cards) ||
    !Array.isArray(remote.transactions) ||
    !Array.isArray(remote.cashAccounts) ||
    !Array.isArray(remote.debts) ||
    !Array.isArray(remote.notifications)
  )
    return false;
  function financialContent(state: Partial<AppState>) {
    const content = ledgerContent(state);
    delete content.notifications;
    delete content.userProfile;
    // Top-level collections are keyed by id. Keep payment and settlement history ordered.
    for (const rows of Object.values(content)) {
      if (
        Array.isArray(rows) &&
        rows.every((row) => typeof row?.id === 'string') &&
        new Set(rows.map((row) => row.id)).size === rows.length
      )
        rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    return comparable(content);
  }
  return financialContent(local) === financialContent(remote);
}

// Normalize the same defaults applied on load. Timestamp-only writes carry
// no ledger changes. Transaction dates, amounts and array order still matter.
export function ledgerContent(ledger: Partial<AppState>): Record<string, unknown> {
  const copy = { ...DEFAULT_APP_STATE, ...ledger, pinCode: '' };
  Reflect.deleteProperty(copy, 'syncRevision');
  Reflect.deleteProperty(copy, 'syncParent');
  return JSON.parse(
    JSON.stringify(copy, (field, value) => (field === 'updatedAt' || field === 'updated_at' ? undefined : value)),
  );
}

const labels: Record<string, string> = {
  userProfile: 'Profile',
  loansGiven: 'Loans given',
  cashAccounts: 'Cash wallets',
  cards: 'Cards',
  remainingAmount: 'Remaining balance',
  notifications: 'Notifications',
  avatarUrl: 'Profile photo',
  debts: 'Debts',
  pinEnabled: 'App lock',
  creditCardInstallmentPayments: 'Installment payments',
};
function label(field: string) {
  const words = field.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
  return labels[field] ?? words.charAt(0).toUpperCase() + words.slice(1);
}
function describe(field: string, value: unknown) {
  if (value === undefined) return 'Missing';
  if (value === null) return 'Empty';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return value.toLocaleString('en-US', { maximumFractionDigits: 10 });
  if (
    typeof value === 'string' &&
    /^(name|title|debtSource|borrowerName|status|category|currency|date|dueDate|cardName|bankName|lastPaidDate)$/.test(
      field,
    )
  )
    return value || 'Empty';
  if (Array.isArray(value)) return value.length + ' records';
  return 'Different';
}

export function ledgerDifferences(local: AppState, cloud: Partial<AppState>) {
  const rows: { section: string; path: string; device: string; cloud: string }[] = [];
  function visit(a: unknown, b: unknown, keys: string[]) {
    if (comparable(a) === comparable(b)) return;
    if (Array.isArray(a) && Array.isArray(b) && [...a, ...b].every((row) => typeof row?.id === 'string')) {
      const left = new Map(a.map((row) => [row.id, row]));
      const right = new Map(b.map((row) => [row.id, row]));
      const start = rows.length;
      for (const id of new Set([...left.keys(), ...right.keys()])) {
        const row = left.get(id) ?? right.get(id);
        const name =
          row.cardName || row.debtSource || row.borrowerName || row.name || row.title || 'Record ' + (rows.length + 1);
        visit(left.get(id), right.get(id), [...keys, String(name)]);
      }
      if (rows.length > start) return;
      rows.push({
        section: keys[0],
        path: keys.map(label).join(' › ') + ' › Record order',
        device: 'Device order',
        cloud: 'Cloud order',
      });
      return;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      const left = a as Record<string, unknown>,
        right = b as Record<string, unknown>;
      for (const field of new Set([...Object.keys(left), ...Object.keys(right)]))
        visit(left[field], right[field], [...keys, field]);
      return;
    }
    const field = keys[keys.length - 1];
    rows.push({
      section: keys[0],
      path: keys.map(label).join(' › '),
      device: describe(field, a),
      cloud: describe(field, b),
    });
  }
  visit(ledgerContent(local), ledgerContent(cloud), []);
  return rows;
}
