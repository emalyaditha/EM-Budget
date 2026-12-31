import { test, expect } from '@playwright/test';
import { createDefaultAppState } from '../src/initialData';
import type { AppState } from '../src/types';
test('review SMS, prevent duplicate saves, move ATM cash and discard privately', async ({ page }) => {
  const ledger = createDefaultAppState();
  ledger.cards = [
    {
      id: 'sample-card',
      cardName: 'Daily',
      bankName: 'HNB',
      cardNumber: '**** 1234',
      cardType: 'Debit',
      currentBalance: 10000,
    },
  ];
  ledger.cashAccounts = [{ id: 'sample-cash', name: 'Pocket', balance: 25 }];
  await page.addInitScript((state) => {
    localStorage.setItem('cashflow_manager_state_v1', JSON.stringify(state));
    localStorage.setItem('cashflow_manager_state_owner_v1', 'sms@example.com');
    localStorage.setItem('cashflow_manager_state_dirty_owner_v1', 'sms@example.com');
    localStorage.setItem('cashflow_supabase_url_v1', 'https://ledger.invalid');
    localStorage.setItem('cashflow_supabase_key_v1', 'mock');
    localStorage.setItem('cashflow_supabase_auto_sync_v1', 'false');
  }, ledger);
  await page.route('**/rest/v1/**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/**', (route) =>
    route.fulfill({
      json: route.request().url().endsWith('verify-session')
        ? { success: true, email: 'sms@example.com', token: 'mock' }
        : { success: false },
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Transactions', exact: true }).click();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('cashflow_manager_state_v1')!) as AppState);
  const panel = page.locator('.sms-disclosure');
  const open = () => panel.locator('summary').click();
  const input = panel.getByLabel('Bank SMS', { exact: true });
  await open();
  const message = 'HNB: Card **1234 spent LKR 1,250.50 at KEELLS on 12/03/2026. Ref secret-987654';
  await input.fill(message);
  await expect(panel.getByLabel('Merchant')).toHaveValue('KEELLS');
  await expect(panel.getByLabel('Category')).toHaveValue('Food');
  await expect(panel.getByLabel(/Source card/)).toHaveValue('sample-card');
  expect((await stored()).transactions).toHaveLength(0);
  await panel.getByRole('button', { name: 'Save expense' }).click();
  await expect.poll(async () => (await stored()).cards[0].currentBalance).toBe(8749.5);
  expect(JSON.stringify(await stored())).not.toContain('secret-987654');
  await open();
  await input.fill(message);
  await expect(panel.getByRole('button', { name: 'Save expense' })).toBeDisabled();
  await input.fill('HNB: Card **1234 ATM withdrawal Rs. 5,000 at ATM COLOMBO');
  await expect(panel.getByLabel('Transaction type')).toHaveValue('withdrawal');
  await panel.getByRole('button', { name: 'Save withdrawal' }).click();
  await expect.poll(async () => (await stored()).cashAccounts[0].balance).toBe(5025);
  const after = await stored();
  expect(after.cards[0].currentBalance).toBe(3749.5);
  expect(after.expenses).toHaveLength(1);
  expect(after.transactions.filter((t) => t.type === 'transfer')).toHaveLength(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  await input.fill('HNB: Card **1234 payment USD 30 at NETFLIX');
  await expect(panel.getByRole('button', { name: 'Save expense' })).toBeDisabled();
  await input.fill('OTP 123456 payment Rs. 20');
  await expect(panel.getByRole('alert')).toBeVisible();
  await panel.getByText('Discard SMS').click();
  await open();
  await expect(input).toHaveValue('');
  expect((await stored()).transactions).toHaveLength(3);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.getByRole('button', { name: 'Overview', exact: true }).click();
  await page
    .getByText(/Transfer to Pocket/)
    .first()
    .click();
  const editor = page.getByRole('dialog', { name: 'Edit transaction' });
  await editor.getByRole('button', { name: 'Delete', exact: true }).click();
  await editor.getByRole('button', { name: 'Confirm Delete' }).click();
  await expect.poll(async () => (await stored()).cashAccounts[0].balance).toBe(25);
  expect((await stored()).cards[0].currentBalance).toBe(8749.5);
  expect((await stored()).transactions.some((t) => t.type === 'transfer')).toBe(false);
  await page.getByRole('button', { name: 'Transactions', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  const atm =
    'LKR 1,005.00 debited from AC **1234 via ATM at SAMPLE BRANCH CASH SET\n31/12/2026 14:14:30\nTo Inq Call 0110000000\nGet protected -Do not Share OTP';
  await input.fill(atm);
  const fee = panel.getByLabel(/Bank fee included/);
  const saveAtm = panel.getByRole('button', { name: 'Save withdrawal' });
  await expect(fee).toHaveValue('5.00');
  await expect(panel.getByText('LKR 1,000.00')).toBeVisible();
  await fee.fill('1005');
  await expect(saveAtm).toBeDisabled();
  await fee.fill('0');
  await expect(panel.getByText('LKR 1,005.00', { exact: true })).toBeVisible();
  await fee.fill('5');
  await saveAtm.click();
  await expect.poll(async () => (await stored()).cards[0].currentBalance).toBe(7744.5);
  const posted = await stored();
  expect(posted.cashAccounts[0].balance).toBe(1025);
  expect(posted.transactions.filter((t) => t.category === 'Transfer Fee').map((t) => t.amount)).toEqual([5]);
  await open();
  await input.fill(atm);
  await expect(panel.getByRole('checkbox')).toBeVisible();
  await expect(saveAtm).toBeDisabled();
});

test('SMS loans, repayments, own transfers and income stay separate', async ({ page }) => {
  const ledger = createDefaultAppState();
  ledger.cards = [
    {
      id: 'sample-card',
      cardName: 'Daily',
      bankName: 'HNB',
      cardNumber: '**** 1234',
      cardType: 'Debit',
      currentBalance: 10000,
    },
  ];
  ledger.cards.push({ ...ledger.cards[0], id: 'other', bankName: 'BOC', cardName: 'Savings', cardNumber: '**** 5678' });
  ledger.cashAccounts = [{ id: 'sample-cash', name: 'Pocket', balance: 25 }];
  await page.addInitScript((state) => {
    localStorage.setItem('cashflow_manager_state_v1', JSON.stringify(state));
    localStorage.setItem('cashflow_manager_state_owner_v1', 'sms@example.com');
    localStorage.setItem('cashflow_manager_state_dirty_owner_v1', 'sms@example.com');
    localStorage.setItem('cashflow_supabase_url_v1', 'https://ledger.invalid');
    localStorage.setItem('cashflow_supabase_key_v1', 'mock');
    localStorage.setItem('cashflow_supabase_auto_sync_v1', 'false');
  }, ledger);
  await page.route('**/rest/v1/**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/**', (route) =>
    route.fulfill({
      json: route.request().url().endsWith('verify-session')
        ? { success: true, email: 'sms@example.com', token: 'mock' }
        : { success: false },
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Transactions', exact: true }).click();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('cashflow_manager_state_v1')!) as AppState);
  const panel = page.locator('.sms-disclosure');
  const open = () => panel.locator('summary').click();
  const input = panel.getByLabel('Bank SMS', { exact: true });

  const paste = async (message: string) => {
    await open();
    await input.fill('HNB card **1234 ' + message + ' on 12/03/2026');
  };
  const purpose = panel.getByLabel('Transaction type');
  const save = async (name: string) => {
    await panel.getByRole('button', { name, exact: true }).click();
    await expect(input).toBeHidden();
  };
  await paste('sent LKR 2500 to Alex');
  await expect(purpose).toHaveValue('');
  await purpose.selectOption('lend');
  await expect(panel.getByLabel('Borrower')).toHaveValue('Alex');
  await save('Save loan');
  await expect.poll(async () => (await stored()).loansGiven[0]?.remainingAmount).toBe(2500);
  await paste('credited LKR 3000 from Alex');
  await expect(purpose).toHaveValue('');
  await panel.getByText(/Possible repayment/).click();
  await expect(panel.getByRole('button', { name: 'Save repayment' })).toBeDisabled();
  await panel.getByLabel(/Amount/).fill('1000');
  await save('Save repayment');
  await expect.poll(async () => (await stored()).loansGiven[0].remainingAmount).toBe(1500);
  await paste('credited LKR 800 from Jamie');
  await purpose.selectOption('borrow');
  await panel.getByLabel('Repayment due').fill('2027-03-15');
  await save('Save loan');
  await paste('sent LKR 250 to Jamie');
  await panel.getByText(/Possible repayment/).click();
  await save('Save repayment');
  await expect.poll(async () => (await stored()).debts[0].remainingAmount).toBe(550);
  await paste('debited LKR 500');
  await purpose.selectOption('transfer');
  await panel.getByLabel(/^To my account/).selectOption('card:other');
  await save('Save transfer');
  await open();
  await input.fill('BOC card **5678 credited LKR 500 on 12/03/2026');
  await purpose.selectOption('transfer');
  await expect(panel.getByRole('checkbox')).toBeVisible();
  await panel.getByText('Discard SMS').click();
  const after = await stored();
  expect(after.incomes).toHaveLength(0);
  expect(after.expenses).toHaveLength(0);
  expect(after.cards.map((c) => c.currentBalance)).toEqual([8550, 10500]);
  expect(after.loansGiven[0].settlements[0].date).toBe('2026-03-12');
  expect(after.debts[0].payments[0].date).toBe('2026-03-12');
  await paste('salary credited LKR 15000');
  await save('Save income');
  await expect.poll(async () => (await stored()).incomes[0]?.category).toBe('Salary');
});
