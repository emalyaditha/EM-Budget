import { useState, useRef, useEffect } from 'react';
import { MessageSquareText, Trash2 } from 'lucide-react';
import type { BankCard, CashAccount, Transaction, CategoryExpense, CategoryIncome, LoanGiven, Debt } from '../types';
import { matchCard, parseBankSms } from '../lib/bankSms';
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, todayLocal } from '../utils';
import { useNotifications } from '../context/NotificationContext';
import { toMinorUnits, subtractMoney, addMoney } from '../lib/money';

const options = {
  in: [
    ['income', 'Income'],
    ['repaid', 'Someone repaid me'],
    ['borrow', 'Money I borrowed'],
    ['transfer', 'Transfer from my account'],
  ],
  out: [
    ['expense', 'Expense'],
    ['lend', 'Money I lent'],
    ['pay', 'I repaid a debt'],
    ['transfer', 'Transfer to my account'],
    ['withdrawal', 'ATM withdrawal'],
  ],
};
export interface SmsProps {
  openSms?: { current: boolean };
  loans: LoanGiven[];
  debts: Debt[];
  onAddIncome: (
    amount: number,
    date: string,
    title: string,
    category: CategoryIncome,
    id: string,
    type: 'cash' | 'card',
  ) => boolean;
  onMove: (
    from: string,
    fromType: 'cash' | 'card',
    to: string,
    toType: 'cash' | 'card',
    amount: number,
    note: string,
    date: string,
    charge?: number,
  ) => boolean;
  onFinance: (
    purpose: string,
    card: BankCard,
    amount: number,
    date: string,
    person: string,
    linked: string,
    due: string,
  ) => boolean;
  cards: BankCard[];
  cashAccounts: CashAccount[];
  currency: string;
  transactions: Transaction[];
  onAddExpense: (
    title: string,
    description: string,
    amount: number,
    date: string,
    category: CategoryExpense,
    id: string,
    type: 'cash' | 'card',
    charge?: number,
  ) => boolean;
}
type Draft = NonNullable<ReturnType<typeof parseBankSms>> & {
  card: string;
  wallet: string;
  linked: string;
  due: string;
  incomeCategory: CategoryIncome;
  assumedDate: boolean;
};
export default function BankSmsImport({
  openSms,
  cards,
  cashAccounts,
  currency,
  transactions,
  loans,
  debts,
  onMove,
  onFinance,
  onAddIncome,
  onAddExpense,
}: SmsProps) {
  const { showToast } = useNotifications();
  const [queue, enqueue] = useState<string[]>([]);
  const [learned, remember] = useState('');
  const [sms, setSms] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (openSms?.current && panel.current) {
      openSms.current = false;
      panel.current.open = true;
      panel.current.querySelector('textarea')?.focus({ preventScroll: true });
      panel.current.scrollIntoView({ block: 'start' });
    }
  }, [openSms]);
  const active = cards.filter((c) => !c.isCanceled && !c.isFrozen);
  const card = active.find((c) => c.id === draft?.card);
  const withdrawal = draft?.kind === 'withdrawal';
  const incoming = draft?.direction === 'in';
  const transfer = draft?.kind === 'transfer';
  const repayment = draft?.kind === 'repaid' || draft?.kind === 'pay';
  const purposes = incoming ? options.in : options.out;
  const choices = incoming
    ? loans
        .filter((l) => l.remainingAmount > 0 && l.status !== 'Settled')
        .map((l) => ({ id: l.id, name: l.borrowerName, left: l.remainingAmount }))
    : debts
        .filter((d) => d.remainingAmount > 0 && d.status !== 'Closed' && d.status !== 'Fully Repaid')
        .map((d) => ({ id: d.id, name: d.debtSource, left: d.remainingAmount }));
  const selected = choices.find((c) => c.id === draft?.linked);
  const suggestions = choices.filter(
    (c) => draft?.merchant && c.name.trim().toLowerCase() === draft.merchant.trim().toLowerCase(),
  );
  const other = [
    ...cashAccounts.map((c) => ({ key: 'cash:' + c.id, name: c.name, type: 'cash' as const, id: c.id })),
    ...active
      .filter((c) => c.id !== card?.id)
      .map((c) => ({ key: 'card:' + c.id, name: c.bankName + ' ' + c.cardName, type: 'card' as const, id: c.id })),
  ];
  const wallet = other.find((c) => c.key === draft?.wallet);
  const amount = Number(draft?.amount);
  const fee = withdrawal ? Number(draft?.atmFee) : 0;
  const cashReceived = subtractMoney(amount, fee);
  const invalidSplit = withdrawal && (!draft?.atmFee || !Number.isFinite(fee) || fee < 0 || cashReceived <= 0);
  const unit =
    ({ 'Rs.': 'LKR', $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY' } as Record<string, string>)[currency] || currency;
  const mismatch = draft?.currency && draft.currency !== unit;
  const duplicate =
    draft &&
    card &&
    transactions.some(
      (t) =>
        t.accountId === card.id &&
        t.date === draft.date &&
        (['income', 'deposit', 'financing'].includes(t.type) || (t.type === 'transfer' && t.amount > 0)) === incoming &&
        (withdrawal && t.type === 'transfer' ? addMoney(Math.abs(t.amount), t.charge ?? 0) : Math.abs(t.amount)) ===
          amount,
    );
  const available = card ? card.currentBalance + (card.cardType === 'Credit' ? (card.limit ?? 0) : 0) : 0;
  const excess = repayment && selected && toMinorUnits(amount) > toMinorUnits(selected.left);
  const short = !incoming && card && Number.isFinite(amount) && toMinorUnits(amount) > toMinorUnits(available);
  function change(partial: Partial<Draft>) {
    if (draft) setDraft({ ...draft, ...partial });
    setConfirmed(false);
  }
  function read(value: string) {
    setSms(value);
    setConfirmed(false);
    const parsed = parseBankSms(value);
    const matched = parsed ? matchCard(cards, parsed.bank, parsed.last4) : '';
    const previous =
      parsed?.merchant && parsed.kind === 'expense'
        ? transactions.filter(
            (t) =>
              t.type === 'expense' &&
              t.title.trim().toLowerCase() === parsed.merchant.trim().toLowerCase() &&
              EXPENSE_CATEGORIES.some((c) => c === t.category),
          )
        : [];
    const category =
      previous.length && previous.every((t) => t.category === previous[0].category)
        ? (previous[0].category as CategoryExpense)
        : undefined;
    remember(category || '');
    setDraft(
      parsed
        ? {
            ...parsed,
            category: category ?? parsed.category,
            date: parsed.date || todayLocal(),
            card: matched,
            bank: parsed.bank || cards.find((c) => c.id === matched)?.bankName || '',
            assumedDate: !parsed.date,
            wallet: parsed.kind === 'withdrawal' && cashAccounts.length === 1 ? 'cash:' + cashAccounts[0].id : '',
            linked: '',
            due: '',
            incomeCategory: parsed.kind === 'income' ? 'Salary' : 'Other',
          }
        : null,
    );
  }
  function discard() {
    if (queue.length) {
      read(queue[0]);
      enqueue(queue.slice(1));
      return;
    }
    read('');
    if (panel.current) panel.current.open = false;
  }
  return (
    <details
      ref={panel}
      className="sms-disclosure"
      onToggle={(e) => {
        if (!e.currentTarget.open) {
          read('');
          enqueue([]);
        }
      }}
    >
      <summary>
        <MessageSquareText className="inline mr-2" size={17} />
        Paste bank SMS
      </summary>
      <div className="space-y-3 text-sm">
        <p className="text-[var(--ink-2)]">
          Paste one alert or separate multiple alerts with a blank line. Save or discard each one. Closing clears the
          queue. The message stays on this device. Never paste a PIN or one-time code.
        </p>
        {queue.length > 0 && (
          <div className="rounded-xl p-3 bg-[var(--surface-2)]">
            <strong>SMS inbox · {queue.length + 1} remaining</strong>
            <p>
              Reviewing the first message.{' '}
              {queue.filter((value) => value.trim() === sms.trim()).length > 0 ? 'Repeated message in queue.' : ''}
            </p>
            <button
              className="underline"
              type="button"
              onClick={() => {
                enqueue([]);
                read('');
              }}
            >
              Clear queue
            </button>
          </div>
        )}
        <textarea
          onPaste={(e) => {
            const messages = e.clipboardData
              .getData('text')
              .trim()
              .split(/\r?\n[ \t]*\r?\n+/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (messages.length < 2) return;
            e.preventDefault();
            if (messages.length + queue.length > 50 || messages.some((m) => m.length > 2000)) {
              showToast('error', 'Use up to 50 alerts of 2,000 characters each.');
              return;
            }
            read(messages[0]);
            enqueue([...messages.slice(1), ...queue]);
          }}
          aria-label="Bank SMS"
          className="input w-full"
          rows={3}
          maxLength={2000}
          autoComplete="off"
          spellCheck={false}
          value={sms}
          onChange={(e) => read(e.target.value)}
          placeholder="Sampath Bank: Card **1234 spent LKR 1,250.00 at KEELLS on 12/03/2026"
        />
        {learned && draft?.kind === 'expense' && <p>Suggested from previous purchases · {learned}</p>}
        {sms.trim() && !draft && (
          <p role="alert">
            No single completed transaction detected. Check the message or enter the transaction manually.
          </p>
        )}
        {draft && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !card ||
                !draft.kind ||
                !draft.direction ||
                excess ||
                (repayment && !selected) ||
                !draft.date ||
                !draft.amount ||
                !Number.isFinite(amount) ||
                amount <= 0 ||
                invalidSplit ||
                short ||
                mismatch ||
                (duplicate && !confirmed)
              )
                return;
              const merchant = draft.merchant.trim();
              const bank = draft.bank.trim() || card.bankName;
              let saved = false;
              if (transfer || withdrawal) {
                if (!wallet || (withdrawal && wallet.type !== 'cash')) return;
                const note = [withdrawal ? 'ATM withdrawal' : 'Own account transfer', bank, merchant]
                  .filter(Boolean)
                  .join(' - ');
                saved = incoming
                  ? onMove(wallet.id, wallet.type, card.id, 'card', amount, note, draft.date)
                  : onMove(card.id, 'card', wallet.id, wallet.type, cashReceived, note, draft.date, fee);
              } else if (draft.kind === 'expense')
                saved = onAddExpense(merchant, bank, amount, draft.date, draft.category, card.id, 'card');
              else if (draft.kind === 'income')
                saved = onAddIncome(
                  amount,
                  draft.date,
                  merchant || draft.incomeCategory,
                  draft.incomeCategory,
                  card.id,
                  'card',
                );
              else saved = onFinance(draft.kind, card, amount, draft.date, merchant, draft.linked, draft.due);
              if (saved) {
                showToast('success', 'Transaction saved.');
                discard();
              }
            }}
          >
            <label className="block">
              Bank
              <input
                className="input"
                maxLength={60}
                placeholder="Enter bank or use the selected card"
                value={draft.bank}
                onChange={(e) => change({ bank: e.target.value, card: matchCard(cards, e.target.value, draft.last4) })}
              />
            </label>
            <label className="block">
              Direction
              <select
                className="input"
                required
                value={draft.direction}
                onChange={(e) => change({ direction: e.target.value, kind: '', wallet: '', linked: '' })}
              >
                <option value="">Choose direction</option>
                <option value="in">Money in</option>
                <option value="out">Money out</option>
              </select>
            </label>
            <label className="block">
              Transaction type
              <select
                required
                disabled={!draft.direction}
                className="input"
                value={draft.kind}
                onChange={(e) =>
                  change({
                    kind: e.target.value,
                    linked: '',
                    wallet:
                      e.target.value === 'withdrawal' && cashAccounts.length === 1 ? 'cash:' + cashAccounts[0].id : '',
                  })
                }
              >
                <option value="">What was this for?</option>
                {purposes.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {draft.direction && !draft.kind && (
              <p>Choose the purpose before saving. Transfers and loan principal stay out of income and spending.</p>
            )}
            {draft.direction && !repayment && suggestions.length > 0 && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() =>
                  change({
                    kind: incoming ? 'repaid' : 'pay',
                    linked: suggestions.length === 1 ? suggestions[0].id : '',
                  })
                }
              >
                Possible repayment · {suggestions[0].name}
              </button>
            )}
            {repayment ? (
              <>
                <label className="block">
                  {incoming ? 'Loan I gave' : 'Debt I owe'}
                  <select
                    className="input"
                    required
                    value={selected?.id || ''}
                    onChange={(e) => change({ linked: e.target.value })}
                  >
                    <option value="">Select an open balance</option>
                    {choices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} · {unit} {c.left.toLocaleString()} remaining
                      </option>
                    ))}
                  </select>
                </label>
                {!choices.length && <p>No open balances. Add the original {incoming ? 'loan' : 'debt'} first.</p>}
                {selected &&
                  (excess ? (
                    <p role="alert">Payment exceeds the outstanding principal. Record any interest separately.</p>
                  ) : (
                    <p>
                      After payment · {unit}{' '}
                      {((toMinorUnits(selected.left) - toMinorUnits(amount)) / 100).toLocaleString()} remaining
                    </p>
                  ))}
              </>
            ) : (
              <label className="block">
                {withdrawal
                  ? 'ATM location (optional)'
                  : transfer
                    ? 'Note (optional)'
                    : draft.kind === 'lend'
                      ? 'Borrower'
                      : draft.kind === 'borrow'
                        ? 'Lender'
                        : incoming
                          ? 'Sender (optional)'
                          : 'Merchant'}
                <input
                  className="input"
                  required={['expense', 'lend', 'borrow'].includes(draft.kind)}
                  minLength={['expense', 'lend', 'borrow'].includes(draft.kind) ? 3 : 0}
                  maxLength={60}
                  value={draft.merchant}
                  onChange={(e) => change({ merchant: e.target.value })}
                />
              </label>
            )}
            {draft.kind === 'borrow' && (
              <label className="block">
                Repayment due
                <input
                  className="input"
                  required
                  type="date"
                  min={draft.date}
                  value={draft.due}
                  onChange={(e) => change({ due: e.target.value })}
                />
              </label>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                {withdrawal ? 'Total debited' : 'Amount'} ({draft.currency || unit})
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  max="999999999999"
                  className="input"
                  value={draft.amount}
                  onChange={(e) => change({ amount: e.target.value })}
                />
              </label>
              <label className="min-w-0">
                Date
                <input
                  required
                  className="input"
                  type="date"
                  value={draft.date}
                  onChange={(e) => change({ date: e.target.value, assumedDate: false })}
                />
              </label>
            </div>
            {withdrawal && (
              <div className="card-flat !p-3 space-y-2">
                <label className="block">
                  Bank fee included in debit ({draft.currency || unit})
                  <input
                    required
                    type="number"
                    className="input"
                    min="0"
                    step="0.01"
                    value={draft.atmFee}
                    onChange={(e) => change({ atmFee: e.target.value })}
                  />
                </label>
                {invalidSplit ? (
                  <p role="alert">Enter a fee from zero up to less than the total debit.</p>
                ) : (
                  <p className="flex flex-wrap justify-between gap-2">
                    <span>Cash received</span>
                    <strong className="mono">
                      {draft.currency || unit}{' '}
                      {cashReceived.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </strong>
                  </p>
                )}
                <p className="text-xs text-[var(--ink-2)]">
                  Check the suggested fee against your ATM receipt. Only the fee counts as spending.
                </p>
              </div>
            )}
            {draft.assumedDate && (
              <p className="text-[var(--ink-2)]">Date not detected. Check today’s date before saving.</p>
            )}
            {mismatch && (
              <p role="alert">
                This alert uses {draft.currency}. Enter its converted {unit} value manually in Outflow.
              </p>
            )}
            <label className="block">
              {incoming ? 'Receiving card' : 'Source card'} {draft.last4 && 'ending ' + draft.last4}
              <select
                className="input"
                required
                value={card?.id || ''}
                onChange={(e) =>
                  change({
                    card: e.target.value,
                    bank: active.find((c) => c.id === e.target.value)?.bankName || draft.bank,
                  })
                }
              >
                <option value="">Choose card</option>
                {active.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.bankName} · {c.cardName} {c.cardNumber?.slice(-4)}
                  </option>
                ))}
              </select>
            </label>
            {!active.length && <p>Add an active bank card in Wallets first.</p>}
            {short && <p role="alert">Insufficient funds on this card.</p>}
            {(withdrawal || transfer) && (
              <label className="block">
                {withdrawal ? 'Cash wallet' : incoming ? 'From my account' : 'To my account'}
                <select
                  className="input"
                  required
                  value={wallet?.key || ''}
                  onChange={(e) => change({ wallet: e.target.value })}
                >
                  <option value="">Choose another account</option>
                  {other
                    .filter((c) => !withdrawal || c.type === 'cash')
                    .map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {draft.kind === 'income' && (
              <label className="block">
                Income category
                <select
                  className="input"
                  value={draft.incomeCategory}
                  onChange={(e) => change({ incomeCategory: e.target.value as CategoryIncome })}
                >
                  {INCOME_CATEGORIES.filter((c) => c !== 'Loan Settle').map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            )}
            {draft.kind === 'expense' && (
              <label className="block">
                Category
                <select
                  className="input"
                  value={draft.category}
                  onChange={(e) => change({ category: e.target.value as CategoryExpense })}
                >
                  {EXPENSE_CATEGORIES.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            )}
            {duplicate && (
              <label className="block">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> Same
                card, date and amount already recorded. Save another transaction.
              </label>
            )}
            <button
              className="btn-primary w-full justify-center disabled:opacity-50"
              disabled={
                !card ||
                !draft.kind ||
                !!short ||
                invalidSplit ||
                !!mismatch ||
                (!!duplicate && !confirmed) ||
                ((withdrawal || transfer) && !wallet) ||
                !!excess ||
                (repayment && !selected)
              }
            >
              {withdrawal
                ? 'Save withdrawal'
                : draft.kind === 'expense'
                  ? 'Save expense'
                  : draft.kind === 'income'
                    ? 'Save income'
                    : repayment
                      ? 'Save repayment'
                      : transfer
                        ? 'Save transfer'
                        : draft.kind
                          ? 'Save loan'
                          : 'Choose purpose'}
            </button>
          </form>
        )}
        {sms && (
          <button type="button" className="btn-ghost" onClick={discard}>
            <Trash2 size={15} /> Discard SMS
          </button>
        )}
      </div>
    </details>
  );
}
