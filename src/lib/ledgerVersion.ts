import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppState } from '../types';
import { generateUniqueId, isStateDirty, markStateDirty } from '../utils';
import { withTimeout } from './api';

export const conflictMessage =
  'The cloud ledger changed on another device. Your changes are still local. Export a JSON backup in Settings before loading the cloud copy.';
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
