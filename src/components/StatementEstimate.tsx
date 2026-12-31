import { useState } from 'react';
import type { StatementFees } from '../types';
import { estimateFees } from '../lib/statementFees';

const fields: [keyof StatementFees, string][] = [
  ['lateFloor', 'Late fee minimum (Rs.)'],
  ['latePercent', '% of minimum due'],
  ['advanceFloor', 'Cash advance minimum (Rs.)'],
  ['advancePercent', '% of cash advance'],
  ['overLimit', 'Over-limit fee per event (Rs.)'],
];
export default function StatementEstimate({
  fees,
  change,
  balance,
  apr,
  minimum,
}: {
  fees: StatementFees;
  change: (v: StatementFees) => void;
  balance: number;
  apr: number;
  minimum: number;
}) {
  const [days, setDays] = useState('30');
  const [cash, setCash] = useState('');
  const e = estimateFees(fees, balance, apr, minimum, Math.max(0, Math.min(366, Number(days))), Number(cash));
  const format = (n: number) =>
    'Rs. ' + n.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 space-y-3 text-sm">
      <h4 className="font-semibold">Sampath · Statement estimates</h4>
      <p className="text-[var(--ink-2)]">
        Check these example rates against your statement. Enter confirmed charges and update due dates manually. This
        card skips automatic interest and late fees.
      </p>
      <details>
        <summary className="cursor-pointer text-[var(--accent)]">Review fee settings</summary>
        <div className="grid gap-3 sm:grid-cols-2 mt-3">
          {fields.map(([key, label]) => (
            <label key={key}>
              {label}
              <input
                type="number"
                min="0"
                max={key.endsWith('Percent') ? 100 : undefined}
                step="0.01"
                className="input"
                required
                value={fees[key]}
                onChange={(e) => change({ ...fees, [key]: Number(e.target.value) })}
              />
            </label>
          ))}
        </div>
      </details>
      <div className="grid gap-3 sm:grid-cols-2">
        <label>
          Days carried
          <input
            type="number"
            min="1"
            max="366"
            className="input"
            value={days}
            onChange={(e) => setDays(e.target.value)}
          />
        </label>
        <label>
          Cash advance (Rs.)
          <input
            type="number"
            min="0"
            step="0.01"
            placeholder="Optional"
            className="input"
            value={cash}
            onChange={(e) => setCash(e.target.value)}
          />
        </label>
      </div>
      <dl aria-live="polite" className="space-y-2 tabular-nums">
        {[
          ['Interest at a constant balance', format(e.interest)],
          ['If minimum is missed', minimum > 0 ? format(e.late) : 'Enter minimum due'],
          ['Interest plus late fee', minimum > 0 ? format(e.combined) : '—'],
          ['Separate cash advance fee', format(e.cash)],
          ['Per over-limit event', format(fees.overLimit)],
        ].map(([name, value]) => (
          <div key={name} className="flex flex-wrap justify-between gap-1">
            <dt>{name}</dt>
            <dd className="font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-[var(--ink-2)]">
        Uses APR divided by 365. Actual interest depends on daily balances, payment dates and the grace period.
        Simulation amounts are never added to your ledger.
      </p>
    </section>
  );
}
