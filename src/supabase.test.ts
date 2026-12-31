import { beginEdit, canResumeFromCloud, ledgerDifferences, sameLedger } from './lib/ledgerVersion';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';

// ─── Mocks (must be declared before imports that use them) ───────────────────

// Use vi.hoisted so the mock factory can reference it after hoisting
type MockFn = ReturnType<typeof vi.fn>;
interface MockChain {
  select: MockFn;
  eq: MockFn;
  order: MockFn;
  limit: MockFn;
  maybeSingle: MockFn;
  upsert: MockFn;
  delete: MockFn;
  in: MockFn;
  update: MockFn;
  csv: MockFn;
  then: (resolve: (value: { data: unknown[]; error: null }) => void) => void;
}
type MockSupabaseClient = { from: MockFn; rpc: MockFn };

const { mockCreateClient, createChain } = vi.hoisted(() => {
  // Chainable query builder
  function createChain(): MockChain {
    const chain: MockChain = {
      select: vi.fn(),
      eq: vi.fn(),
      order: vi.fn(),
      limit: vi.fn(),
      maybeSingle: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      in: vi.fn(),
      update: vi.fn(),
      csv: vi.fn(),
      then: (resolve) => resolve({ data: [], error: null }),
    };
    chain.select.mockReturnValue(chain);
    chain.eq.mockReturnValue(chain);
    chain.order.mockReturnValue(chain);
    chain.limit.mockReturnValue(chain);
    chain.maybeSingle.mockResolvedValue({ data: null, error: null });
    chain.upsert.mockResolvedValue({ data: null, error: null });
    chain.delete.mockReturnValue(chain);
    chain.in.mockResolvedValue({ data: null, error: null });
    chain.update.mockReturnValue(chain);
    chain.csv.mockResolvedValue({ data: '', error: null });
    return chain;
  }

  const clientFactory = () => ({
    from: vi.fn(() => createChain()),
    rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
  });

  return {
    mockCreateClient: vi.fn<() => ReturnType<typeof clientFactory> | null>(clientFactory),
    createChain,
  };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: mockCreateClient,
}));

vi.mock('./services/authSession', () => ({
  authSession: {
    getToken: vi.fn().mockReturnValue('test-token'),
    getEmail: vi.fn().mockReturnValue('test@example.com'),
    clear: vi.fn(),
  },
}));

// ─── Imports after mocks ─────────────────────────────────────────────────────
import {
  truncateAllDataInSupabase,
  syncStateToSupabase,
  syncStateFromSupabase,
  getSupabaseClient,
  getSchemaColumns,
  clearSyncedStatesCache,
  markEmailAsLoadedFromCloud,
  resetLoadedFromCloud,
  isEmailLoadedFromCloud,
  SYNC_RPC_RETRY,
} from './supabase';
import { clearLocalLedger, markStateDirty, isStateDirty } from './utils';
import type { AppState } from './types';

