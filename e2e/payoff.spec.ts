import { test, expect } from '@playwright/test';
import { createDefaultAppState } from '../src/initialData';
import type { AppState } from '../src/types';
test('compare payment terms without changing balances', async ({ page }) => {
  const ledger = createDefaultAppState();
  ledger.cards = [
    {
      id: 'one',
      cardName: 'First',
      bankName: 'Bank',
      cardType: 'Credit',
      limit: 50000,
      currentBalance: -57000,
      apr: 28,
      minPayment: 10600,
    },
    { id: 'two', cardName: 'Second', bankName: 'Bank', cardType: 'Credit', currentBalance: -12000, apr: 0 },
  ];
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
  await page.getByRole('button', { name: 'Debts', exact: true }).click();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('cashflow_manager_state_v1')!) as AppState);

  await page.getByText('Payoff planner', { exact: true }).click();
  const box = page.locator('.payoff');
  const extra = box.getByTestId('payoff-interest');
  const start = await extra.innerText();
  await box.getByLabel('Months to pay').fill('12');
  await expect(extra).not.toHaveText(start);
  await box.getByText('Payment schedule', { exact: false }).first().click();
  await expect(box.locator('tbody tr')).toHaveCount(12);
  await page.setViewportSize({ width: 390, height: 844 });
  await box.getByLabel('Credit card').selectOption('two');
  await expect(extra).toHaveText('Rs.0.00');
  await box.getByText('6 mo', { exact: true }).click();
  await expect(box.locator('tbody tr')).toHaveCount(6);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await stored()).cards[0].currentBalance).toBe(-57000);
  expect((await stored()).transactions).toHaveLength(0);
});
