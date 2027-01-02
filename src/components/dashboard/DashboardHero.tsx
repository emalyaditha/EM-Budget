import { useRef, useState } from 'react';
import {
  ReceiptText,
  ArrowDownToLine,
  ArrowLeftRight,
  MessageSquareMore,
  Eye,
  EyeOff,
  ChevronDown,
  ChartNoAxesCombined,
} from 'lucide-react';
import { formatMoney } from '../../lib/money';
import type { AppState } from '../../types';

interface DashboardHeroProps {
  currency: string;
  aggregateActiveWealth: number;
  totalCashAmount?: number;
  totalDebitCardsAmount?: number;
  currentMonthInflow?: number;
  currentMonthOutflow?: number;
  todayOutflow?: number;
  onAddExpense?: (account: string) => void;
  onAddIncome?: (account: string) => void;
  onViewTransactions?: () => void;
  onSend?: () => void;
  onSms?: () => void;
  wallets?: Pick<AppState, 'cards' | 'cashAccounts'>;
  until?: string;
  free?: number;
  daily?: number;
  tools?: React.ReactNode;
  onPlan?: () => void;
}

export function DashboardHero({
  currency,
  aggregateActiveWealth,
  totalCashAmount = 0,
  totalDebitCardsAmount = 0,
  currentMonthInflow = 0,
  currentMonthOutflow = 0,
  todayOutflow = 0,
  onAddExpense,
  onAddIncome,
  onViewTransactions,
  onSend,
  onSms,
  wallets,
  until,
  free = 0,
  daily = 0,
  onPlan,
  tools,
}: DashboardHeroProps) {
  const [key, choose] = useState('all');
  const [hidden, hide] = useState(false);
  const start = useRef<number | null>(null);
  const entries = [
    { id: 'all', name: 'Cash & debit', amount: totalCashAmount + totalDebitCardsAmount },
    ...(wallets?.cards ?? [])
      .filter((c) => !c.isCanceled)
      .map((c) => ({ id: 'card:' + c.id, name: c.cardName, amount: c.currentBalance })),
    ...(wallets?.cashAccounts ?? []).map((c) => ({ id: 'cash:' + c.id, name: c.name, amount: c.balance })),
  ];
  const index = Math.max(
    0,
    entries.findIndex((x) => x.id === key),
  );
  const selected = entries[index];
  const money = (amount: number) => (hidden ? '••••••' : formatMoney(currency, amount, { signed: true }));
  const controls = [
    ['Expense', ReceiptText, () => onAddExpense?.(selected.id.replace(':', '-'))],
    ['Income', ArrowDownToLine, () => onAddIncome?.(selected.id.replace(':', '-'))],
    ['Transfer', ArrowLeftRight, onSend],
    ['Paste SMS', MessageSquareMore, onSms],
  ] as const;
  return (
    <section className="wallet-stage" aria-label="Balance overview">
      <div
        className="wallet-deck"
        onTouchStart={(e) => {
          start.current = e.touches[0].clientX;
        }}
        onTouchEnd={(e) => {
          if (start.current === null) return;
          const distance = e.changedTouches[0].clientX - start.current;
          if (Math.abs(distance) > 50)
            choose(entries[(index + (distance < 0 ? 1 : -1) + entries.length) % entries.length].id);
          start.current = null;
        }}
      >
        <img src="/blue-wallet.png" alt="" fetchPriority="high" className="wallet-art" />
        <div className="wallet-face">
          <div className="wallet-label">
            <button aria-label={hidden ? 'Show wallet balances' : 'Hide wallet balances'} onClick={() => hide(!hidden)}>
              {hidden ? <EyeOff /> : <Eye />}
            </button>
            <h1>{free < 0 ? 'Projected shortfall' : 'Safe to spend'}</h1>
          </div>
          <button className="wallet-plan" onClick={onPlan}>
            <strong style={{ fontSize: money(Math.abs(free)).length > 10 ? 'clamp(18px, 8.1cqw, 42px)' : undefined }}>
              {money(Math.abs(free))}
            </strong>
            <small>
              <span>{money(daily)} / day</span> · <span>to {until}</span>
            </small>
          </button>
          <label className="wallet-select">
            <span>{selected.name}</span>
            <span className="wallet-value">
              <strong key={selected.id} className="animate-fade-in" aria-live="polite">
                {money(selected.amount)}
              </strong>
              <ChevronDown size={18} />
            </span>
            <select aria-label="Choose wallet" value={selected.id} onChange={(e) => choose(e.currentTarget.value)}>
              {entries.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <div className="wallet-actions">
        {controls.map(([label, Icon, click]) => (
          <button key={label} onClick={click}>
            <span>
              <Icon size={23} />
            </span>
            {label}
          </button>
        ))}
      </div>
      <div className="wallet-toolbar">
        {tools}
        <details className="wallet-stats">
          <summary>
            Month <ChevronDown size={15} />
          </summary>
          <dl>
            {[
              ['Income · month', money(currentMonthInflow)],
              ['Spent · month', money(currentMonthOutflow)],
              ['Spent · today', todayOutflow ? money(todayOutflow) : 'No spend yet'],
              ['Net worth', money(aggregateActiveWealth)],
            ].map(([title, value]) => (
              <div key={title}>
                <dt>{title}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <button onClick={onViewTransactions}>
            <ChartNoAxesCombined size={16} /> Open reports
          </button>
        </details>
      </div>
    </section>
  );
}
