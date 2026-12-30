import type React from 'react';
import { Plus, ArrowDownLeft, Send, BarChart3 } from 'lucide-react';
import type { Transaction } from '../../types';
import { AnimatedCountUp } from '../ui/AnimatedCountUp';
import { formatMoney } from '../../lib/money';

interface DashboardHeroProps {
  currency: string;
  aggregateActiveWealth: number;
  totalCashAmount?: number;
  totalDebitCardsAmount?: number;
  userName?: string;
  currentMonthInflow?: number;
  currentMonthOutflow?: number;
  todayOutflow?: number;
  transactions?: Transaction[];
  onAddExpense?: () => void;
  onAddIncome?: () => void;
  onViewTransactions?: () => void;
  onSend?: () => void;
}

function getFirstName(full: string) {
  if (!full) return '';
  const n = full.trim().split(/\s+/)[0];
  return n.charAt(0).toUpperCase() + n.slice(1);
}

function QuickAction({
  label,
  onClick,
  icon: Icon,
}: {
  label: string;
  onClick?: () => void;
  icon: React.ComponentType<{ size?: number }>;
}) {
  return (
    <button type="button" onClick={onClick}>
      <Icon size={18} />
      {label}
    </button>
  );
}

export function DashboardHero({
  currency,
  aggregateActiveWealth,
  totalCashAmount = 0,
  totalDebitCardsAmount = 0,
  currentMonthInflow = 0,
  currentMonthOutflow = 0,
  todayOutflow = 0,
  userName = '',
  onAddExpense,
  onAddIncome,
  onViewTransactions,
  onSend,
}: DashboardHeroProps) {
  const firstName = getFirstName(userName);
  const liquidCash = totalCashAmount + totalDebitCardsAmount;
  const net = currentMonthInflow - currentMonthOutflow;
  const positive = net >= 0;

  return (
    <section className="balance-panel" aria-label="Balance overview">
      <h1>{firstName ? `Welcome back, ${firstName}` : 'Overview'}</h1>
      {/* Giant balance + delta chip */}
      <div className="balance-total flex flex-col gap-2.5">
        <p className="eyebrow !text-[10px]">Total balance</p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <p className={`money-display ${liquidCash < 0 ? 'text-[var(--danger)]' : 'text-[var(--ink)]'}`}>
            <AnimatedCountUp value={liquidCash} duration={450} prefix={`${currency} `} />
          </p>
          <span className={`delta-chip ${positive ? 'delta-up' : 'delta-down'}`} title="This month net">
            {positive ? '▲' : '▼'} {formatMoney(currency, net, { maxFractionDigits: 0 })}
          </span>
        </div>
        <p className="text-[11px] money text-[var(--ink-3)]">
          Net worth{' '}
          <span className={aggregateActiveWealth < 0 ? 'text-[var(--danger)] font-semibold' : undefined}>
            {formatMoney(currency, aggregateActiveWealth, { maxFractionDigits: 0 })}
          </span>
        </p>
      </div>

      {/* Income / spend strip */}
      <div className="balance-month">
        <div className="rounded-[var(--r-sm)] border border-[var(--line)] bg-[var(--surface-2)] p-3.5">
          <p className="eyebrow !text-[9px]">Income · month</p>
          <p className="money text-sm font-bold mt-1" style={{ color: 'var(--success)' }}>
            {formatMoney(currency, currentMonthInflow, { maxFractionDigits: 0 })}
          </p>
        </div>
        <div className="rounded-[var(--r-sm)] border border-[var(--line)] bg-[var(--surface-2)] p-3.5">
          <p className="eyebrow !text-[9px]">Spent · month</p>
          <p className="money text-sm font-bold mt-1" style={{ color: 'var(--danger)' }}>
            {formatMoney(currency, currentMonthOutflow, { maxFractionDigits: 0 })}
          </p>
        </div>
        <div title="Spent today">
          <p className="eyebrow">Spent &middot; today</p>
          <p className="money">
            {todayOutflow > 0 ? formatMoney(currency, todayOutflow, { maxFractionDigits: 0 }) : 'No spend yet'}
          </p>
        </div>
      </div>
      <div className="balance-actions">
        <QuickAction label="Expense" icon={Plus} onClick={onAddExpense} />
        <QuickAction label="Income" icon={ArrowDownLeft} onClick={onAddIncome} />
        <QuickAction label="Transfer" icon={Send} onClick={onSend} />
        <QuickAction label="Reports" icon={BarChart3} onClick={onViewTransactions} />
      </div>
    </section>
  );
}
