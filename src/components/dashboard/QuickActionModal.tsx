import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { X, Sparkles } from 'lucide-react';
import type { AppState, CategoryIncome, CategoryExpense } from '../../types';
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, todayLocal } from '../../utils';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { formatMoney } from '../../lib/money';

interface QuickActionModalProps {
  isOpen: boolean;
  onCreateWallet?: () => void;
  onClose: () => void;
  state: AppState;
  initialWallet?: string;
  initialType?: 'expense' | 'income';
  onAddIncome?: (
    amount: number,
    date: string,
    source: string,
    category: CategoryIncome,
    targetAccountId: string,
    targetType: 'cash' | 'card',
  ) => boolean | void;
  onAddExpense?: (
    title: string,
    description: string,
    amount: number,
    date: string,
    category: CategoryExpense,
    paymentMethodId: string,
    paymentMethodType: 'cash' | 'card',
    bankCharge?: number,
  ) => boolean | void;
}

export function QuickActionModal({
  isOpen,
  onClose,
  state,
  onCreateWallet,
  initialWallet = 'all',
  initialType = 'expense',
  onAddIncome,
  onAddExpense,
}: QuickActionModalProps) {
  const [txType, setTxType] = useState<'expense' | 'income'>(initialType);
  const [txTitle, setTxTitle] = useState('');
  const [txAmount, setTxAmount] = useState('');
  const [txCategory, setTxCategory] = useState('Utilities');
  const [txAccountId, setTxAccountId] = useState('');
  const [txDate, setTxDate] = useState(todayLocal());
  const quickDialogRef = useFocusTrap<HTMLDivElement>(isOpen, onClose);

  useEffect(() => {
    if (isOpen) setTxType(initialType);
  }, [initialType, isOpen]);

  useEffect(() => {
    setTxCategory(txType === 'expense' ? 'Utilities' : 'Salary');
  }, [txType]);

  useEffect(() => {
    if (isOpen) {
      if (initialWallet !== 'all') {
        const valid =
          state.cashAccounts.some((c) => 'cash-' + c.id === initialWallet) ||
          state.cards.some(
            (c) => 'card-' + c.id === initialWallet && c.cardType === 'Debit' && !c.isFrozen && !c.isCanceled,
          );
        setTxAccountId(valid ? initialWallet : '');
      } else if (state.cashAccounts.length > 0) {
        setTxAccountId(`cash-${state.cashAccounts[0].id}`);
      } else {
        const card = state.cards.find((c) => c.cardType === 'Debit' && !c.isCanceled && !c.isFrozen);
        setTxAccountId(card ? 'card-' + card.id : '');
      }
    }
  }, [isOpen, initialWallet, state.cashAccounts, state.cards]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const amountNum = parseFloat(txAmount);
    if (!txTitle || isNaN(amountNum) || amountNum <= 0 || !txAccountId) {
      return;
    }

    const typePrefix = txAccountId.split('-')[0];
    const rawId = txAccountId.split('-').slice(1).join('-');
    const accountType: 'cash' | 'card' = typePrefix === 'cash' ? 'cash' : 'card';

    if (txType === 'income' && onAddIncome) {
      if (onAddIncome(amountNum, txDate, txTitle, txCategory as CategoryIncome, rawId, accountType) === false) return;
    } else if (txType === 'expense' && onAddExpense) {
      const saved = onAddExpense(
        txTitle,
        'Quick Dashboard Expense Entry',
        amountNum,
        txDate,
        txCategory as CategoryExpense,
        rawId,
        accountType,
        0,
      );
      if (saved === false) return;
    }

    setTxTitle('');
    setTxAmount('');
    onClose();
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center p-0 md:p-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
          />

          <motion.div
            ref={quickDialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Quick register"
            initial={{ y: 24, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 16, opacity: 0 }}
            transition={{ type: 'spring', damping: 25, stiffness: 220 }}
            className="relative w-full md:max-w-md bg-[var(--surface)] border-t md:border border-[var(--line)] rounded-t-[24px] md:rounded-[16px] p-6 text-left z-10 flex flex-col max-h-[90vh] overflow-y-auto card"
          >
            <div className="flex justify-between items-center pb-4 border-b border-[var(--line)]">
              <div className="space-y-1">
                <h4 className="text-sm font-semibold tracking-tight text-[var(--ink)]">New transaction</h4>
              </div>
              <button
                aria-label="Close transaction"
                onClick={onClose}
                className="w-8 h-8 rounded-full border border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)] hover:border-[var(--line-strong)] transition-colors flex items-center justify-center"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex bg-[var(--surface-2)] p-1 rounded-xl border border-[var(--line)] my-5 relative">
              <button
                type="button"
                onClick={() => setTxType('expense')}
                className={`flex-1 py-2 rounded-lg text-xs font-bold transition-all z-10 ${
                  txType === 'expense'
                    ? 'bg-[var(--surface)] text-[var(--danger)] shadow-sm border border-[var(--line)]'
                    : 'text-[var(--ink-2)]'
                }`}
              >
                Expense
              </button>
              <button
                type="button"
                onClick={() => setTxType('income')}
                className={`flex-1 py-2 rounded-lg text-xs font-bold transition-all z-10 ${
                  txType === 'income'
                    ? 'bg-[var(--surface)] text-[var(--success)] shadow-sm border border-[var(--line)]'
                    : 'text-[var(--ink-2)]'
                }`}
              >
                Income
              </button>
            </div>

            {onCreateWallet && !state.cashAccounts.length && !state.cards.length ? (
              <div className="first-wallet">
                <p>Add a wallet or card to record your first transaction.</p>
                <button className="btn-primary" onClick={onCreateWallet}>
                  Set up a wallet
                </button>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="quick-fields">
                <div className="bg-[var(--surface-2)] border border-[var(--line)] p-4 rounded-xl space-y-2.5 relative overflow-hidden">
                  <div className="absolute right-2 top-2">
                    <Sparkles size={14} className="text-[var(--ink-2)] opacity-40 animate-pulse" />
                  </div>
                  <span className="eyebrow block">Preview</span>
                  <div className="flex justify-between items-baseline">
                    <span className="text-xs font-bold text-[var(--ink)] truncate max-w-[200px]">
                      {txTitle || 'New transaction'}
                    </span>
                    <span
                      className={`text-sm font-black mono ${txType === 'expense' ? 'text-[var(--danger)]' : 'text-[var(--success)]'}`}
                    >
                      {formatMoney(state.currency, parseFloat(txAmount || '0'))}
                    </span>
                  </div>
                  <div className="flex justify-between text-[9px] mono text-[var(--ink-3)] border-t border-[var(--line)] pt-2">
                    <span>Category: {txCategory}</span>
                    <span>Date: {txDate}</span>
                  </div>
                </div>

                <div className="space-y-1 text-left">
                  <label htmlFor="entry-description" className="eyebrow">
                    Description
                  </label>
                  <input
                    id="entry-description"
                    type="text"
                    required
                    placeholder="e.g. Weekly groceries"
                    value={txTitle}
                    onChange={(e) => setTxTitle(e.target.value)}
                    className="input"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1 text-left">
                    <label htmlFor="entry-amount" className="eyebrow">
                      Amount ({state.currency})
                    </label>
                    <input
                      id="entry-amount"
                      type="number"
                      required
                      min="0.01"
                      step="any"
                      placeholder="0.00"
                      value={txAmount}
                      onChange={(e) => setTxAmount(e.target.value)}
                      className="input mono"
                    />
                  </div>

                  <div className="space-y-1 text-left">
                    <label htmlFor="entry-category" className="eyebrow">
                      Category
                    </label>
                    <select
                      id="entry-category"
                      value={txCategory}
                      onChange={(e) => setTxCategory(e.target.value)}
                      className="input cursor-pointer"
                    >
                      {txType === 'expense'
                        ? EXPENSE_CATEGORIES.map((cat) => (
                            <option key={cat} value={cat}>
                              {cat}
                            </option>
                          ))
                        : INCOME_CATEGORIES.map((cat) => (
                            <option key={cat} value={cat}>
                              {cat}
                            </option>
                          ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1 text-left">
                    <label htmlFor="entry-account" className="eyebrow">
                      Wallet or card
                    </label>
                    <select
                      id="entry-account"
                      value={txAccountId}
                      onChange={(e) => setTxAccountId(e.target.value)}
                      className="input cursor-pointer"
                    >
                      <optgroup label="Cash Accounts">
                        {state.cashAccounts.map((c) => (
                          <option key={c.id} value={`cash-${c.id}`}>
                            {c.name} ({state.currency}
                            {c.balance.toLocaleString()})
                          </option>
                        ))}
                      </optgroup>
                      <optgroup label="Bank/Debit Cards">
                        {state.cards
                          .filter((c) => c.cardType === 'Debit' && !c.isCanceled && !c.isFrozen)
                          .map((c) => (
                            <option key={c.id} value={`card-${c.id}`}>
                              {c.cardName} ({state.currency}
                              {c.currentBalance.toLocaleString()})
                            </option>
                          ))}
                      </optgroup>
                    </select>
                  </div>

                  <div className="space-y-1 text-left">
                    <label htmlFor="entry-date" className="eyebrow">
                      Date
                    </label>
                    <input
                      id="entry-date"
                      type="date"
                      required
                      value={txDate}
                      onChange={(e) => setTxDate(e.target.value)}
                      className="input mono cursor-pointer"
                    />
                  </div>
                </div>

                <div className="ledger-rule" />
                <div className="pt-4">
                  <motion.button
                    whileHover={{ y: -0.5 }}
                    whileTap={{ scale: 0.99 }}
                    type="submit"
                    className="btn-primary w-full text-center justify-center"
                  >
                    {txType === 'expense' ? 'Save expense' : 'Save income'}
                  </motion.button>
                </div>
              </form>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
