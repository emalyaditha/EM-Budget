import { describe, expect, it, beforeEach, vi } from 'vitest';
import { createDefaultAppState } from '../initialData';
import { reconcileOpeningLoans } from './SyncReview';
import type { LoanGiven } from '../types';

const email = 'sync@example.com';
const opening: LoanGiven = {
  id: 'a',
  borrowerName: 'Sample',
  dateGiven: '2026-01-01',
  status: 'Active',
  totalAmount: 500,
  remainingAmount: 500,
  settlements: [],
  notes: '',
  sourceAccountType: 'opening',
  sourceAccountName: 'Opening',
  sourceAccountId: '',
};
function state(loansGiven: LoanGiven[]) {
  const ledger = createDefaultAppState();
  ledger.userProfile = { ...ledger.userProfile, email };
  return { ...ledger, loansGiven };
}
describe('opening loan recovery', () => {
  const local = state([opening]);
  const remote = { ...opening, id: 'b' };
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null });
  });
  it('keeps one equivalent opening and the other cloud loan', () => {
    const cloud = state([remote, { ...opening, id: 'c', borrowerName: 'Other' }]);
    expect(reconcileOpeningLoans(local, cloud, email)?.loansGiven).toEqual(cloud.loansGiven);
  });
  it('honours pending deletions', () => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ [email]: ['b'] }) });
    expect(reconcileOpeningLoans(local, state([remote]), email)).toBeUndefined();
  });
  it.each([
    { totalAmount: 900 },
    { notes: 'changed' },
    { dateGiven: '2026-02-01' },
    { settlements: [{ id: 'payment' }] },
    { sourceAccountType: 'card' },
  ])('keeps mismatches for review %o', (delta) => {
    expect(reconcileOpeningLoans(local, state([{ ...remote, ...delta } as LoanGiven]), email)).toBeUndefined();
  });
  it('rejects ambiguous matches and unrelated edits', () => {
    expect(reconcileOpeningLoans(local, state([remote, { ...remote, id: 'c' }]), email)).toBeUndefined();
    expect(reconcileOpeningLoans(local, { ...state([remote]), currency: 'EUR' }, email)).toBeUndefined();
  });
});
