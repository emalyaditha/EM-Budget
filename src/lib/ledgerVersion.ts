import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppState } from '../types';
import { generateUniqueId, isStateDirty, markStateDirty } from '../utils';
import { withTimeout } from './api';

export const conflictMessage =
  'The cloud ledger changed. This device has pending edits. Review both copies before choosing which to use.';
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
export function rememberVersion(key: string, version: string) {
  bases.set(key, version);
  try {
    localStorage.setItem(storageKey(key), version);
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
  function content(ledger: Partial<AppState>) {
    const copy = { ...ledger, pinCode: '' };
    Reflect.deleteProperty(copy, 'syncRevision');
    Reflect.deleteProperty(copy, 'syncParent');
    return comparable(copy);
  }
  return content(local) === content(remote);
}
