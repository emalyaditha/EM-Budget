import type { AppState, LoanGiven } from '../types';
import { canResumeFromCloud, comparable, ledgerContent } from './ledgerVersion';
import { toMinorUnits } from './money';

const equal = (a: unknown, b: unknown) => comparable(a) === comparable(b);
const owner = (state: AppState) => state.userProfile?.email?.trim().toLowerCase();
const name = (loan: LoanGiven) => loan.borrowerName.trim().toLowerCase();

// Resolve replacements (delete + recreate) as a single change per borrower.
// A borrower with multiple loans or a repayment needs explicit review.
function mergeLoans(base: AppState, local: AppState, cloud: AppState) {
  const sides = [base, local, cloud];
  const groups = sides.map((side) => {
    const map = new Map<string, LoanGiven[]>();
    for (const row of side.loansGiven) map.set(name(row), [...(map.get(name(row)) ?? []), row]);
    return map;
  });
  const result: LoanGiven[] = [];
  for (const key of new Set(groups.flatMap((group) => [...group.keys()]))) {
    const [before, left, right] = groups.map((group) => group.get(key) ?? []);
    if (equal(left, right)) {
      result.push(...right);
      continue;
    }
    const localChanged = !equal(before, left);
    if (localChanged && !equal(before, right)) return;
    const chosen = localChanged ? left : right;
    if (!key || chosen.length > 1 || before.length > 1) return;
    for (const loan of [...before, ...chosen]) {
      if (
        loan.sourceAccountType !== 'opening' ||
        loan.status !== 'Active' ||
        loan.settlements.length ||
        loan.remainingAmount !== loan.totalAmount ||
        !(loan.totalAmount > 0) ||
        sides.some(
          (side) =>
            side.transactions.some((tx) => tx.referenceId === loan.id) ||
            side.loansGiven.some((other) => other.id === loan.id && name(other) !== key),
        )
      )
        return;
    }
    result.push(...chosen);
  }
  return result;
}

function additions<T extends { id: string }>(before: T[], after: T[]) {
  const index = new Map(after.map((row) => [row.id, row]));
  if (before.some((row) => !equal(row, index.get(row.id)))) return;
  const ids = new Set(before.map((row) => row.id));
  return after.filter((row) => !ids.has(row.id));
}

// Rebuild each side from the confirmed balance and its linked records.
// Never infer spending from a balance difference alone.
function appendPayments(base: AppState, side: AppState) {
  const transactions = additions(base.transactions, side.transactions);
  const incomes = additions(base.incomes, side.incomes);
  const expenses = additions(base.expenses, side.expenses);
  if (!transactions?.length || !incomes || !expenses || transactions.length !== incomes.length + expenses.length)
    return;
  const linked = new Set<string>();
  const delta = new Map<string, number>();
  for (const t of transactions) {
    if (
      !t.referenceId ||
      linked.has(t.referenceId) ||
      !t.accountId ||
      t.targetAccountId ||
      t.charge ||
      !Number.isFinite(t.amount) ||
      t.amount <= 0
    )
      return;
    linked.add(t.referenceId);
    const income = t.type === 'income';
    if (!income && t.type !== 'expense') return;
    const row = income
      ? incomes.find(
          (i) => i.id === t.referenceId && i.targetAccountId === t.accountId && i.targetType === t.accountType,
        )
      : expenses.find(
          (e) => e.id === t.referenceId && e.paymentMethodId === t.accountId && e.paymentMethodType === t.accountType,
        );
    if (!row || row.amount !== t.amount || row.date !== t.date || row.category !== t.category) return;
    const key = t.accountType + ':' + t.accountId;
    delta.set(key, (delta.get(key) ?? 0) + (income ? 1 : -1) * toMinorUnits(t.amount));
  }
  return { transactions, incomes, expenses, delta };
}

type Additions = NonNullable<ReturnType<typeof appendPayments>>;
function apply(base: AppState, changes: Additions) {
  const delta = new Map(changes.delta);
  function balance(key: string, amount: number) {
    const change = delta.get(key);
    delta.delete(key);
    return change === undefined ? amount : (toMinorUnits(amount) + change) / 100;
  }
  const result = {
    ...base,
    cashAccounts: base.cashAccounts.map((row) => ({ ...row, balance: balance('cash:' + row.id, row.balance) })),
    cards: base.cards.map((row) => ({ ...row, currentBalance: balance('card:' + row.id, row.currentBalance) })),
    transactions: [...changes.transactions, ...base.transactions],
    incomes: [...base.incomes, ...changes.incomes],
    expenses: [...base.expenses, ...changes.expenses],
  };
  if (!delta.size) return result;
}

function normal(state: AppState) {
  return ledgerContent(state) as unknown as AppState;
}

export function mergeIndependent(
  base: AppState,
  local: AppState,
  cloud: AppState,
  email: string,
): AppState | undefined {
  for (const side of [base, local, cloud]) {
    if (owner(side) !== email || side.currency !== base.currency || side.pinEnabled !== base.pinEnabled) return;
    for (const rows of Object.values(side)) {
      if (Array.isArray(rows) && (rows.some((r) => !r?.id) || new Set(rows.map((r) => r.id)).size !== rows.length))
        return;
    }
  }
  if (canResumeFromCloud(local, base, email)) return cloud;
  const [b, l, c] = [base, local, cloud].map(normal);
  // Do not populate a cleared ledger with stale offline records.
  if (
    [l, c].some((side) => !Object.entries(side).some(([k, v]) => k !== 'notifications' && Array.isArray(v) && v.length))
  )
    return;
  const withoutLoans = (s: AppState) => ({ ...s, loansGiven: [] });
  const lb = withoutLoans(l),
    cb = withoutLoans(c),
    bb = withoutLoans(b);
  let result: AppState;
  if (canResumeFromCloud(lb, cb, email) || canResumeFromCloud(lb, bb, email)) result = cloud;
  else if (canResumeFromCloud(cb, bb, email)) result = local;
  else {
    const a = appendPayments(bb, lb),
      d = appendPayments(bb, cb);
    if (!a || !d) return;
    const left = apply(bb, a),
      right = apply(bb, d);
    if (!left || !right || !canResumeFromCloud(left, lb, email) || !canResumeFromCloud(right, cb, email)) return;
    const seen = new Set(d.transactions.map((t) => comparable([t.accountType, t.accountId, t.date, t.type, t.amount])));
    if (a.transactions.some((t) => seen.has(comparable([t.accountType, t.accountId, t.date, t.type, t.amount]))))
      return;
    const combined = apply(cloud, a);
    if (!combined) return;
    for (const rows of [combined.transactions, combined.expenses, combined.incomes])
      if (new Set(rows.map((row) => row.id)).size !== rows.length) return;
    result = combined;
  }
  const loans = mergeLoans(b, l, c);
  if (!loans) return;
  const loansGiven = loans.map((row) => {
    const source = c.loansGiven.some((other) => equal(row, other)) ? cloud : local;
    return source.loansGiven.find((other) => other.id === row.id)!;
  });
  const notifications = [
    ...local.notifications.filter(
      (n) => !base.notifications.some((o) => o.id === n.id) && !cloud.notifications.some((o) => o.id === n.id),
    ),
    ...cloud.notifications,
  ];
  return { ...result, loansGiven, notifications, userProfile: cloud.userProfile };
}
