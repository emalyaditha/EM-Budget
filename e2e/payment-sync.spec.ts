import { test, expect, type Page } from '@playwright/test';
import { createDefaultAppState } from '../src/initialData';
import type { AppState } from '../src/types';

test('SMS repayment survives two laptop pulls and a mobile reload without a stale write', async ({ browser, page }) => {
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await phone.clock.install();
  let cloud = createDefaultAppState();
  cloud.cards = [
    {
      id: 'debit',
      cardType: 'Debit',
      cardName: 'Daily debit',
      bankName: 'FriMi',
      cardNumber: '**** 1234',
      currentBalance: 10000,
    },
  ];
  cloud.debts = [
    {
      id: 'debt',
      debtSource: 'Sample Shop',
      totalAmount: 2000,
      remainingAmount: 2000,
      payments: [],
      dueDate: '2030-12-12',
      notes: '',
    },
  ];
  let writes = 0;
  const stored = (p: Page) =>
    p.evaluate(() => JSON.parse(localStorage.getItem('cashflow_manager_state_v1')!) as AppState);
  const boot = async (p: Page) => {
    await p.addInitScript(() => {
      localStorage.setItem('cashflow_supabase_url_v1', 'https://ledger.invalid');
      localStorage.setItem('cashflow_supabase_key_v1', 'mock');
      localStorage.setItem('cashflow_supabase_auto_sync_v1', 'true');
    });
    await p.route('**/api/**', (route) =>
      route.fulfill({
        json: route.request().url().endsWith('verify-session')
          ? { success: true, email: 'sync@example.com', token: 'mock' }
          : { success: false },
      }),
    );
    await p.route('**/rest/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/rpc/sync_complete_ledger')) {
        writes++;
        cloud = route.request().postDataJSON().p_state;
        return route.fulfill({ json: { success: true } });
      }
      return route.fulfill({
        json: path.endsWith('/ledger_states') ? [{ state: cloud, updated_at: '2026-01-01T00:00:00Z' }] : [],
      });
    });
    await p.goto('/');
    await expect.poll(async () => (await stored(p))?.cards?.[0]?.currentBalance).toBe(10000);
  };
  await Promise.all([boot(phone), boot(page)]);
  await phone.getByRole('button', { name: 'Ledger', exact: true }).click();
  const panel = phone.locator('.sms-disclosure');
  await panel.locator('summary').click();
  await panel
    .getByLabel('Bank SMS', { exact: true })
    .fill('FriMi card **1234 sent LKR 250.75 to Sample Shop on 12/03/2026');
  await expect(panel.getByLabel(/Source card/)).toHaveValue('debit');
  await panel.getByLabel('Transaction type').selectOption('pay');
  await panel.getByLabel(/Debt I owe/).selectOption('debt');
  await panel.getByRole('button', { name: 'Save repayment' }).click();
  const verify = (ledger: AppState) => {
    expect(ledger.cards[0].currentBalance).toBe(9749.25);
    expect(ledger.debts[0].remainingAmount).toBe(1749.25);
    expect(ledger.debts[0].payments).toHaveLength(1);
    expect(ledger.transactions).toHaveLength(1);
    expect(ledger.transactions[0]).toMatchObject({
      accountId: 'debit',
      amount: 250.75,
      type: 'debt_payment',
      referenceId: ledger.debts[0].payments[0].id,
    });
  };
  await expect.poll(async () => (await stored(phone)).transactions.length).toBe(1);
  verify(await stored(phone));
  await expect.poll(() => writes).toBe(1);
  verify(cloud);
  await page.locator('#header-profile-trigger').click();
  await page.getByText('Encryption & sync settings').click();
  for (let i = 0; i < 2; i++) {
    const read = page.waitForResponse((r) => r.url().includes('/ledger_states?'));
    await page.getByRole('button', { name: 'Pull', exact: true }).click();
    await read;
    await expect(page.getByText('Cloud state restored.')).toBeVisible();
    verify(await stored(page));
    expect(await page.evaluate(() => localStorage.getItem('cashflow_manager_state_dirty_owner_v1'))).toBeNull();
  }
  // The RPC committed, but the mobile browser missed the acknowledgement.
  await phone.evaluate(() => {
    localStorage.setItem('cashflow_manager_state_dirty_owner_v1', 'sync@example.com');
    localStorage.setItem('cashflow_base_v1:sync@example.com', 'previous');
  });
  await phone.reload();
  await expect
    .poll(() => phone.evaluate(() => localStorage.getItem('cashflow_manager_state_dirty_owner_v1')))
    .toBeNull();
  await expect(phone.getByRole('button', { name: 'Ledger', exact: true })).toBeVisible();
  verify(await stored(phone));
  expect(writes).toBe(1);
  // A stale laptop payment must never replace an intervening phone payment.
  await page.getByRole('button', { name: 'Close settings' }).click();
  await page.getByRole('button', { name: 'Transactions', exact: true }).click();
  const laptop = page.locator('.sms-disclosure');
  await laptop.locator('summary').click();
  await laptop
    .getByLabel('Bank SMS', { exact: true })
    .fill('FriMi card **1234 sent LKR 100 to Sample Shop on 13/03/2026');
  await laptop.getByLabel('Transaction type').selectOption('pay');
  await laptop.getByLabel(/Debt I owe/).selectOption('debt');
  cloud.debts[0].notes = 'Updated on the phone';
  cloud = Object.assign({}, cloud, { syncRevision: 'different-device' });
  await laptop.getByRole('button', { name: 'Save repayment' }).click();
  await page.locator('#supabase-sync-error-diagnostic-panel summary').click({ timeout: 8000 });
  await expect(page.locator('#supabase-sync-error-diagnostic-panel').getByText(/The cloud ledger changed/)).toBeVisible(
    { timeout: 8000 },
  );
  expect(writes).toBe(1);
  verify(cloud);
  expect((await stored(page)).cards[0].currentBalance).toBe(9649.25);
  await page.locator('#header-profile-trigger').click();
  await page.getByText('Encryption & sync settings').click();
  await page.getByRole('button', { name: 'Pull', exact: true }).click();
  await expect(page.getByText(/Unsynced changes on this device/)).toBeVisible();
  expect((await stored(page)).transactions).toHaveLength(2);
  await page.getByRole('button', { name: 'Close settings' }).click();

  await expect(page.getByText('2 transactions · 1 new or changed')).toBeVisible();
  await expect(page.getByText('1 transaction · 0 new or changed')).toBeVisible();
  expect(writes).toBe(1);
  cloud = Object.assign({}, cloud, { syncRevision: 'changed-again' });
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Back up this device and load cloud' }).click();
  await expect(page.getByText(/The cloud copy changed again/)).toBeVisible();
  expect((await stored(page)).transactions).toHaveLength(2);
  await page.getByRole('button', { name: 'Refresh comparison' }).click();
  page.once('dialog', (dialog) => dialog.accept());
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Back up this device and load cloud' }).click();
  expect((await download).suggestedFilename()).toMatch(/backup.*json/);
  await expect.poll(async () => (await stored(page)).transactions.length).toBe(1);
  verify(await stored(page));
  expect(writes).toBe(1);
  cloud.debts[0].notes = '';
  // A read notification and a stale avatar must not leave a phone paused.
  await phone.addInitScript(() => {
    const key = 'cashflow_manager_state_v1';
    if (sessionStorage.getItem('cosmetic-test')) return;
    sessionStorage.setItem('cosmetic-test', 'done');
    const ledger = JSON.parse(localStorage.getItem(key)!);
    ledger.userProfile.avatarUrl = 'old-photo';
    ledger.notifications = [];
    localStorage.setItem(key, JSON.stringify(ledger));
    localStorage.setItem('cashflow_manager_state_dirty_owner_v1', 'sync@example.com');
    localStorage.setItem('cashflow_base_v1:sync@example.com', 'older');
  });
  await phone.reload();
  await expect
    .poll(() => phone.evaluate(() => localStorage.getItem('cashflow_manager_state_dirty_owner_v1')))
    .toBeNull();
  await expect(phone.locator('#supabase-sync-error-diagnostic-panel')).toHaveCount(0);
  verify(await stored(phone));
  expect(writes).toBe(1);
  const opening = {
    id: 'server-a',
    borrowerName: 'Sample A',
    totalAmount: 500,
    remainingAmount: 500,
    sourceAccountType: 'opening',
    sourceAccountId: '',
    sourceAccountName: 'Opening balance',
    status: 'Active',
    notes: '',
    settlements: [],
    dateGiven: '2026-01-01',
  } as const;
  cloud.loansGiven = [
    { ...opening, settlements: [] },
    { ...opening, settlements: [], id: 'server-b', borrowerName: 'Sample B' },
  ];
  await phone.addInitScript((row) => {
    if (sessionStorage.getItem('loan-test')) return;
    sessionStorage.setItem('loan-test', 'done');
    const key = 'cashflow_manager_state_v1';
    const ledger = JSON.parse(localStorage.getItem(key)!);
    ledger.loansGiven = [{ ...row, id: 'device-a' }];
    ledger.notifications = [];
    localStorage.setItem(key, JSON.stringify(ledger));
    localStorage.setItem('cashflow_manager_state_dirty_owner_v1', 'sync@example.com');
    localStorage.setItem('cashflow_base_v1:sync@example.com', 'older');
  }, opening);
  await phone.reload();
  await expect
    .poll(async () => (await stored(phone)).loansGiven.map((row) => row.id))
    .toEqual(['server-a', 'server-b']);
  expect(
    await phone.evaluate(() => JSON.parse(localStorage.getItem('em_budget_restore_backup_v1')!).loansGiven[0].id),
  ).toBe('device-a');
  expect(writes).toBe(1);
  // Two offline devices add unrelated opening balances from the same revision.
  await page.addInitScript((row) => {
    const key = 'cashflow_manager_state_v1';
    const ledger = JSON.parse(localStorage.getItem(key)!);
    ledger.loansGiven = [{ ...row, id: 'local-c', borrowerName: 'Sample C' }];
    localStorage.setItem(key, JSON.stringify(ledger));
    localStorage.setItem('cashflow_manager_state_dirty_owner_v1', 'sync@example.com');
  }, opening);
  cloud = Object.assign({}, cloud, { syncRevision: 'new-openings' });
  await page.reload();
  await expect.poll(() => writes, { timeout: 10000 }).toBe(2);
  expect(cloud.loansGiven.map((row) => row.id).sort()).toEqual(['local-c', 'server-a', 'server-b']);
  await expect.poll(async () => (await stored(page)).loansGiven.length).toBe(3);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('cashflow_manager_state_dirty_owner_v1')))
    .toBeNull();
  verify(cloud);
  // A foreground phone catches up without a focus event or a manual pull.
  await phone.clock.fastForward(46000);
  await expect.poll(async () => (await stored(phone)).loansGiven.length).toBe(3);
  expect(writes).toBe(2);
  // Same transactions and balances can still hide a debt edit.
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.addInitScript(() => {
    const ledger = JSON.parse(localStorage.getItem('cashflow_manager_state_v1')!);
    ledger.debts[0].remainingAmount = 1500;
    localStorage.setItem('cashflow_manager_state_v1', JSON.stringify(ledger));
    localStorage.setItem('cashflow_manager_state_dirty_owner_v1', 'sync@example.com');
    localStorage.setItem('cashflow_base_v1:sync@example.com', 'previous');
    localStorage.setItem('cashflow_supabase_auto_sync_v1', 'false');
  });
  await phone.reload();

  await phone.locator('#supabase-sync-error-diagnostic-panel summary').click();
  await expect(phone.getByText('Debts › Sample Shop › Remaining balance')).toBeVisible();
  await expect(phone.getByText('This device · 1,500')).toBeVisible();
  await expect(phone.getByText('Cloud · 1,749.25')).toBeVisible();
  expect(writes).toBe(2);
  await phone.close();
});
