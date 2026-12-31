import { daysBetween } from './creditCards';
import { toMinorUnits } from './money';

export interface PayoffInput {
  balance: number;
  apr: number;
  months: number;
  minimum: number;
  start: string;
  first: string;
}

function validDate(value: string) {
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

// Anchor each payment independently so Jan 31 -> Feb 28 -> Mar 31.
export function paymentDate(first: string, index: number) {
  const d = new Date(first + 'T00:00:00Z');
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + index + 1, 0);
  d.setUTCDate(Math.min(day, d.getUTCDate()));
  return d.toISOString().slice(0, 10);
}

export function cardPayoff({ balance, apr, months, minimum, start, first }: PayoffInput) {
  const principal = toMinorUnits(balance);
  if (
    !Number.isInteger(months) ||
    months < 1 ||
    months > 120 ||
    !Number.isSafeInteger(principal) ||
    principal <= 0 ||
    !Number.isFinite(apr) ||
    apr < 0 ||
    apr > 100 ||
    !Number.isFinite(minimum) ||
    minimum < 0 ||
    !validDate(start) ||
    !validDate(first) ||
    first < start ||
    daysBetween(start, first) > 366
  )
    return null;
  const dates = Array.from({ length: months }, (_, i) => paymentDate(first, i));
  const rates = dates.map((date, i) => (apr * daysBetween(i ? dates[i - 1] : start, date)) / 36500);
  const floor = toMinorUnits(minimum);
  // Find the smallest whole-cent monthly payment which clears the balance.
  // The current minimum applies once, not to all future statements.
  function simulate(target: number, collect = false) {
    let debt = principal,
      interest = 0;
    const rows: { date: string; payment: number; interest: number; remaining: number }[] = [];
    for (let i = 0; i < months && debt > 0; i++) {
      const cost = Math.round(debt * rates[i]);
      const payment = Math.min(debt + cost, i === 0 ? Math.max(floor, target) : target);
      interest += cost;
      debt += cost - payment;
      if (collect) rows.push({ date: dates[i], payment: payment / 100, interest: cost / 100, remaining: debt / 100 });
    }
    return { debt, rows, interest: interest / 100, total: (principal + interest) / 100 };
  }
  let low = 0,
    high = principal + Math.round(principal * rates[0]);
  if (!Number.isSafeInteger(high)) return null;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (simulate(mid).debt > 0) low = mid + 1;
    else high = mid;
  }
  const plan = simulate(low, true);
  return { ...plan, monthly: plan.rows.length === 1 ? plan.rows[0].payment : low / 100 };
}
