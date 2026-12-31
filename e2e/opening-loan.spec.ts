import { test, expect } from '@playwright/test';
import { createDefaultAppState } from '../src/initialData';
import type { AppState } from '../src/types';
for (const existing of [true, false])
  test('Opening loan without a debit, existing wallet ' + existing, async ({ page }) => {
    const ledger = createDefaultAppState();
    if (existing) ledger.cashAccounts = [{ id: 'wallet', name: 'Wallet', balance: 200 }];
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
    await page.getByRole('button', { name: 'Loans', exact: true }).click();
    const stored = () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('cashflow_manager_state_v1')!) as AppState);

    await page.getByRole('button', { name: 'Lend & record' }).click();
    if (existing) await page.getByLabel('Debit from').selectOption('opening');
    await expect(page.getByLabel('Debit from')).toHaveValue('opening');
    await page.getByPlaceholder('e.g. John Doe').fill('Alex');
    await page.getByPlaceholder('0.00').first().fill('5000');
    await page.getByRole('button', { name: 'Save opening balance' }).click();
    await expect.poll(async () => (await stored()).loansGiven[0]?.remainingAmount).toBe(5000);
    const after = await stored();
    expect(after.cashAccounts).toEqual(ledger.cashAccounts);
    expect(after.transactions).toHaveLength(0);
    expect(after.loansGiven[0].sourceAccountType).toBe('opening');
    if (existing) {
      await page.getByRole('button', { name: 'Receive', exact: true }).click();
      await page.locator('#loans-register-book input[type=number]').first().fill('1000');
      await page.getByRole('button', { name: 'Post receipt' }).click();
      await expect.poll(async () => (await stored()).cashAccounts[0].balance).toBe(1200);
      expect((await stored()).loansGiven[0].remainingAmount).toBe(4000);
    }
    await page.getByRole('button', { name: 'Delete loan for Alex' }).click();
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect.poll(async () => (await stored()).loansGiven.length).toBe(0);
    expect((await stored()).cashAccounts).toEqual(ledger.cashAccounts);
    expect((await stored()).transactions).toHaveLength(0);
  });