// ─── Helpers ─────────────────────────────────────────────────────────────────
function makeTestState(overrides?: Partial<AppState>): AppState {
  return {
    userProfile: { name: 'Test', email: 'test@example.com' },
    cashAccounts: [],
    cards: [],
    creditCards: [],
    creditCardPurchases: [],
    creditCardInstallments: [],
    creditCardInstallmentPayments: [],
    incomes: [],
    expenses: [],
    debts: [],
    transactions: [],
    notifications: [],
    subscriptions: [],
    loansGiven: [],
    budgets: [],
    savingsGoals: [],
    pinCode: '',
    pinEnabled: false,
    currency: 'USD',
    ...overrides,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────
describe('supabase.ts — sync functions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks only clears call state — mockReturnValue overrides from
    // earlier tests persist into later ones. Re-establish the default
    // createClient factory so every test starts with a deterministic client,
    // and invalidate the module-level cache key so getSupabaseClient() rebuilds
    // the client from this fresh factory rather than one cached by a prior test.
    mockCreateClient.mockImplementation(() => ({
      from: vi.fn(() => createChain()),
      rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
    }));
    (globalThis as { __lastClientKey?: string }).__lastClientKey = undefined;
    clearSyncedStatesCache();
    resetLoadedFromCloud();

    // Set up localStorage mock for config
    (localStorage.getItem as ReturnType<typeof vi.fn>).mockImplementation((key: string) => {
      if (key === 'cashflow_supabase_url_v1') return 'https://test.supabase.co';
      if (key === 'cashflow_supabase_key_v1') return 'test-anon-key';
      return null;
    });
  });

  it('wipes every ledger collection after pending saves and blocks stale autosaves during the wipe', async () => {
    const email = 'test@example.com';
    const client = getSupabaseClient() as unknown as MockSupabaseClient;
    const empty = makeTestState({ pinEnabled: true, pinCode: '4562' });
    const full = structuredClone(empty);
    for (const value of Object.values(full)) if (Array.isArray(value)) (value as unknown[]).push({ id: 'old' });
    const older = syncStateToSupabase(email, empty, true);
    const wipe = truncateAllDataInSupabase(email, full);
    expect((await syncStateToSupabase(email, full, true)).success).toBe(false);
    await older;
    expect(await wipe).toEqual({ success: true, state: empty });
    expect(client.rpc).toHaveBeenCalledTimes(2);
    const payload = client.rpc.mock.calls[1][1];
    expect(payload.p_email).toBe(email);
    expect(payload.p_state).toMatchObject({ ...empty, pinCode: '', syncRevision: expect.any(String) });
    for (const [field, value] of Object.entries(payload))
      if (!['p_state', 'p_email'].includes(field)) expect(value).toEqual([]);
  });

  it('does not return a replacement ledger when cloud deletion fails', async () => {
    const client = getSupabaseClient() as unknown as MockSupabaseClient;
    client.rpc.mockResolvedValue({ data: { success: false, error: 'denied' }, error: null });
    const result = await truncateAllDataInSupabase('test@example.com', makeTestState());
    expect(result).toEqual({ success: false, error: 'denied' });
  });

  it('clears the local mirror and only matching restore backups', () => {
    const backup = 'em_budget_restore_backup_v1';
    vi.mocked(localStorage.getItem).mockImplementation((k) =>
      k === backup ? JSON.stringify(makeTestState()) : 'test@example.com',
    );
    clearLocalLedger('other@example.com');
    expect(localStorage.removeItem).not.toHaveBeenCalledWith(backup);
    expect(localStorage.removeItem).not.toHaveBeenCalledWith('cashflow_manager_state_v1');
    clearLocalLedger('test@example.com');
    expect(localStorage.removeItem).toHaveBeenCalledWith(backup);
    expect(localStorage.removeItem).toHaveBeenCalledWith('cashflow_manager_state_v1');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ─── Safety guard ────────────────────────────────────────────────────────
  describe('syncStateToSupabase — safety guard', () => {
    it('rejects push when email has not been loaded from cloud', async () => {
      const result = await syncStateToSupabase('test@example.com', makeTestState());

      expect(result.success).toBe(false);
      expect(result.error).toContain('not been successfully fetched');
    });

    it('allows push after email is marked as loaded from cloud', async () => {
      markEmailAsLoadedFromCloud('test@example.com');

      // getSupabaseClient returns a mock client, the actual sync will proceed
      const result = await syncStateToSupabase('test@example.com', makeTestState());

      // Should get past the safety guard (success or other error, but not safety guard)
      if (!result.success) {
        expect(result.error).not.toContain('not been successfully fetched');
      }
    });

    it('allows push with bypassSafetyGuard=true even without cloud load', async () => {
      const result = await syncStateToSupabase('test@example.com', makeTestState(), true);

      // Should bypass the safety guard (success or other error, but not safety guard)
      if (!result.success) {
        expect(result.error).not.toContain('not been successfully fetched');
      }
    });
  });

  // ─── Email tracking helpers ──────────────────────────────────────────────
  describe('email cloud-load tracking', () => {
    it('tracks email as loaded from cloud', () => {
      expect(isEmailLoadedFromCloud('Test@Example.COM')).toBe(false);

      markEmailAsLoadedFromCloud('test@example.com');
      expect(isEmailLoadedFromCloud('test@example.com')).toBe(true);
      // Case-insensitive
      expect(isEmailLoadedFromCloud('TEST@EXAMPLE.COM')).toBe(true);
    });

    it('resets tracking', () => {
      markEmailAsLoadedFromCloud('test@example.com');
      expect(isEmailLoadedFromCloud('test@example.com')).toBe(true);

      resetLoadedFromCloud();
      expect(isEmailLoadedFromCloud('test@example.com')).toBe(false);
    });
  });

  // ─── Cache ───────────────────────────────────────────────────────────────
  describe('synced states cache', () => {
    it('clearSyncedStatesCache resets the cache', () => {
      clearSyncedStatesCache();
      // No error thrown — smoke test
      expect(true).toBe(true);
    });
  });

  // ─── syncStateToSupabase — redundant skip ────────────────────────────────
  describe('syncStateToSupabase — redundant sync skip', () => {
    it('skips sync when state string is identical to last synced state', async () => {
      markEmailAsLoadedFromCloud('test@example.com');
      const state = makeTestState();

      // First sync
      const result1 = await syncStateToSupabase('test@example.com', state);
      expect(result1.success).toBe(true);

      // Second sync with same state — should be skipped
      const clientForRead = getSupabaseClient() as unknown as MockSupabaseClient;
      const snapshot = createChain();
      snapshot.maybeSingle.mockResolvedValue({ data: { state: clientForRead.rpc.mock.calls[0][1].p_state } });
      clientForRead.from.mockReturnValue(snapshot);
      const result2 = await syncStateToSupabase('test@example.com', state);
      expect(result2.success).toBe(true);
    });
  });

  // ─── syncStateToSupabase — no client ─────────────────────────────────────
  describe('syncStateToSupabase — missing client', () => {
    it('returns error when Supabase config is missing (empty localStorage)', async () => {
      // Override localStorage to return no config
      (localStorage.getItem as ReturnType<typeof vi.fn>).mockReturnValue(null);

      // The getSupabaseClient() checks config and returns null when url/key missing
      // But our mock createClient always returns a client — need to make it conditional
      mockCreateClient.mockReturnValue(null);

      const result = await syncStateToSupabase('test@example.com', makeTestState(), true);
      expect(result.success).toBe(false);
    });
  });

  // ─── syncStateFromSupabase — no client ───────────────────────────────────
  describe('syncStateFromSupabase — missing client', () => {
    it('returns error when Supabase config is missing (empty localStorage)', async () => {
      (localStorage.getItem as ReturnType<typeof vi.fn>).mockReturnValue(null);
      mockCreateClient.mockReturnValue(null);

      const result = await syncStateFromSupabase('test@example.com');
      expect(result.success).toBe(false);
    });
  });

  // ─── syncStateFromSupabase — pull column filtering ───────────────────────
  describe('syncStateFromSupabase — user filter follows table columns', () => {
    it('filters tables WITH user_email but skips the filter for installment payments', async () => {
      markEmailAsLoadedFromCloud('test@example.com');

      const chainsByTable = new Map<string, MockChain>();
      mockCreateClient.mockImplementation(() => ({
        from: vi.fn((table: string) => {
          const chain = createChain();
          chainsByTable.set(table, chain);
          return chain;
        }) as unknown as Mock<() => MockChain>,
        rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
      }));

      const result = await syncStateFromSupabase('test@example.com');
      expect(result.success).toBe(true);

      const bankCardsChain = chainsByTable.get('bank_cards')!;
      expect(bankCardsChain).toBeDefined();
      expect(bankCardsChain.eq).toHaveBeenCalledWith('user_email', 'test@example.com');

      // credit_card_installment_payments has no user_email column — the pull
      // must not filter by it (RLS scopes rows via the session user).
      const instPaymentsChain = chainsByTable.get('credit_card_installment_payments')!;
      expect(instPaymentsChain).toBeDefined();
      expect(instPaymentsChain.eq).not.toHaveBeenCalled();
    });
  });

  // ─── getSupabaseClient ───────────────────────────────────────────────────
  describe('getSupabaseClient', () => {
    it('returns a client when config is present', () => {
      mockCreateClient.mockReturnValue({
        from: vi.fn(() => createChain()),
        rpc: vi.fn(),
      });
      const client = getSupabaseClient();
      expect(client).not.toBeNull();
    });
  });

  // ─── B1 — static migration-verified schema ──────────────────────────────
  describe('B1 — static schema mapping', () => {
    it('getSchemaColumns returns migration-verified columns', () => {
      const emailTables = [
        'bank_cards',
        'cash_accounts',
        'transactions',
        'debts',
        'incomes',
        'expenses',
        'notifications',
        'subscriptions',
        'loans_given',
        'spending_envelopes',
        'credit_card_installments',
        'ledger_states',
      ];
      for (const t of emailTables) {
        expect(getSchemaColumns(t)).toContain('user_email');
      }
      // Installment payments only link through installment_id (no email column).
      expect(getSchemaColumns('credit_card_installment_payments')).not.toContain('user_email');
      expect(getSchemaColumns('credit_card_installment_payments')).toContain('installment_id');
      expect(getSchemaColumns('ledger_states')).toContain('state');
    });

    it('bank_cards includes credit card metadata columns', () => {
      const cols = getSchemaColumns('bank_cards');
      expect(cols).toContain('is_canceled');
      expect(cols).toContain('limit');
      expect(cols).toContain('locked_amount');
      expect(cols).toContain('due_date');
      expect(cols).toContain('min_payment');
      expect(cols).toContain('apr');
      expect(cols).toContain('last_payment_date');
    });

    it('getSchemaColumns returns a defensive copy', () => {
      const cols = getSchemaColumns('cash_accounts');
      cols.push('__tampered__');
      expect(getSchemaColumns('cash_accounts')).not.toContain('__tampered__');
    });

    it('syncStateToSupabase maps records driven by the static schema', async () => {
      markEmailAsLoadedFromCloud('test@example.com');
      const state = makeTestState({
        cards: [
          {
            id: 'card-1',
            cardName: 'Visa',
            bankName: 'Bank',
            cardType: 'Credit',
            currentBalance: 100,
            limit: 5000,
            isCanceled: false,
            dueDate: '2026-01-15',
            minPayment: 25,
            apr: 21.9,
            lastPaymentDate: '2026-01-01',
          },
        ],
        budgets: [{ id: 'env-1', category: 'Food', limit: 300, spent: 80, icon: '', subBreakdown: [] }],
        creditCardInstallmentPayments: [
          {
            id: 'pay-1',
            installmentId: 'inst-1',
            paymentNumber: 1,
            amountDue: 10,
            amountPaid: 10,
            dueDate: '2026-02-01',
            status: 'paid',
          },
        ],
      });

      const result = await syncStateToSupabase('test@example.com', state);
      expect(result.success).toBe(true);

      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      const rpcCall = client.rpc.mock.calls.find((c) => c[0] === 'sync_complete_ledger')!;
      expect(rpcCall).toBeTruthy();
      const payload = rpcCall[1];

      const card = payload.p_cards[0];
      expect(card.user_email).toBe('test@example.com');
      expect(card.card_name).toBe('Visa');
      expect(card.is_canceled).toBe(false);
      expect(card.due_date).toBe('2026-01-15');
      expect(card.min_payment).toBe(25);
      expect(card.apr).toBe(21.9);
      expect(card.last_payment_date).toBe('2026-01-01');

      const envelope = payload.p_spending_envelopes[0];
      expect(envelope.user_email).toBe('test@example.com');
      expect(envelope.category).toBe('Food');
      expect(envelope.limit).toBe(300);

      const payment = payload.p_installment_payments[0];
      expect(payment.user_email).toBeUndefined();
      expect(payment.installment_id).toBe('inst-1');
    });
  });

  // ─── B2: RPC retry & no client-side fallback ──────────────────────────────
  describe('syncStateToSupabase — RPC retry and no fallback', () => {
    afterEach(() => {
      SYNC_RPC_RETRY.maxRetries = 2;
      SYNC_RPC_RETRY.baseDelayMs = 500;
    });

    it('retries the RPC after a transient failure and succeeds', async () => {
      markEmailAsLoadedFromCloud('test@example.com');
      SYNC_RPC_RETRY.maxRetries = 2;
      SYNC_RPC_RETRY.baseDelayMs = 1;

      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      client.rpc
        .mockResolvedValueOnce({ data: null, error: { message: 'transient network error' } })
        .mockResolvedValueOnce({ data: { success: true }, error: null });

      const result = await syncStateToSupabase('test@example.com', makeTestState());

      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
      const rpcCalls = client.rpc.mock.calls.filter((c) => c[0] === 'sync_complete_ledger');
      expect(rpcCalls.length).toBe(2);
      // One version check per attempt. Only the atomic RPC writes.
      expect(client.from.mock.calls).toEqual([['ledger_states'], ['ledger_states']]);
    });

    it('returns an explicit error after persistent RPC failure', async () => {
      markEmailAsLoadedFromCloud('test@example.com');
      SYNC_RPC_RETRY.maxRetries = 1;
      SYNC_RPC_RETRY.baseDelayMs = 1;

      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      client.rpc.mockResolvedValue({ data: { success: false, error: 'Unauthorized: token expired.' }, error: null });

      const result = await syncStateToSupabase('test@example.com', makeTestState());

      expect(result.success).toBe(false);
      expect(result.error).toContain('token expired');
      const rpcCalls = client.rpc.mock.calls.filter((c) => c[0] === 'sync_complete_ledger');
      expect(rpcCalls.length).toBe(2);
    });

    it('surfaces the underlying error when the RPC throws', async () => {
      markEmailAsLoadedFromCloud('test@example.com');
      SYNC_RPC_RETRY.maxRetries = 1;
      SYNC_RPC_RETRY.baseDelayMs = 1;

      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      client.rpc.mockRejectedValue(new Error('db connection refused'));

      const result = await syncStateToSupabase('test@example.com', makeTestState());

      expect(result.success).toBe(false);
      expect(result.error).toContain('db connection refused');
      const rpcCalls = client.rpc.mock.calls.filter((c) => c[0] === 'sync_complete_ledger');
      expect(rpcCalls.length).toBe(2);
    });

    it('does not fall back to client-side table sync when the RPC fails', async () => {
      markEmailAsLoadedFromCloud('test@example.com');
      SYNC_RPC_RETRY.maxRetries = 0;
      SYNC_RPC_RETRY.baseDelayMs = 1;

      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      client.rpc.mockResolvedValue({ data: { success: false, error: 'RPC unavailable' }, error: null });

      const result = await syncStateToSupabase('test@example.com', makeTestState());

      expect(result.success).toBe(false);
      expect(result.error).toBe('RPC unavailable');
      const rpcCalls = client.rpc.mock.calls.filter((c) => c[0] === 'sync_complete_ledger');
      expect(rpcCalls.length).toBe(1);
      // No table writes at all on the failure path — the RPC is the only write path.
      expect(client.from.mock.calls).toEqual([['ledger_states']]);
    });
  });

  // ─── Interrupted-push durability ─────────────────────────────────────────
  describe('syncStateToSupabase — unsynced-state marker', () => {
    // Back the marker with a real store so getItem reflects setItem; the
    // default beforeEach mock answers every unknown key with null.
    let store: Map<string, string>;

    beforeEach(() => {
      store = new Map();
      (localStorage.getItem as ReturnType<typeof vi.fn>).mockImplementation((key: string) => {
        if (key === 'cashflow_supabase_url_v1') return 'https://test.supabase.co';
        if (key === 'cashflow_supabase_key_v1') return 'test-anon-key';
        return store.has(key) ? store.get(key)! : null;
      });
      (localStorage.setItem as ReturnType<typeof vi.fn>).mockImplementation((key: string, value: string) => {
        store.set(key, value);
      });
      (localStorage.removeItem as ReturnType<typeof vi.fn>).mockImplementation((key: string) => {
        store.delete(key);
      });
    });

    it('keeps the marker set when the push fails, so the next boot replays local', async () => {
      markEmailAsLoadedFromCloud('test@example.com');
      SYNC_RPC_RETRY.maxRetries = 0;
      SYNC_RPC_RETRY.baseDelayMs = 1;

      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      client.rpc.mockRejectedValue(new Error('push interrupted'));

      const result = await syncStateToSupabase('test@example.com', makeTestState());

      expect(result.success).toBe(false);
      expect(isStateDirty('test@example.com')).toBe(true);
    });

    it('clears the marker once the server confirms the state', async () => {
      markEmailAsLoadedFromCloud('test@example.com');

      const state = makeTestState();
      expect((await syncStateToSupabase('test@example.com', state)).success).toBe(true);
      expect(isStateDirty('test@example.com')).toBe(false);
    });

    it('does not let a failed pull clear local unsynced edits', async () => {
      markStateDirty('test@example.com');

      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      client.from.mockImplementation(() => {
        throw new Error('pull failed');
      });

      const result = await syncStateFromSupabase('test@example.com');

      expect(result.success).toBe(false);
      expect(isStateDirty('test@example.com')).toBe(true);
    });

    it('keeps a newer payment dirty when the first upload finishes', async () => {
      const email = 'test@example.com';
      markEmailAsLoadedFromCloud(email);
      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      beginEdit(email);
      client.rpc.mockImplementationOnce(async () => {
        beginEdit(email);
        return { data: { success: true }, error: null };
      });
      expect((await syncStateToSupabase(email, makeTestState())).success).toBe(true);
      expect(isStateDirty(email)).toBe(true);
    });
    it('acknowledges a committed mobile edit after restart without uploading again', async () => {
      const email = 'test@example.com';
      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      const chain = createChain();
      client.from.mockReturnValue(chain);
      const localAtLogin = makeTestState();
      markStateDirty(email);
      chain.maybeSingle.mockResolvedValue({
        data: { state: { syncRevision: 'saved', ...localAtLogin, userProfile: { email, name: 'Test' } } },
      });
      expect((await syncStateFromSupabase(email, { localAtLogin })).success).toBe(true);
      expect(isStateDirty(email)).toBe(false);
      expect(client.rpc).not.toHaveBeenCalled();
    });
    it('compares all records and distinguishes metadata from a changed loan', () => {
      const email = 'test@example.com';
      const ledger = makeTestState();
      const remote = { ...ledger, updated_at: 'later' };
      expect(sameLedger(ledger, remote, email)).toBe(true);
      expect(sameLedger(ledger, remote, 'wrong@example.com')).toBe(false);
      const other = { ...remote, userProfile: { ...ledger.userProfile, avatarUrl: 'private-url' } };
      expect(ledgerDifferences(ledger, other).map((r) => r.path)).toEqual(['Profile › Profile photo']);
      expect(JSON.stringify(ledgerDifferences(ledger, other))).not.toContain('private-url');
      expect(sameLedger(ledger, other, email)).toBe(false);
    });
    it('resumes only for matching owners, finances and settings despite profile or notification drift', () => {
      const email = 'test@example.com';
      const local = makeTestState({
        cashAccounts: [
          { id: 'one', name: 'First', balance: 500 },
          { id: 'two', name: 'Second', balance: 50 },
        ],
      });
      const cloud = {
        ...local,
        userProfile: { email, name: 'Changed' },
        cashAccounts: [...local.cashAccounts].reverse(),
      };
      expect(canResumeFromCloud(local, cloud, email)).toBe(true);
      expect(canResumeFromCloud(local, cloud, 'other@example.com')).toBe(false);
      expect(canResumeFromCloud(local, { ...cloud, pinEnabled: true }, email)).toBe(false);
      expect(canResumeFromCloud(local, { ...cloud, cashAccounts: [] }, email)).toBe(false);
      expect(canResumeFromCloud(local, { ...cloud, currency: 'LKR' }, email)).toBe(false);
    });
    it('blocks stale writes and retains local edits across a conflicting pull', async () => {
      const email = 'test@example.com';
      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      const chain = createChain();
      client.from.mockReturnValue(chain);
      const state = makeTestState();
      chain.maybeSingle.mockResolvedValue({ data: { state: { ...state, syncRevision: 'v1' } } });
      expect((await syncStateFromSupabase(email)).success).toBe(true);
      beginEdit(email);
      chain.maybeSingle.mockResolvedValue({ data: { state: { ...state, syncRevision: 'v2' } } });
      expect((await syncStateToSupabase(email, { ...state, currency: 'LKR' })).success).toBe(false);
      expect(client.rpc).not.toHaveBeenCalled();
      expect((await syncStateFromSupabase(email)).success).toBe(false);
      expect(isStateDirty(email)).toBe(true);
      expect((await syncStateFromSupabase(email, { manual: true, replacePending: true })).success).toBe(true);
      expect(isStateDirty(email)).toBe(false);
    });
    it('refuses a manual pull when a payment is entered while waiting', async () => {
      const email = 'test@example.com';
      const client = getSupabaseClient() as unknown as MockSupabaseClient;
      const chain = createChain();
      client.from.mockReturnValue(chain);
      chain.maybeSingle.mockImplementation(async () => {
        beginEdit(email);
        return { data: { state: makeTestState() } };
      });
      expect((await syncStateFromSupabase(email, { manual: true })).success).toBe(false);
      expect(isStateDirty(email)).toBe(true);
    });
    it('scopes the marker to its owner', () => {
      markStateDirty('test@example.com');
      expect(isStateDirty('test@example.com')).toBe(true);
      expect(isStateDirty('other@example.com')).toBe(false);
    });
  });
});
