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
});
