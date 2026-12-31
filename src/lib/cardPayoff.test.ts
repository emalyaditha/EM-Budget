import { expect, it } from 'vitest';
import { cardPayoff, paymentDate } from './cardPayoff';
const input = { balance: 57000, apr: 28, months: 6, minimum: 10600, start: '2026-12-31', first: '2027-01-05' };
it('uses the first minimum and reconciles every cent', () => {
  const p = cardPayoff(input)!;
  expect(p.rows).toHaveLength(6);
  expect(p.rows[0].payment).toBe(10600);
  expect(p.rows[0].interest).toBe(218.63);
  expect(p.rows[5].remaining).toBe(0);
  expect(p.rows.reduce((v, r) => v + r.payment, 0)).toBeCloseTo(p.total, 2);
  expect(p.total - input.balance).toBeCloseTo(p.interest, 2);
  expect(cardPayoff({ ...input, months: 12 })!.interest).toBeGreaterThan(p.interest);
});
it('respects short months and leap years', () => {
  expect(paymentDate('2028-01-31', 1)).toBe('2028-02-29');
  expect(paymentDate('2028-01-31', 2)).toBe('2028-03-31');
});
it('supports zero APR, small balances and early payoff', () => {
  expect(cardPayoff({ ...input, minimum: 0, apr: 0 })?.monthly).toBe(9500);
  expect(cardPayoff({ ...input, balance: 12, apr: 0 })?.rows).toHaveLength(1);
  expect(cardPayoff({ ...input, months: 1 })?.total).toBe(57218.63);
});
it.each([0, 121, -1, 2.5])('rejects invalid term %s', (months) => expect(cardPayoff({ ...input, months })).toBeNull());
