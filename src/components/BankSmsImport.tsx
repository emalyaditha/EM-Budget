import { useState, useRef } from 'react';
import { MessageSquareText, Trash2 } from 'lucide-react';
import type { BankCard, CashAccount, Transaction, CategoryExpense } from '../types';
import { matchCard, parseBankSms } from '../lib/bankSms';
import { EXPENSE_CATEGORIES, todayLocal } from '../utils';
import { useNotifications } from '../context/NotificationContext';
import { toMinorUnits } from '../lib/money';

export interface SmsProps {
  cards: BankCard[];
  cashAccounts: CashAccount[];
  currency: string;
  transactions: Transaction[];
  onWithdraw: (card: string, wallet: string, amount: number, note: string, date: string) => boolean;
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
type Draft = NonNullable<ReturnType<typeof parseBankSms>> & { card: string; wallet: string; assumedDate: boolean };
export default function BankSmsImport({
  cards,
  cashAccounts,
  currency,
  transactions,
  onWithdraw,
  onAddExpense,
}: SmsProps) {
  const { showToast } = useNotifications();
  const [sms, setSms] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const panel = useRef<HTMLDetailsElement>(null);
  const active = cards.filter((c) => !c.isCanceled && !c.isFrozen);
  const card = active.find((c) => c.id === draft?.card);
  const withdrawal = draft?.kind === 'withdrawal';
  const amount = Number(draft?.amount);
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
        (withdrawal ? t.type === 'transfer' && t.amount < 0 : t.type === 'expense') &&
        Math.abs(t.amount) === amount,
    );
  const available = card ? card.currentBalance + (card.cardType === 'Credit' ? (card.limit ?? 0) : 0) : 0;
  const short = card && Number.isFinite(amount) && toMinorUnits(amount) > toMinorUnits(available);
  function change(partial: Partial<Draft>) {
    if (draft) setDraft({ ...draft, ...partial });
    setConfirmed(false);
  }
  function read(value: string) {
    setSms(value);
    setConfirmed(false);
    const parsed = parseBankSms(value);
    const matched = parsed ? matchCard(cards, parsed.bank, parsed.last4) : '';
    setDraft(
      parsed
        ? {
            ...parsed,
            date: parsed.date || todayLocal(),
            card: matched,
            bank: parsed.bank || cards.find((c) => c.id === matched)?.bankName || '',
            assumedDate: !parsed.date,
            wallet: cashAccounts.length === 1 ? cashAccounts[0].id : '',
          }
        : null,
    );
  }
  function discard() {
    read('');
    if (panel.current) panel.current.open = false;
  }
  return (
    <details
      ref={panel}
      className="sms-disclosure"
      onToggle={(e) => {
        if (!e.currentTarget.open) read('');
      }}
    >
      <summary>
        <MessageSquareText className="inline mr-2" size={17} />
        Paste bank SMS
      </summary>
      <div className="space-y-3 text-sm">
        <p className="text-[var(--ink-2)]">
          Paste one completed payment or ATM alert. The message stays on this device. Never paste a PIN or one-time
          code.
        </p>
        <textarea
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
        {sms.trim() && !draft && (
          <p role="alert">No single completed debit detected. Check the message or enter the transaction manually.</p>
        )}
        {draft && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !card ||
                !draft.kind ||
                !draft.date ||
                !draft.amount ||
                !Number.isFinite(amount) ||
                amount <= 0 ||
                short ||
                mismatch ||
                (duplicate && !confirmed)
              )
                return;
              const merchant = draft.merchant.trim();
              const bank = draft.bank.trim() || card.bankName;
              const saved = withdrawal
                ? onWithdraw(
                    card.id,
                    draft.wallet,
                    amount,
                    ['ATM withdrawal', bank, merchant].filter(Boolean).join(' - '),
                    draft.date,
                  )
                : onAddExpense(merchant, bank, amount, draft.date, draft.category, card.id, 'card');
              if (saved) {
                showToast('success', withdrawal ? 'Cash moved to wallet.' : 'Expense saved.');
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
              Transaction type
              <select required className="input" value={draft.kind} onChange={(e) => change({ kind: e.target.value })}>
                <option value="">Choose type</option>
                <option value="expense">Expense</option>
                <option value="withdrawal">ATM withdrawal</option>
              </select>
            </label>
            <label className="block">
              {withdrawal ? 'ATM location (optional)' : 'Merchant'}
              <input
                className="input"
                required={!withdrawal}
                minLength={withdrawal ? 0 : 3}
                maxLength={65}
                value={draft.merchant}
                onChange={(e) => change({ merchant: e.target.value })}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                Amount ({draft.currency || unit})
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
            {draft.assumedDate && (
              <p className="text-[var(--ink-2)]">Date not detected. Check today’s date before saving.</p>
            )}
            {mismatch && (
              <p role="alert">
                This alert uses {draft.currency}. Enter its converted {unit} value manually in Outflow.
              </p>
            )}
            <label className="block">
              Source card {draft.last4 && 'ending ' + draft.last4}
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
            {withdrawal ? (
              <>
                <label className="block">
                  Cash wallet
                  <select
                    className="input"
                    required
                    value={draft.wallet}
                    onChange={(e) => change({ wallet: e.target.value })}
                  >
                    <option value="">Choose wallet</option>
                    {cashAccounts.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p>
                  {cashAccounts.length
                    ? 'Transfers cash to this wallet without counting it as spending.'
                    : 'Add a cash wallet in Wallets to record a withdrawal.'}
                </p>
              </>
            ) : (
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
                !!mismatch ||
                (!!duplicate && !confirmed) ||
                (withdrawal && !draft.wallet)
              }
            >
              {withdrawal ? 'Save withdrawal' : 'Save expense'}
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
