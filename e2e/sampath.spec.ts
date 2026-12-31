import { test, expect } from '@playwright/test';
import { createDefaultAppState } from '../src/initialData';
import type { AppState } from '../src/types';
test('Sampath statement setup only saves confirmed card data', async ({ page }) => {
  const ledger = createDefaultAppState();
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
  await page.getByRole('button', { name: 'Wallets', exact: true }).click();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('cashflow_manager_state_v1')!) as AppState);

  await page.getByRole('button', { name: 'New Bank Card' }).click();
  await page.getByRole('button', { name: 'Use Sampath credit card setup' }).click();
  await page.getByLabel('Starting balance or debt').fill('50000');
  await page.getByLabel('Minimum payment', { exact: true }).fill('2500');
  await page.getByLabel('Cash advance (Rs.)', { exact: true }).fill('5000');
  await expect(page.getByText('Rs. 2,900.68', { exact: true })).toBeVisible();
  await page.getByLabel('Last 4 digits', { exact: true }).fill('5678');
  await page.getByRole('button', { name: 'Verify & Add Card' }).click();
  await expect.poll(async () => (await stored()).cards[0]?.cardNumber).toBe('**** 5678');
  const after = await stored();
  expect(after.cards[0]).toMatchObject({
    bankName: 'Sampath Bank',
    currentBalance: -50000,
    apr: 28,
    statementFees: { lateFloor: 1750 },
  });
  expect(after.transactions).toHaveLength(0);
  await page.getByTitle('Edit card').first().click();
  await expect(page.getByText('Sampath · Statement estimates')).toBeVisible();
});
