import { test, expect } from '@playwright/test';
import { createDefaultAppState } from '../src/initialData';
test('mobile plan, calendar, batch SMS and recovery', async ({ page }) => {
  const ledger = createDefaultAppState();
  const email = 'planner@example.com';
  ledger.userProfile.email = email;
  ledger.cards = [
    { id: 'a', cardName: 'Daily', bankName: 'HNB', cardNumber: '**** 1234', cardType: 'Debit', currentBalance: 10000 },
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('cashflow_supabase_url_v1', 'https://ledger.invalid');
    localStorage.setItem('cashflow_supabase_key_v1', 'mock');
  });
  let cloud = ledger;
  await page.route('**/rest/v1/**', (route) => {
    if (route.request().url().includes('/rpc/sync_complete_ledger')) {
      cloud = route.request().postDataJSON().p_state;
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: [{ state: cloud, updated_at: '2026-01-01' }] });
  });
  await page.route('**/api/**', (route) =>
    route.fulfill({
      json: route.request().url().endsWith('verify-session')
        ? { success: true, email, token: 'mock' }
        : { success: false },
    }),
  );
  await page.goto('/');
  const area = page.getByLabel('Financial planner');
  await expect(area.locator('.wallet-value strong')).toHaveText('Rs.10,000');
  await area.getByLabel('Choose wallet').selectOption('card:a');
  await expect(area.locator('.wallet-select > span:first-child')).toHaveText('Daily');
  await area.getByLabel('Choose wallet').selectOption('all');

  await area.getByRole('button', { name: 'Calendar' }).click();
  await area.getByLabel('Event name').fill('Electricity');
  await area.getByLabel('Planned amount').fill('250');
  await area.getByText('Add to calendar').click();
  await expect(area.getByText('Rs.9,750', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await area.getByRole('button', { name: 'Hide wallet balances' }).click();
  await expect(area.getByText('Rs.10,000', { exact: true })).toHaveCount(0);
  await area.getByRole('button', { name: 'Show wallet balances' }).click();
  await area.getByRole('button', { name: 'Paste SMS' }).click();
  const panel = page.locator('.sms-disclosure');
  await expect(panel.getByLabel('Bank SMS', { exact: true })).toBeVisible();
  await panel.getByLabel('Bank SMS', { exact: true }).evaluate((el) => {
    const data = new DataTransfer();
    data.setData(
      'text',
      'HNB: Card **1234 spent LKR 250 at KEELLS on 12/03/2026\n\nHNB: Card **1234 spent LKR 300 at KEELLS on 13/03/2026',
    );
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(panel.getByText(/2 remaining/)).toBeVisible();
  await panel.getByRole('button', { name: 'Save expense' }).click();
  await panel.getByText('Discard SMS').click();
  await expect.poll(() => cloud.cards[0].currentBalance).toBe(9750);
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await area.getByRole('button', { name: 'History' }).click();
  await area.locator('.plan-expanded summary').first().click();
  page.once('dialog', (d) => d.accept());
  await area.getByRole('button', { name: 'Restore version' }).first().click();
  await expect.poll(() => cloud.cards[0].currentBalance).toBe(10000);
  expect(cloud.transactions).toHaveLength(0);
  await area.locator('.plan-expanded summary').first().click();
  page.once('dialog', (d) => d.accept());
  await area.getByRole('button', { name: 'Re-enter expense' }).first().click();
  await expect.poll(() => cloud.cards[0].currentBalance).toBe(9750);
  expect(cloud.transactions).toHaveLength(1);
});
