import { describe, it, expect } from 'vitest';
import { parseBankSms, matchCard } from './bankSms';
import type { BankCard } from '../types';
describe('Bank alert import', () => {
  it('reads grouped amounts, masked numbers and date without choosing the balance', () => {
    expect(
      parseBankSms('Sampath Bank: Card **1234 spent LKR 1,250.00 at KEELLS on 12/03/2026. Avail Bal LKR 85,000.00'),
    ).toMatchObject({
      bank: 'Sampath Bank',
      last4: '1234',
      kind: 'expense',
      amount: '1250.00',
      merchant: 'KEELLS',
      category: 'Food',
      date: '2026-03-12',
    });
  });
  it('identifies ATM withdrawals and location', () =>
    expect(parseBankSms('HNB: Rs. 10,000 withdrawn at ATM KANDY on 02-Dec-26. Balance Rs. 84000')).toMatchObject({
      amount: '10000',
      kind: 'withdrawal',
      bank: 'Hatton National Bank',
      merchant: 'ATM KANDY',
      date: '2026-12-02',
    }));
  it('reads an explicit merchant and currency', () =>
    expect(parseBankSms('COMBANK POS purchase USD10.50 Merchant:NETFLIX, 2026-02-20')).toMatchObject({
      merchant: 'NETFLIX',
      currency: 'USD',
      amount: '10.50',
      category: 'Entertainment',
      date: '2026-02-20',
    }));
  it('allows correction without inventing missing details', () =>
    expect(parseBankSms('Debited LKR 120 on 31/02/2026')).toMatchObject({
      date: '',
      bank: '',
      merchant: '',
      last4: '',
    }));
  it('ignores balance amounts', () =>
    expect(parseBankSms('BOC purchase at CAFE. Available balance Rs. 2300')?.amount).toBe(''));
  it.each([
    'OTP',
    'declined',
    'failed',
    'not credited',
    'refund',
    'reversed',
    'pending',
    'not debited',
    'verification code',
    'PIN',
  ])('rejects %s alerts', (word) => expect(parseBankSms(word + ' payment LKR 100 at SHOP')).toBeNull());
  it('declines multiple transactions', () =>
    expect(parseBankSms('Paid LKR 50 at Cafe. Paid LKR 200 at Shop')).toBeNull());
  it('ignores time before merchant', () =>
    expect(parseBankSms('Card ending 6789 spent LKR350 at 15:45 PM at PICKME on 14/02/26')).toMatchObject({
      amount: '350',
      merchant: 'PICKME',
      last4: '6789',
      category: 'Transport',
    }));
  it('does not infer an amount from a promotional SMS', () =>
    expect(parseBankSms('Save with HNB this weekend')).toBeNull());
  it('ignores unrecognized text', () => expect(parseBankSms('Hello')).toBeNull());
  it('requires a unique eligible card', () => {
    const card: BankCard = {
      id: 'a',
      cardName: 'Daily',
      bankName: 'HNB',
      cardType: 'Debit',
      currentBalance: 500,
      cardNumber: '**** 1234',
    };
    const other = { ...card, id: 'b', cardNumber: '**** 9900' };
    expect(matchCard([card, other], 'Hatton National Bank', '1234')).toBe('a');
    expect(matchCard([card, other], 'HNB', '')).toBe('');
    expect(matchCard([card], 'BOC', '1234')).toBe('');
    expect(matchCard([{ ...card, isFrozen: true }], 'HNB', '1234')).toBe('');
    expect(matchCard([{ ...card, isCanceled: true }], 'HNB', '1234')).toBe('');
    expect(matchCard([card], '', '')).toBe('');
  });
});

it.each([
  ['HNB credited LKR 1,200 from Alex on 01/04/2026', 'in', '', 'Alex'],
  ['HNB sent LKR 500 to Chris on 01/04/2026', 'out', '', 'Chris'],
  ['BOC salary credited Rs. 12000', 'in', 'income', ''],
  ['HNB received LKR 200 from Alex', 'in', '', 'Alex'],
  ['HNB debited LKR 500', 'out', '', ''],
  ['LKR 500 cash deposit', 'in', '', ''],
  ['LKR 500 transfer', '', '', ''],
])('separates direction from purpose for %s', (message, direction, kind, merchant) => {
  expect(parseBankSms(message)).toMatchObject({ direction, kind, merchant });
});
