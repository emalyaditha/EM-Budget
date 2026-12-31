import { useEffect, useRef, useState } from 'react';
import type { AppState } from '../types';
import { getSupabaseClient, syncStateFromSupabase } from '../supabase';
import { readSnapshot, comparable } from '../lib/ledgerVersion';
import { exportStateAsJSON, savePreRestoreBackup } from '../utils';
import { formatMoney } from '../lib/money';

interface Review {
  local: AppState;
  cloud: Partial<AppState>;
  version: string;
}

function differences(source: Partial<AppState>, other: Partial<AppState>) {
  const rows = new Map(other.transactions?.map((t) => [t.id, t]));
  return source.transactions?.filter((t) => comparable(t) !== comparable(rows.get(t.id))) ?? [];
}

export default function SyncReview({
  local,
  email,
  onLoad,
}: {
  local: AppState;
  email: string;
  onLoad: (state: AppState) => void;
}) {
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = useRef<AppState | null>(local);
  useEffect(() => {
    current.current = local;
    return () => {
      current.current = null;
    };
  }, [local]);
  const active = review?.local === local ? review : undefined;
  async function compare() {
    setBusy(true);
    setError('');
    try {
      const client = getSupabaseClient();
      if (!client) throw Error('Check your connection and try again.');
      const { state, version } = await readSnapshot(client, email);
      if (
        !state ||
        !Array.isArray(state.transactions) ||
        !Array.isArray(state.cards) ||
        !Array.isArray(state.cashAccounts) ||
        !Array.isArray(state.debts)
      )
        throw Error('A complete cloud copy is unavailable.');
      setReview({ local, cloud: state, version });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read cloud copy.');
    } finally {
      setBusy(false);
    }
  }
  async function useCloud() {
    if (
      !active ||
      !window.confirm(
        'Replace this device’s ledger with the reviewed cloud copy? Any edits unique to this device will be in the backup only.',
      )
    )
      return;
    setBusy(true);
    try {
      exportStateAsJSON(local, email);
      savePreRestoreBackup(local);
      const result = await syncStateFromSupabase(email, {
        manual: true,
        replacePending: true,
        reviewedVersion: active.version,
        isCurrent: () => current.current === local,
      });
      if (result.success && result.state) {
        onLoad(result.state);
        return;
      }
      setError(result.error || 'Review both copies again.');
      setReview(undefined);
    } catch {
      setError('Could not load the cloud ledger. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3 text-sm">
      <button className="btn-ghost" disabled={busy} onClick={compare}>
        {busy ? 'Checking…' : active ? 'Refresh comparison' : 'Review differences'}
      </button>
      {error && <p role="alert">{error}</p>}
      {active && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {[local, active.cloud].map((side, i) => {
              const changes = differences(side, i === 0 ? active.cloud : local);
              return (
                <section key={i} className="min-w-0 break-words rounded-xl bg-[var(--surface)] p-3 space-y-2">
                  <strong>{i === 0 ? 'This device' : 'Cloud'}</strong>
                  <p>
                    {side.transactions?.length} {side.transactions?.length === 1 ? 'transaction' : 'transactions'} ·{' '}
                    {changes.length} new or changed
                  </p>
                  {side.cards?.map((c) => (
                    <p key={c.id}>
                      {c.cardName} · {formatMoney(side.currency || local.currency, c.currentBalance, { signed: true })}
                    </p>
                  ))}
                  {side.cashAccounts?.map((c) => (
                    <p key={c.id}>
                      {c.name} · {formatMoney(side.currency || local.currency, c.balance, { signed: true })}
                    </p>
                  ))}
                  {changes.length > 0 && (
                    <ul className="max-h-48 overflow-auto">
                      {changes.map((t) => (
                        <li key={t.id} className="py-1">
                          {t.date} · {t.title} ·{' '}
                          {formatMoney(side.currency || local.currency, t.amount, { signed: true })}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
          <p>
            Compare wallet balances and transactions above. Loading the cloud copy replaces all local records, including
            loans and settings.
          </p>
          <button disabled={busy} className="btn-ghost" onClick={useCloud}>
            Back up this device and load cloud
          </button>
        </>
      )}
    </div>
  );
}
