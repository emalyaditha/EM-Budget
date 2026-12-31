import { describe, it, expect } from 'vitest';
import { createDefaultAppState } from '../initialData';
import type { AppState, LoanGiven } from '../types';
import { mergeIndependent } from './mergeIndependent';
const base = createDefaultAppState();
base.cashAccounts = [{ id: 'wallet', name: 'Wallet', balance: 1000 }];
const email = base.userProfile.email;
function opening(id: string, amount: number): LoanGiven {
  return {
    id,
    borrowerName: id,
    totalAmount: amount,
    remainingAmount: amount,
    sourceAccountType: 'opening',
    sourceAccountId: '',
    sourceAccountName: 'Opening',
    status: 'Active',
    dateGiven: '2026-01-01',
    settlements: [],
    notes: '',
  };
}
function spend(id: string, amount: number): AppState {
  return {
    ...base,
    cashAccounts: [{ ...base.cashAccounts[0], balance: 1000 - amount }],
    expenses: [
      {
        id,
        amount,
        date: '2026-01-01',
        title: id,
        description: '',
        category: 'Food',
        paymentMethodType: 'cash',
        paymentMethodId: 'wallet',
      },
    ],
    transactions: [
      {
        id: 'tx-' + id,
        amount,
        date: '2026-01-01',
        type: 'expense',
        category: 'Food',
        title: id,
        accountType: 'cash',
        accountId: 'wallet',
        referenceId: id,
      },
    ],
  };
}
describe('three-way reconciliation', () => {
  it('preserves independent opening entries without changing cash', () => {
    const phone = { ...base, loansGiven: [opening('One', 500)] };
    const cloud = { ...base, loansGiven: [opening('Two', 700)] };
    const result = mergeIndependent(base, phone, cloud, email);
    expect(result?.loansGiven).toHaveLength(2);
    expect(result?.cashAccounts).toEqual(base.cashAccounts);
  });
  it('takes a one-sided replacement and a separate local spend', () => {
    const before = { ...base, loansGiven: [opening('One', 500)] };
    const phone = { ...spend('lunch', 25), loansGiven: before.loansGiven };
    const cloud = { ...base, loansGiven: [{ ...opening('One', 300), id: 'replacement' }, opening('Two', 200)] };
    const result = mergeIndependent(before, phone, cloud, email);
    expect(result?.loansGiven).toEqual(cloud.loansGiven);
    expect(result?.cashAccounts[0].balance).toBe(975);
  });
  it('does not duplicate a borrower with conflicting amounts or resurrect deleted loans', () => {
    const before = { ...base, loansGiven: [opening('One', 500)] };
    const cloud = { ...base, loansGiven: [{ ...opening('One', 300), id: 'replacement' }] };
    expect(mergeIndependent(before, { ...base, loansGiven: [opening('One', 400)] }, cloud, email)).toBeUndefined();
    expect(mergeIndependent(before, base, cloud, email)).toBeUndefined();
    expect(
      mergeIndependent(before, base, { ...spend('taxi', 5), loansGiven: before.loansGiven }, email)?.loansGiven,
    ).toEqual([]);
  });
  it('combines independently linked payments including cents once', () => {
    const result = mergeIndependent(base, spend('tea', 10.25), spend('coffee', 11.5), email);
    expect(result?.cashAccounts[0].balance).toBe(978.25);
    expect(result?.transactions).toHaveLength(2);
    expect(result?.expenses).toHaveLength(2);
  });
  it('rejects possible duplicates, balance drift, missing links, other owners and wipes', () => {
    const local = spend('tea', 10);
    const cloud = spend('coffee', 15);
    for (const other of [
      spend('tea', 15),
      spend('duplicate', 10),
      { ...cloud, cashAccounts: base.cashAccounts },
      { ...cloud, expenses: [] },
      { ...cloud, userProfile: { name: 'other', email: 'other@example.com' } },
      createDefaultAppState(),
    ]) {
      expect(mergeIndependent(base, local, other, email)).toBeUndefined();
    }
  });
});
