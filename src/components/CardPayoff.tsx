import { useState } from 'react';
import { Calculator, ChevronDown } from 'lucide-react';
import type { BankCard } from '../types';
import { cardPayoff, paymentDate } from '../lib/cardPayoff';
import { formatMoney, subtractMoney } from '../lib/money';
import { todayLocal } from '../utils';

export default function CardPayoff({ cards, currency }: { cards: BankCard[]; currency: string }) {
  const [id, setId] = useState('');
  const [months, setMonths] = useState('6');
  const card = cards.find((c) => c.id === id) ?? cards.find((c) => c.currentBalance < 0) ?? cards[0];
  return (
    <details className="payoff mt-4 relative z-10 rounded-2xl border border-white/20 bg-black/10">
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-white text-sm font-semibold">
        <Calculator size={17} />
        Payoff planner
        <ChevronDown className="ml-auto" size={16} />
      </summary>
      {card ? (
        <div className="px-4 pb-4 text-sm space-y-4">
          <div className="payoff-fields">
            <label>
              Credit card
              <select className="input" value={card.id} onChange={(e) => setId(e.target.value)}>
                {cards.map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.cardName} {c.cardNumber ? ' · ' + c.cardNumber.slice(-4) : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Months to pay
              <input
                className="input"
                type="number"
                inputMode="numeric"
                min="1"
                max="120"
                step="1"
                value={months}
                onChange={(e) => setMonths(e.target.value)}
              />
            </label>
          </div>
          {card.currentBalance < 0 ? (
            <Estimate
              key={card.id}
              card={card}
              currency={currency}
              months={Number(months)}
              choose={(n) => setMonths(String(n))}
            />
          ) : (
            <p>No outstanding debt on this card.</p>
          )}
        </div>
      ) : (
        <p className="px-4 pb-4">Add a credit card in Wallets to plan your payments.</p>
      )}
    </details>
  );
}

function Estimate({
  card,
  currency,
  months,
  choose,
}: {
  card: BankCard;
  currency: string;
  months: number;
  choose: (n: number) => void;
}) {
  const today = todayLocal();
  const [rate, setRate] = useState(String(card.apr ?? ''));
  const [minimum, setMinimum] = useState(String(card.minPayment ?? 0));
  const [first, setFirst] = useState(card.dueDate && card.dueDate >= today ? card.dueDate : paymentDate(today, 1));
  const balance = -card.currentBalance;
  const money = (v: number) => formatMoney(currency, v, { minFractionDigits: 2 });
  const calculate = (n: number) =>
    rate !== '' && minimum !== ''
      ? cardPayoff({ balance, months: n, apr: Number(rate), minimum: Number(minimum), start: today, first })
      : null;
  const plan = calculate(months);
  const shorter = plan && months > 1 ? calculate(months - 1) : null;
  const end = plan?.rows.at(-1);
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {[3, 6, 9, 12, 18, 24].map((n) => (
          <button
            type="button"
            key={n}
            aria-pressed={months === n}
            onClick={() => choose(n)}
            className="rounded-full border border-white/25 py-1 px-3 hover:bg-white/20 text-xs"
          >
            {n} mo
          </button>
        ))}
      </div>
      <div className="flex justify-between gap-2 flex-wrap">
        <span>Current debt</span>
        <strong>{money(balance)}</strong>
      </div>
      <div className="payoff-fields">
        <label>
          First payment
          <input
            type="date"
            className="input"
            value={first}
            min={today}
            max={paymentDate(today, 12)}
            onChange={(e) => setFirst(e.target.value)}
          />
        </label>
        <label>
          APR (%)
          <input
            type="number"
            className="input"
            min="0"
            max="100"
            step="0.01"
            placeholder="Enter APR"
            value={rate}
            onChange={(e) => setRate(e.target.value)}
          />
        </label>
        <label>
          Minimum still due
          <input
            type="number"
            className="input"
            min="0"
            step="0.01"
            value={minimum}
            onChange={(e) => setMinimum(e.target.value)}
          />
        </label>
      </div>
      {(!card.dueDate || card.dueDate < today || first > card.dueDate) && (
        <p className="text-amber-200">
          Check your statement. {card.dueDate ? 'Saved due date ' + card.dueDate + '.' : 'No due date saved.'} The
          selected date does not change your bank deadline.
        </p>
      )}
      {plan && end ? (
        <div aria-live="polite" className="space-y-3 tabular-nums">
          <div className="rounded-xl bg-white/10 p-4">
            <div className="text-xs">
              {plan.rows.length === 1
                ? 'Pay in full'
                : plan.rows[0].payment > plan.monthly
                  ? 'Monthly target after first payment'
                  : 'Monthly target'}
            </div>
            <strong className="block text-2xl tracking-tight my-1">{money(plan.monthly)}</strong>
            <p className="text-xs">
              First payment {money(plan.rows[0].payment)} on {first}
            </p>
            <div className="mt-3 flex h-2 bg-white/80 overflow-hidden rounded-full">
              <div
                className="ml-auto bg-amber-300 transition-all"
                style={{ width: (100 * plan.interest) / plan.total + '%' }}
              />
            </div>
            <div className="flex flex-wrap justify-between gap-1 mt-3 text-amber-200">
              <span>Extra interest</span>
              <strong data-testid="payoff-interest">{money(plan.interest)}</strong>
            </div>
            <div className="flex flex-wrap justify-between gap-1">
              <span>Total repayment</span>
              <strong>{money(plan.total)}</strong>
            </div>
          </div>
          {shorter && (
            <p className="text-xs">
              Compared with {months - 1} {months === 2 ? 'month' : 'months'}, you pay{' '}
              <strong>{money(subtractMoney(plan.interest, shorter.interest))} more</strong> in interest.
            </p>
          )}
          <div className="text-sm">
            Final payment · {money(end.payment)} on {end.date}
          </div>
        </div>
      ) : (
        <p role="alert">
          Enter 1–120 whole months, an APR from 0–100%, a nonnegative minimum and a first payment date within one year.
        </p>
      )}
      {plan && (
        <details>
          <summary className="cursor-pointer py-1 font-semibold">Payment schedule ({plan.rows.length})</summary>
          <div className="overflow-auto max-h-72">
            <table className="w-full text-xs tabular-nums whitespace-nowrap">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Payment</th>
                  <th>Interest</th>
                  <th>Debt left</th>
                </tr>
              </thead>
              <tbody>
                {plan.rows.map((r) => (
                  <tr key={r.date}>
                    <td>{r.date}</td>
                    <td>{money(r.payment)}</td>
                    <td>{money(r.interest)}</td>
                    <td>{money(r.remaining)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      <p className="text-xs leading-relaxed text-white/75">
        Estimate from today using APR ÷ 365 on the remaining debt. Assumes no new charges, purchases or fees. Only the
        first minimum is included. Check each statement and pay at least the amount due. This preview does not change
        your card or schedule payments.
      </p>
    </>
  );
}
