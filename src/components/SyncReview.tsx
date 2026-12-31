import { useEffect, useRef, useState } from 'react';
import { mergeIndependent } from '../lib/mergeIndependent';
import type { AppState, LoanGiven } from '../types';
import { getSupabaseConfig, getSupabaseClient, syncStateFromSupabase } from '../supabase';
import {
  confirmedLedger,
  conflictMessage,
  ledgerContent,
  readSnapshot,
  comparable,
  ledgerDifferences,
  canResumeFromCloud,
} from '../lib/ledgerVersion';
import { getTombstonedIds, exportStateAsJSON, savePreRestoreBackup } from '../utils';
import { formatMoney } from '../lib/money';

interface Review {
  local: AppState;
  cloud: Partial<AppState>;
  version: string;
  changes: ReturnType<typeof ledgerDifferences>;
}

function differences(source: Partial<AppState>, other: Partial<AppState>) {
  const rows = new Map(other.transactions?.map((t) => [t.id, t]));
  return source.transactions?.filter((t) => comparable(t) !== comparable(rows.get(t.id))) ?? [];
}

// Opening entries have no funding transaction. Only adopt a cloud superset
// when each local entry survives and every new ID is unambiguous.
export function reconcileOpeningLoans(local: AppState, cloud: Partial<AppState>, email: string) {
  const remote = cloud.loansGiven;
  if (
    !Array.isArray(remote) ||
    !local.loansGiven.length ||
    remote.length < local.loansGiven.length ||
    getTombstonedIds(email).size
  )
    return;
  const candidate = { ...local, loansGiven: remote };
  if (!canResumeFromCloud(candidate, cloud, email)) return;
  const left = ledgerContent(local).loansGiven as LoanGiven[];
  const right = ledgerContent(cloud).loansGiven as LoanGiven[];
  for (const rows of [left, right]) {
    if (
      rows.some((row) => !row?.id || typeof row.id !== 'string') ||
      new Set(rows.map((row) => row.id)).size !== rows.length
    )
      return;
  }
  const opening = (row: LoanGiven) =>
    row.sourceAccountType === 'opening' &&
    row.status === 'Active' &&
    typeof row.borrowerName === 'string' &&
    row.borrowerName.trim() &&
    row.dateGiven &&
    Number.isFinite(row.totalAmount) &&
    row.totalAmount > 0 &&
    row.remainingAmount === row.totalAmount &&
    Array.isArray(row.settlements) &&
    row.settlements.length === 0 &&
    !local.transactions.some((tx) => tx.referenceId === row.id);
  const signature = (row: LoanGiven) =>
    comparable({ ...row, id: undefined, createdAt: undefined, created_at: undefined });
  const used = new Set<string>();
  for (const row of left) {
    const same = right.find((other) => other.id === row.id);
    if (same) {
      if (comparable(row) !== comparable(same)) return;
      used.add(row.id);
      continue;
    }
    if (!opening(row)) return;
    const matches = right.filter((other) => signature(other) === signature(row));
    if (
      matches.length !== 1 ||
      !opening(matches[0]) ||
      used.has(matches[0].id) ||
      left.some((other) => other.id === matches[0].id)
    )
      return;
    used.add(matches[0].id);
  }
  for (const extra of right.filter((row) => !used.has(row.id))) {
    if (
      !opening(extra) ||
      right.some(
        (other) =>
          other.id !== extra.id && other.borrowerName?.trim().toLowerCase() === extra.borrowerName.trim().toLowerCase(),
      )
    )
      return;
  }
  return candidate;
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
  const request = useRef(0);
  useEffect(() => {
    current.current = local;
    void compare();
    return () => {
      current.current = null;
    };
    // The callback changes with parent renders. Recheck only on a new ledger or owner.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [local, email]);
  const active = review?.local === local ? review : undefined;
  const loanConflict = active?.changes.some((change) => change.section === 'loansGiven');
  const loansOnly =
    loanConflict &&
    active &&
    Array.isArray(active.cloud.loansGiven) &&
    canResumeFromCloud({ ...local, loansGiven: active.cloud.loansGiven }, active.cloud, email.trim().toLowerCase());
  async function compare() {
    const ticket = ++request.current;
    setBusy(true);
    setError('');
    try {
      const client = getSupabaseClient();
      if (!client) throw Error('Check your connection and try again.');
      const { state, version } = await readSnapshot(client, email);
      if (request.current !== ticket || current.current !== local) return;
      if (
        !state ||
        !Array.isArray(state.transactions) ||
        !Array.isArray(state.cards) ||
        !Array.isArray(state.cashAccounts) ||
        !Array.isArray(state.debts)
      )
        throw Error('A complete cloud copy is unavailable.');
      if (
        state.userProfile?.email?.trim().toLowerCase() !== email.trim().toLowerCase() ||
        local.userProfile?.email?.trim().toLowerCase() !== email.trim().toLowerCase()
      ) {
        throw Error('Check the account email on both devices before continuing.');
      }
      const owner = email.trim().toLowerCase();
      const matchingCopy = canResumeFromCloud(local, state, owner) ? local : reconcileOpeningLoans(local, state, owner);
      if (matchingCopy) {
        if (matchingCopy !== local) savePreRestoreBackup(local);
        const result = await syncStateFromSupabase(email, {
          manual: true,
          matchingCopy,
          reviewedVersion: version,
          isCurrent: () => current.current === local && request.current === ticket,
        });
        if (result.success && result.state) {
          onLoad(result.state);
          return;
        }
        throw Error(result.error || 'Refresh the comparison.');
      }
      const base = confirmedLedger(owner);
      if (
        base &&
        getSupabaseConfig().autoSync &&
        Array.isArray(state.loansGiven) &&
        Array.isArray(state.notifications) &&
        mergeIndependent(base, local, state as AppState, owner)
      ) {
        const result = await syncStateFromSupabase(email, {
          manual: true,
          reconcileLocal: local,
          reviewedVersion: version,
          isCurrent: () => current.current === local && request.current === ticket,
        });
        if (result.success && result.state) {
          onLoad(result.state);
          return;
        }
        if (result.error !== conflictMessage) throw Error(result.error || 'Refresh the comparison.');
      }
      setReview({ local, cloud: state, version, changes: ledgerDifferences(local, state) });
    } catch (err) {
      if (request.current === ticket) setError(err instanceof Error ? err.message : 'Could not read cloud copy.');
    } finally {
      if (request.current === ticket) setBusy(false);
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
        {busy ? 'Checking…' : 'Refresh comparison'}
      </button>
      {error && <p role="alert">{error}</p>}
      {active && (
        <>
          {loanConflict && (
            <section className="space-y-3 rounded-xl bg-[var(--surface)] p-3">
              <strong>Review loans given</strong>
              {loansOnly && (
                <p>Other financial records match. Check the amounts and repayments before choosing the cloud copy.</p>
              )}
              {[local, active.cloud].map((side, index) => (
                <div key={index}>
                  <strong>{index ? 'Cloud loans' : 'Loans on this device'}</strong>
                  {!side.loansGiven?.length && <p>No loans</p>}
                  {side.loansGiven?.map((loan) => (
                    <div key={loan.id} className="py-1 break-words">
                      <p>
                        {loan.borrowerName} · {loan.dateGiven}
                      </p>
                      <p>
                        {formatMoney(local.currency, loan.remainingAmount)} left of{' '}
                        {formatMoney(local.currency, loan.totalAmount)} · {loan.settlements?.length ?? 0} repayments
                      </p>
                      {loan.notes && <p>{loan.notes}</p>}
                      {loan.settlements?.map((payment) => (
                        <p key={payment.id}>
                          {payment.date} · {formatMoney(local.currency, payment.amount)} · {payment.receivedInName}
                        </p>
                      ))}
                    </div>
                  ))}
                </div>
              ))}
              {loansOnly && (
                <>
                  <p>This saves a backup and loads the cloud ledger, including its loans, profile and notifications.</p>
                  <button disabled={busy} className="btn-ghost" onClick={useCloud}>
                    Back up and use cloud loans
                  </button>
                </>
              )}
            </section>
          )}
          <div className="space-y-2">
            {active.changes.every((row) => row.section === 'userProfile' || row.section === 'notifications') && (
              <p className="font-semibold">Financial records match. Only profile or notification details differ.</p>
            )}
            <p className="font-semibold">Differences across the ledger</p>
            <ul className="max-h-64 overflow-auto divide-y divide-[var(--line)]">
              {active.changes.map((change, i) => (
                <li key={i} className="py-2 break-words">
                  <strong>{change.path}</strong>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <span>This device · {change.device}</span>
                    <span>Cloud · {change.cloud}</span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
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
          {!loansOnly && (
            <>
              <p>
                Compare wallet balances and transactions above. Loading the cloud copy replaces all local records,
                including loans and settings.
              </p>
              <button disabled={busy} className="btn-ghost" onClick={useCloud}>
                Back up this device and load cloud
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}
