import { expect, it, vi, afterEach } from 'vitest';
import { createDefaultAppState } from '../initialData';
import { defaultPlan, forecast, monthDate, historyKey, readLocal, localKey, type Version } from './financialPlan';
import { saveStateToStorage, clearLocalLedger } from '../utils';
it('reserves unpaid bills and the minimum, excluding locked money and forecasts', () => {
  const s = createDefaultAppState();
  s.cashAccounts = [{ id: 'cash', name: 'Wallet', balance: 1000 }];
  s.cards = [
    { id: 'a', cardName: 'A', bankName: 'Bank', cardType: 'Debit', currentBalance: 250, lockedAmount: 50 },
    {
      id: 'b',
      cardName: 'B',
      bankName: 'Bank',
      cardType: 'Credit',
      currentBalance: -700,
      minPayment: 200,
      dueDate: '2026-02-15',
    },
  ];
  s.subscriptions = [
    {
      id: 'sub',
      name: 'Service',
      billingCycle: 'Monthly',
      amount: 150,
      dueDate: '2026-01-31',
      lastPaidDate: '2026-01-31',
      status: 'Active',
      category: 'Other',
    },
  ];
  const plan = forecast(
    s,
    {
      ...defaultPlan,
      reserve: 100,
      events: [{ id: 'e', title: 'Salary', amount: 5000, date: '2026-02-24', kind: 'Income' }],
    },
    '2026-02-01',
    '2026-03-31',
  );
  expect(plan.available).toBe(1200);
  expect(plan.total).toBe(350);
  expect(plan.free).toBe(750);
  expect(plan.daily).toBe(26.78);
  expect(plan.items.map((e) => e.date)).toEqual(['2026-02-15', '2026-02-24', '2026-02-28', '2026-03-31']);
  expect(monthDate('2024-01-31', 1, 31)).toBe('2024-02-29');
});
afterEach(() => vi.unstubAllGlobals());
it('preserves bounded PIN-free history and clears it on wipe', () => {
  const s = createDefaultAppState(),
    email = s.userProfile.email;
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  s.pinCode = '1234';
  clearLocalLedger(email);
  for (let i = 0; i < 24; i++)
    saveStateToStorage({ ...s, cashAccounts: [{ id: 'a', name: 'Test', balance: i }] }, email);
  const rows = readLocal<Version[]>(historyKey(email), []);
  expect(rows).toHaveLength(20);
  expect(rows[0].state.pinCode).toBe('');
  expect(rows[0].state.cashAccounts[0].balance).toBe(22);
  localStorage.setItem(localKey(email), '{}');
  clearLocalLedger(email);
  expect(localStorage.getItem(historyKey(email))).toBeNull();
  expect(localStorage.getItem(localKey(email))).toBeNull();
});
