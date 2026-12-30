import React, { useState, useEffect } from 'react';
import { motion } from 'motion/react';
import type { Transaction, CashAccount, BankCard, TransactionUpdate } from '../types';
import { X, Save, Trash2, Edit3 } from 'lucide-react';
import { useNotifications } from '../context/NotificationContext';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { CategoryChip } from './ui/CategoryChip';
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES } from '../utils';

interface TransactionEditModalProps {
  transaction: Transaction | null;
  cashAccounts: CashAccount[];
  cards: BankCard[];
  onClose: () => void;
  onSave: (txId: string, newData: TransactionUpdate) => void;
  onDelete: (txId: string) => void;
  currency: string;
}

export default function TransactionEditModal({
  transaction,
  cashAccounts,
  cards,
  onClose,
  onSave,
  onDelete,
  currency,
}: TransactionEditModalProps) {
  const { showToast } = useNotifications();
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState<number | ''>('');
  const [date, setDate] = useState('');
  const [category, setCategory] = useState('');
  const [accountId, setAccountId] = useState('');
  const [accountType, setAccountType] = useState<'cash' | 'card'>('cash');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);

  const titleInputRef = React.useRef<HTMLInputElement>(null);
  const amountInputRef = React.useRef<HTMLInputElement>(null);
  const dateInputRef = React.useRef<HTMLInputElement>(null);
  const editDialogRef = useFocusTrap<HTMLDivElement>(true, onClose);

  useEffect(() => {
    if (transaction) {
      setTitle(transaction.title);
      setAmount(transaction.type === 'transfer' ? Math.abs(transaction.amount) : transaction.amount);
      setDate(transaction.date);
      setCategory(transaction.category);
      setAccountId(transaction.accountId || '');
      setAccountType(transaction.accountType || 'cash');
      setErrors({});
      setSubmitted(false);
    }
  }, [transaction]);

  if (!transaction) return null;

  const validateTxForm = (t: string, amt: number | '', dt: string, sub: boolean) => {
    const errs: Record<string, string> = {};
    if (sub || t) {
      if (!t.trim()) {
        errs.title = 'Title or details are required';
      } else if (t.trim().length < 3) {
        errs.title = 'Title must be at least 3 characters long';
      } else if (/[<>{}]/.test(t)) {
        errs.title = 'Special character inputs are forbidden';
      }
    }
    if (sub || amt !== '') {
      if (amt === '') {
        errs.amount = 'Amount is required';
      } else {
        const num = Number(amt);
        if (isNaN(num)) {
          errs.amount = 'Must enter a valid value';
        } else if (num <= 0) {
          errs.amount = 'Amount must be a positive scale';
        }
      }
    }
    if (sub || dt) {
      if (!dt) {
        errs.date = 'Selected date is required';
      }
    }
    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    const isValid = validateTxForm(title, amount, date, true);
    if (!isValid) {
      if (!title.trim()) {
        titleInputRef.current?.focus();
      } else if (amount === '' || Number(amount) <= 0) {
        amountInputRef.current?.focus();
      } else {
        dateInputRef.current?.focus();
      }
      return;
    }
    setIsProcessing(true);
    try {
      onSave(transaction.id, {
        title: title.trim(),
        amount: Number(amount),
        date,
        category,
        accountId,
        accountType,
      });
      showToast('success', 'Transaction updated successfully!');
      onClose();
    } catch {
      showToast('error', 'Failed to update transaction.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDelete = () => {
    setIsProcessing(true);
    try {
      onDelete(transaction.id);
      showToast('info', 'Transaction deleted.');
      onClose();
    } catch {
      showToast('error', 'Failed to delete transaction.');
      setIsProcessing(false);
    }
  };

  return (
    <div
      ref={editDialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Edit transaction"
      className="fixed inset-0 z-[200] flex items-end md:items-center justify-center p-0 md:p-4"
    >
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.18 }}
        onClick={onClose}
        className="fixed inset-0 bg-black/60 backdrop-blur-sm"
      />
      <motion.div
        initial={{ y: '100%', opacity: 0.6 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ type: 'spring', damping: 26, stiffness: 240 }}
        className="relative z-10 w-full md:max-w-sm max-h-[92dvh] overflow-y-auto bg-[var(--surface)] border-t md:border border-[var(--line)] rounded-t-[var(--r-lg)] md:rounded-[var(--r-lg)] p-6 md:p-8 shadow-[var(--shadow-float)]"
        id="edit-transaction-modal-container"
      >
        <div className="w-10 h-1 bg-[var(--line-strong)] rounded-full mx-auto mb-4 md:hidden" />
        <div className="flex justify-between items-center mb-6">
          <div>
            <span className="eyebrow bg-[var(--surface-2)] px-2 py-0.5 rounded-full border border-[var(--line)]">
              Audit Editor
            </span>
            <h3 className="text-xs font-black text-[var(--ink)] mt-1.5 flex items-center gap-1.5 leading-none mono uppercase tracking-wider">
              <Edit3 size={14} className="text-[var(--ink-2)]" />
              Adjust Transaction Ledger
            </h3>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 hover:bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)] rounded-full transition-colors cursor-pointer border border-transparent hover:border-[var(--line)]"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {transaction.type === 'transfer' && (
            <p className="text-sm text-[var(--ink-2)]">
              Deleting this transfer reverses both wallet entries and any linked transfer fee. To change the amount or
              accounts, delete it and record a new transfer.
            </p>
          )}
          <div>
            <label className="eyebrow block mb-1.5">Title / description</label>
            <input
              ref={titleInputRef}
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                validateTxForm(e.target.value, amount, date, submitted);
              }}
              placeholder="e.g. Groceries"
              className={`input ${errors.title ? '!border-[var(--danger)] focus:!border-[var(--danger)]' : title && !errors.title ? '!border-emerald-500/50' : ''}`}
            />
            {errors.title && (
              <span className="text-[var(--danger)] mono text-[10px] pl-1 mt-1.5 block">{errors.title}</span>
            )}
          </div>

          <div>
            <label className="eyebrow block mb-1.5">Amount ({currency})</label>
            <div
              className={`flex items-center gap-2 rounded-[var(--r-md)] border bg-[var(--surface-2)] px-4 py-2.5 transition-colors ${errors.amount ? 'border-[var(--danger)]' : amount !== '' && !errors.amount ? 'border-emerald-500/50' : 'border-[var(--line)]'}`}
            >
              <span className="mono text-[15px] font-bold text-[var(--ink-3)] shrink-0">{currency}</span>
              <input
                ref={amountInputRef}
                readOnly={transaction.type === 'transfer'}
                type="number"
                inputMode="decimal"
                step="0.01"
                value={amount}
                onChange={(e) => {
                  const val = e.target.value === '' ? '' : Number(e.target.value);
                  setAmount(val);
                  validateTxForm(title, val, date, submitted);
                }}
                placeholder="0.00"
                className="w-full bg-transparent outline-none mono font-bold text-[28px] tabular-nums text-[var(--ink)] placeholder:text-[var(--ink-3)]/50 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
            </div>
            {errors.amount && (
              <span className="text-[var(--danger)] mono text-[10px] pl-1 mt-1.5 block">{errors.amount}</span>
            )}
          </div>

          <div>
            <label className="eyebrow block mb-1.5">Calendar Date</label>
            <input
              ref={dateInputRef}
              type="date"
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                validateTxForm(title, amount, e.target.value, submitted);
              }}
              className="input"
            />
            {errors.date && (
              <span className="text-[var(--danger)] mono text-[10px] pl-1 mt-1.5 block">{errors.date}</span>
            )}
          </div>

          <div>
            <label className="eyebrow block mb-1.5">Categorization Tag</label>
            <div className="flex flex-wrap gap-2 mb-2">
              {[...new Set([category, ...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES].filter(Boolean))]
                .slice(0, 12)
                .map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategory(cat)}
                    aria-pressed={category === cat}
                    className={`pill pressable !py-1.5 !text-[11px] flex items-center gap-1.5 ${
                      category === cat
                        ? 'pill-active'
                        : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)] hover:border-[var(--line-strong)]'
                    }`}
                  >
                    <CategoryChip category={cat} size="xs" />
                    {cat}
                  </button>
                ))}
            </div>
            <input
              type="text"
              required
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Custom tag"
              className="input font-bold"
            />
          </div>

          <div>
            <label className="eyebrow block mb-1.5">Account Source</label>
            <select
              disabled={transaction.type === 'transfer'}
              value={`${accountId}:${accountType}`}
              onChange={(e) => {
                const [id, type] = e.target.value.split(':');
                setAccountId(id);
                setAccountType(type as 'cash' | 'card');
              }}
              required
              className="input cursor-pointer font-semibold"
            >
              <option value="" disabled>
                Select Account
              </option>
              <optgroup label="Wallets / Cash">
                {cashAccounts.map((c) => (
                  <option key={c.id} value={`${c.id}:cash`}>
                    Cash: {c.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Bank Cards">
                {cards
                  .filter((c) => !c.isCanceled)
                  .map((card) => (
                    <option key={card.id} value={`${card.id}:card`}>
                      Card: {card.bankName} - {card.cardName}
                    </option>
                  ))}
              </optgroup>
            </select>
          </div>

          <div className="flex gap-3 pt-5 mt-5">
            <div className="ledger-rule absolute left-0 right-0" />
          </div>
          <div className="flex gap-3 pt-2">
            {showDeleteConfirm ? (
              <div className="flex-1 flex gap-2">
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(false)}
                  disabled={isProcessing}
                  className="btn-ghost flex-1 h-12 text-[9.5px] uppercase mono font-black disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    handleDelete();
                  }}
                  disabled={isProcessing}
                  className="flex-1 h-12 bg-[var(--danger)] hover:brightness-95 text-white mono font-black text-[9.5px] uppercase rounded-full transition-all shadow-sm cursor-pointer disabled:opacity-50"
                >
                  {isProcessing ? 'Removing...' : 'Confirm Delete'}
                </button>
              </div>
            ) : (
              <div className="flex-1 flex gap-3">
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setShowDeleteConfirm(true);
                  }}
                  className="flex-1 h-12 bg-[var(--danger-bg)] hover:bg-[var(--danger)]/15 text-[var(--danger)] mono font-black text-[9.5px] uppercase rounded-full transition-all border border-[var(--danger)]/20 flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Trash2 size={12} /> Delete
                </button>
                <button
                  type="submit"
                  disabled={isProcessing}
                  className="btn-primary flex-[1.5] h-12 text-[9.5px] mono uppercase flex items-center justify-center gap-1.5 disabled:opacity-55"
                >
                  {isProcessing ? (
                    'Saving...'
                  ) : (
                    <>
                      <Save size={12} /> Save Entries
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </form>
      </motion.div>
    </div>
  );
}
