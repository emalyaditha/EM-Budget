import type { AppState } from '../types';
import { cycleAnchor, paymentsInCycle } from './creditCards';
import { toMinorUnits as cents } from './money';

export type PlanEvent = {
  id: string;
  date: string;
  title: string;
  amount: number;
  kind: 'Income' | 'Loan collection' | 'Bill' | 'Savings';
};
export type Plan = { until: string; reserve: number; events: PlanEvent[] };
export type Item = { date: string; title: string; amount: number; group: string; id?: string };
export const defaultPlan: Plan = { until: '', reserve: 0, events: [] };
export const localKey = (email: string) => 'em_plan_v1:' + email.trim().toLowerCase();
export const historyKey = (email: string) => 'em_history_v1:' + email.trim().toLowerCase();
export function readLocal<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}
export type Version = { at: string; state: AppState };
export function archive(previous: string | null, next: AppState, email: string) {
  if (!previous || !email) return;
  try {
    const state = JSON.parse(previous) as AppState;
    if ([state, next].some((s) => s.userProfile?.email?.trim().toLowerCase() !== email.trim().toLowerCase())) return;
    const financial = (s: AppState) =>
      JSON.stringify({ ...s, pinCode: '', pinEnabled: false, userProfile: undefined, notifications: [] });
    if (financial(state) === financial(next)) return;
    const key = historyKey(email);
    const versions = [
      {
        at: new Date().toISOString(),
        state: { ...state, pinCode: '', userProfile: { email, name: '' }, notifications: [] },
      },
      ...readLocal<Version[]>(key, []),
    ].slice(0, 20);
    while (versions.length && JSON.stringify(versions).length > 750000) versions.pop();
    if (versions.length) localStorage.setItem(key, JSON.stringify(versions));
  } catch {
    /* Pending ledger writes take priority over optional history. */
  }
}
export function monthDate(date: string, offset: number, day = 1) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + offset);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(last, day));
  return d.toISOString().slice(0, 10);
}
export function forecast(s: AppState, p: Plan, today: string, end: string) {
  const until = p.until >= today ? p.until : monthDate(today, 0, 31);
  const horizon = end > until ? end : until;
  const items: Item[] = [];
  function due(date: string, title: string, amount: number, group: string) {
    if (date && date <= horizon && amount > 0) items.push({ date, title, amount: -cents(amount) / 100, group });
  }
  let available = s.cashAccounts.reduce((sum, r) => sum + cents(r.balance), 0);
  for (const card of s.cards) {
    if (card.cardType === 'Debit') {
      if (!card.isCanceled && !card.isFrozen) available += cents(card.currentBalance) - cents(card.lockedAmount);
    } else if (card.dueDate && card.minPayment && card.currentBalance < 0) {
      const paid = paymentsInCycle(s.transactions, card.id, card.dueDate, cycleAnchor(card));
      due(card.dueDate, card.cardName, Math.min(-card.currentBalance, card.minPayment - paid), 'Card minimum');
    }
  }
  for (const d of s.debts)
    if (d.status !== 'Closed' && d.status !== 'Fully Repaid') due(d.dueDate, d.debtSource, d.remainingAmount, 'Debt');
  for (const sub of s.subscriptions) {
    if (
      sub.status !== 'Active' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(sub.dueDate) ||
      !Number.isFinite(Date.parse(sub.dueDate))
    )
      continue;
    for (let i = 0; i < 1200; i += sub.billingCycle === 'Monthly' ? 1 : 12) {
      const date = monthDate(sub.dueDate, i, Number(sub.dueDate.slice(-2)));
      if (date > horizon) break;
      if (!sub.lastPaidDate || date > sub.lastPaidDate) due(date, sub.name, sub.amount, 'Subscription');
    }
  }
  for (const e of p.events)
    items.push({ ...e, group: e.kind, amount: ['Income', 'Loan collection'].includes(e.kind) ? e.amount : -e.amount });
  items.sort((a, b) => a.date.localeCompare(b.date));
  const bills = items.filter((i) => i.date <= until && i.amount < 0);
  const total = bills.reduce((sum, i) => sum - cents(i.amount), 0);
  const free = available - total - cents(p.reserve);
  const days = 1 + (Date.parse(until) - Date.parse(today)) / 86400000;
  return {
    items,
    bills,
    until,
    available: available / 100,
    total: total / 100,
    free: free / 100,
    daily: Math.max(0, Math.floor(free / days)) / 100,
  };
}
