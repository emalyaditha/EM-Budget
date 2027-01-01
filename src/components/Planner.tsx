import { useState } from 'react';
import { CalendarDays, History, SlidersHorizontal, ChevronLeft, ChevronRight } from 'lucide-react';
import type { AppState } from '../types';
import {
  defaultPlan,
  forecast,
  historyKey,
  localKey,
  monthDate,
  readLocal,
  type PlanEvent,
  type Version,
} from '../lib/financialPlan';
import { exportStateAsJSON, generateUniqueId, todayLocal, isStateDirty } from '../utils';
import { formatMoney, toMinorUnits } from '../lib/money';
import { ledgerDifferences } from '../lib/ledgerVersion';

export default function Planner({
  state,
  email,
  restore,
  recover,
}: {
  state: AppState;
  email: string;
  restore: (snapshot: AppState) => void;
  recover: (prior: AppState, id: string) => void;
}) {
  const today = todayLocal();
  const [tab, open] = useState('');
  const [day, select] = useState(today);
  const [error, warn] = useState('');
  const key = localKey(email);
  const [plan, set] = useState(() => readLocal(key, defaultPlan));
  const end = monthDate(day, 0, 31);
  const f = forecast(state, plan, today, end);
  const money = (n: number) => formatMoney(state.currency, n, { signed: true });
  function save(next: typeof plan) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      set(next);
      warn('');
      return true;
    } catch {
      warn('Device storage is full. Plan changes were not saved.');
      return false;
    }
  }
  const date = (s: string) => new Date(s + 'T12:00:00');
  const first = monthDate(day, 0);
  const label = (s: string) => date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const versions = tab === 'History' ? readLocal<Version[]>(historyKey(email), []) : [];
  const entries = f.items.filter((i) => i.date === day);
  const posted = state.transactions.filter((t) => t.date === day);
  const projected =
    f.available +
    f.items
      .filter((i) => i.date <= day && (i.amount < 0 || i.date >= today))
      .reduce((a, b) => a + toMinorUnits(b.amount), 0) /
      100;
  const synced = readLocal('em_checked:' + email.trim().toLowerCase(), '');
  const buttons = [
    ['Plan', SlidersHorizontal],
    ['Calendar', CalendarDays],
    ['History', History],
  ] as const;
  return (
    <section aria-label="Financial planner" className="card p-4 sm:p-6 text-left space-y-4 text-sm">
      <div className="flex flex-wrap justify-between items-center gap-4">
        <div>
          <p className="eyebrow">
            {f.free < 0 ? 'Projected shortfall' : 'Safe to spend'} · through {label(f.until)}
          </p>
          <strong className={'block text-3xl tracking-tight my-1 ' + (f.free < 0 ? 'text-red-500' : '')}>
            {money(Math.abs(f.free))}
          </strong>
          <p>
            {money(f.daily)} per day · {money(f.total + plan.reserve)} set aside
          </p>
        </div>
        <div className="flex flex-wrap gap-1 rounded-2xl bg-[var(--surface-2)] p-1">
          {buttons.map(([name, Icon]) => (
            <button
              key={name}
              aria-expanded={tab === name}
              className={
                'flex items-center justify-center gap-1 p-2.5 rounded-xl font-semibold text-xs transition-colors ' +
                (tab === name ? 'bg-[var(--accent)] text-[var(--accent-fg)]' : 'hover:bg-[var(--surface)]')
              }
              onClick={() => open(tab === name ? '' : name)}
            >
              <Icon size={15} />
              {name}
            </button>
          ))}
        </div>
      </div>
      {state.cards.some((c) => c.cardType === 'Credit' && c.currentBalance < 0 && (!c.minPayment || !c.dueDate)) && (
        <p className="text-[var(--ink-2)]">
          A credit card has no minimum or due date. Its payment is excluded from this estimate.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {tab && (
        <div key={tab} className="border-t border-[var(--line)] pt-4 animate-fade-in space-y-3">
          {tab === 'Plan' && (
            <>
              <h3 className="font-bold">Spending plan</h3>
              <p>Cash and available debit balances · {money(f.available)}</p>
              <p className="text-[var(--ink-2)]">
                Excludes locked funds, credit limits and expected income. Includes recorded debt deadlines, active
                subscriptions, unpaid card minimums and planned outflows. Add missing bills or extra card payments in
                Calendar.
              </p>
              {f.bills.map((b, i) => (
                <div className="flex justify-between gap-2" key={i}>
                  <span>
                    {label(b.date)} · {b.title} · {b.group}
                    {b.date < today ? ' · overdue' : ''}
                  </span>
                  <b>{money(b.amount)}</b>
                </div>
              ))}
              <form
                className="grid gap-3 sm:grid-cols-3 items-end"
                onSubmit={(e) => {
                  e.preventDefault();
                  const d = new FormData(e.currentTarget);
                  if (save({ ...plan, until: String(d.get('until')), reserve: Number(d.get('reserve')) })) open('');
                }}
              >
                <label className="min-w-0">
                  Plan through
                  <input
                    className="input w-full"
                    name="until"
                    type="date"
                    required
                    min={today}
                    max={monthDate(today, 60, 31)}
                    defaultValue={f.until}
                  />
                </label>
                <label>
                  Extra reserve
                  <input
                    className="input w-full"
                    name="reserve"
                    type="number"
                    min="0"
                    step=".01"
                    required
                    defaultValue={plan.reserve}
                  />
                </label>
                <button className="btn-primary">Save plan</button>
              </form>
            </>
          )}
          {tab === 'Calendar' && (
            <>
              <div className="flex items-center justify-between">
                <button aria-label="Previous month" className="btn-ghost" onClick={() => select(monthDate(day, -1))}>
                  <ChevronLeft size={17} />
                </button>
                <strong>{date(day).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</strong>
                <button className="btn-ghost" aria-label="Next month" onClick={() => select(monthDate(day, 1))}>
                  <ChevronRight size={17} />
                </button>
              </div>
              <div className="grid md:grid-cols-2 gap-5">
                <div>
                  <div className="grid grid-cols-7 text-center gap-y-1">
                    {['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((t) => (
                      <small key={t}>{t}</small>
                    ))}
                    {Array.from({ length: Number(end.slice(-2)) }, (_, i) => {
                      const d = first.slice(0, 8) + String(i + 1).padStart(2, '0');
                      const events = f.items.filter((row) => row.date === d);
                      const actual = state.transactions.some((t) => t.date === d);
                      return (
                        <button
                          key={d}
                          aria-label={label(d)}
                          aria-pressed={day === d}
                          onClick={() => select(d)}
                          style={i ? {} : { gridColumnStart: 1 + ((date(first).getDay() + 6) % 7) }}
                          className={
                            'rounded-xl py-2 transition-colors ' +
                            (day === d ? 'bg-[var(--accent)] text-[var(--accent-fg)]' : 'hover:bg-[var(--surface-2)]')
                          }
                        >
                          {i + 1}
                          <span className="flex gap-1 justify-center h-1.5">
                            {events.some((e) => e.amount < 0) && <i className="size-1.5 rounded-full bg-orange-500" />}
                            {events.some((e) => e.amount > 0) && <i className="size-1.5 rounded-full bg-emerald-500" />}
                            {actual && <i className="size-1.5 rounded-full bg-blue-500" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="my-3 text-xs">
                    <span className="text-orange-500">●</span> Due <span className="text-emerald-500">●</span> Expected{' '}
                    <span className="text-blue-500">●</span> Posted
                  </p>
                  <button className="btn-ghost" onClick={() => select(today)}>
                    Today
                  </button>
                </div>
                <div className="space-y-3 min-w-0">
                  <strong>{label(day)}</strong>
                  {day >= today && (
                    <p className={projected < 0 ? 'text-red-500' : ''}>Projected cash · {money(projected)}</p>
                  )}
                  {!entries.length && !posted.length && <p>No events on this date.</p>}
                  {entries.map((e, i) => (
                    <div key={i}>
                      {e.group} · {e.title} · {money(e.amount)}{' '}
                      {e.id && (
                        <button
                          className="underline"
                          onClick={() => save({ ...plan, events: plan.events.filter((x) => x.id !== e.id) })}
                        >
                          Remove plan
                        </button>
                      )}
                    </div>
                  ))}
                  {posted.map((t) => (
                    <p key={t.id}>
                      Posted · {t.type} · {t.title} · {money(t.amount)}
                    </p>
                  ))}
                  {day >= today && (
                    <form
                      className="grid gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const d = new FormData(e.currentTarget);
                        const title = String(d.get('title')).trim();
                        if (
                          title &&
                          save({
                            ...plan,
                            events: [
                              ...plan.events,
                              {
                                id: generateUniqueId(),
                                title,
                                date: day,
                                kind: d.get('kind') as PlanEvent['kind'],
                                amount: Number(d.get('amount')),
                              },
                            ],
                          })
                        )
                          e.currentTarget.reset();
                      }}
                    >
                      <select name="kind" aria-label="Plan type" className="input">
                        <option>Bill</option>
                        <option>Income</option>
                        <option>Loan collection</option>
                        <option>Savings</option>
                      </select>
                      <input
                        name="title"
                        className="input"
                        placeholder="Event name"
                        aria-label="Event name"
                        maxLength={80}
                        required
                      />
                      <input
                        name="amount"
                        className="input"
                        type="number"
                        min=".01"
                        step=".01"
                        required
                        aria-label="Planned amount"
                        placeholder="Amount"
                      />
                      <button className="btn-primary">Add to calendar</button>
                    </form>
                  )}
                </div>
              </div>
              <p>Forecast only. Remove manual plans when recorded in the ledger to avoid counting them twice.</p>
            </>
          )}
          {tab === 'History' && (
            <>
              <h3 className="font-bold">History & recovery</h3>
              <p>
                {isStateDirty(email) ? 'Pending local changes' : 'No pending local edits'} ·{' '}
                {synced ? 'Last cloud check ' + new Date(synced).toLocaleString() : 'No confirmed sync yet'}
              </p>
              <p>
                Up to 20 previous versions on this device, subject to storage. Restoring replaces all financial records
                and syncs like an edit. Download a copy before restoring.
              </p>
              {!versions.length && <p>No earlier versions saved yet.</p>}
              {versions.map(({ at, state: prior }, i) => {
                const deleted = prior.transactions.filter((t) => !state.transactions.some((row) => row.id === t.id));
                return (
                  <details key={at + i} className="border-t border-[var(--line)] py-2">
                    <summary className="cursor-pointer py-2">
                      {new Date(at).toLocaleString()} · {prior.transactions.length} transactions · {deleted.length}{' '}
                      removed
                    </summary>
                    {deleted.map((t) => (
                      <p key={t.id}>
                        Removed · {t.date} · {t.title} · {money(t.amount)}
                        {(t.type === 'expense' || t.type === 'income') &&
                          t.id.startsWith('trans-') &&
                          t.referenceId?.startsWith(t.type === 'income' ? 'inc-' : 'exp-') &&
                          !t.charge &&
                          !t.targetAccountId &&
                          !state.transactions.some(
                            (r) =>
                              r.referenceId === t.referenceId ||
                              (r.type === t.type &&
                                r.accountId === t.accountId &&
                                r.date === t.date &&
                                r.amount === t.amount),
                          ) && (
                            <button className="btn-ghost ml-1" onClick={() => recover(prior, t.id)}>
                              Re-enter {t.type}
                            </button>
                          )}
                      </p>
                    ))}
                    {ledgerDifferences(state, prior)
                      .filter((d) => !['notifications', 'userProfile', 'pinEnabled'].includes(d.section))
                      .slice(0, 10)
                      .map((d, j) => (
                        <p key={j}>
                          {d.path} · Now {d.device} · Earlier {d.cloud}
                        </p>
                      ))}
                    <div className="flex gap-2 flex-wrap mt-3">
                      <button
                        className="btn-ghost"
                        onClick={() => exportStateAsJSON({ ...prior, userProfile: state.userProfile }, email)}
                      >
                        Download version
                      </button>
                      <button className="btn-ghost" onClick={() => restore(prior)}>
                        Restore version
                      </button>
                    </div>
                  </details>
                );
              })}
            </>
          )}
          <small className="text-[var(--ink-2)] block">
            Plan settings, manual events and recovery history stay on this device.
          </small>
        </div>
      )}
    </section>
  );
}
