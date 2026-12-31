export type CategoryIncome = 'Salary' | 'Freelance' | 'Business' | 'Bonus' | 'Commission' | 'Loan Settle' | 'Other';
export type CategoryExpense =
  | 'Food'
  | 'Transport'
  | 'Shopping'
  | 'Utilities'
  | 'Rent'
  | 'Entertainment'
  | 'Medical'
  | 'Education'
  | 'Insurance'
  | 'Loan'
  | 'Bank Charges & Interest'
  | 'Other';

export interface CashAccount {
  id: string;
  name: string;
  balance: number;
}

export interface Charge {
  id: string;
  name: string;
  amount: number;
  type: 'Interest Charge' | 'Late Payment Fee' | 'Over-Limit Fee' | 'Annual Fee' | 'Custom Charge';
  appliedDate: string; // ISO format date string
  isRecurring?: boolean;
  recurringInterval?: 'Monthly' | 'Yearly' | 'Custom';
  description?: string;
}

export interface StatementFees {
  lateFloor: number;
  latePercent: number;
  advanceFloor: number;
  advancePercent: number;
  overLimit: number;
}
export interface BankCard {
  statementFees?: StatementFees;
  id: string;
  cardName: string;
  bankName: string;
  cardType: 'Debit' | 'Credit';
  currentBalance: number;
  limit?: number;
  isLimitLocked?: boolean;
  cardNumber?: string;
  isCanceled?: boolean;
  cardTheme?: string;
  isFrozen?: boolean;
  allowNegativeBalance?: boolean;
  charges?: Charge[];
  lockedAmount?: number;
  dueDate?: string;
  minPayment?: number;
  apr?: number;
  lastPaymentDate?: string;
  statementCloseDate?: string;
}

export interface CreditCard {
  id: string;
  name: string;
  balance: number; // The amount owed (liability)
  limit: number;
  dueDate: string;
  minPayment: number;
}

export interface CreditCardPurchase {
  id: string;
  cardId: string;
  amount: number;
  description: string;
  merchant: string;
  date: string;
}

export interface Income {
  id: string;
  amount: number;
  date: string;
  source: string;
  category: CategoryIncome;
  targetAccountId: string; // ID of either CashAccount or BankCard
  targetType: 'cash' | 'card';
  updated_at?: string;
  updatedAt?: string;
  created_at?: string;
  createdAt?: string;
}

export interface Expense {
  id: string;
  title: string;
  description: string;
  amount: number;
  date: string;
  category: CategoryExpense;
  paymentMethodId: string; // ID of CashAccount or BankCard
  paymentMethodType: 'cash' | 'card';
  updated_at?: string;
  updatedAt?: string;
  created_at?: string;
  createdAt?: string;
}

interface DebtPayment {
  id: string;
  debtId: string;
  amount: number;
  date: string;
  paidFromId: string;
  paidFromType: 'cash' | 'card';
  updated_at?: string;
  updatedAt?: string;
  created_at?: string;
  createdAt?: string;
}

export interface Debt {
  id: string;
  debtSource: string;
  totalAmount: number;
  remainingAmount: number;
  dueDate: string;
  notes: string;
  payments: DebtPayment[];
  accountId?: string;
  accountType?: 'cash' | 'card';
  accountName?: string;
  status?: 'Active' | 'Closed' | 'Fully Repaid';
  increaseHistory?: Array<{ id: string; amount: number; date: string; accountName?: string }>;
  updated_at?: string;
  updatedAt?: string;
}

export interface Transaction {
  id: string;
  type:
    'income' | 'expense' | 'debt_payment' | 'deposit' | 'withdrawal' | 'transfer' | 'credit_card_charge' | 'financing';
  title: string;
  amount: number;
  charge?: number; // Optional transfer fee / charge
  date: string;
  category: string;
  accountId?: string; // Cash or Card ID
  accountType?: 'cash' | 'card';
  targetAccountId?: string; // for transfer/deposit/withdrawal
  targetAccountType?: 'cash' | 'card';
  referenceId?: string; // ID of income, expense, debt payment
  updated_at?: string;
  updatedAt?: string;
  created_at?: string;
  createdAt?: string;
}

export interface AppNotification {
  id: string;
  type: 'reminder' | 'alert' | 'system';
  message: string;
  date: string;
  read: boolean;
}

export interface LoanSettlement {
  id: string;
  loanId: string;
  amount: number;
  date: string;
  receivedInId: string;
  receivedInType: 'cash' | 'card';
  receivedInName: string;
  updated_at?: string;
  updatedAt?: string;
  created_at?: string;
  createdAt?: string;
}

export interface LoanGiven {
  id: string;
  borrowerName: string;
  totalAmount: number;
  remainingAmount: number;
  dateGiven: string;
  sourceAccountId: string;
  sourceAccountType: 'cash' | 'card' | 'opening';
  sourceAccountName: string;
  status: 'Active' | 'Partially Settled' | 'Settled';
  notes: string;
  settlements: LoanSettlement[];
  updated_at?: string;
  updatedAt?: string;
  created_at?: string;
  createdAt?: string;
}

export interface Subscription {
  id: string;
  name: string;
  amount: number;
  billingCycle: 'Monthly' | 'Yearly';
  dueDate: string; // "YYYY-MM-DD" or standard calendar date
  category: CategoryExpense;
  status: 'Active' | 'Paused' | 'Cancelled';
  paymentMethodId?: string;
  paymentMethodType?: 'cash' | 'card';
  lastPaidDate?: string; // YYYY-MM-DD string
  instanceType?: string; // e.g. "Web Service", "PostgreSQL", "Background worker" etc
}

export interface Budget {
  id: string;
  category: CategoryExpense;
  limit: number;
  spent: number;
  icon: string;
  subBreakdown: { name: string; spent: number }[];
}

export interface SavingsGoal {
  id: string;
  name: string;
  target: number;
  current: number;
  targetDate: string;
}

export interface CreditCardInstallment {
  id: string;
  cardId: string;
  purchaseId: string;
  originalAmount: number;
  tenureMonths: 6 | 12 | 24 | 48;
  processingFee: number;
  monthlyPayment: number;
  startDate: string;
  status: 'active' | 'completed' | 'cancelled';
  nextPaymentDate: string;
  paymentsMade: number;
}

export interface CreditCardInstallmentPayment {
  id: string;
  installmentId: string;
  paymentNumber: number;
  amountDue: number;
  amountPaid: number;
  dueDate: string;
  paidDate?: string;
  status: 'pending' | 'paid' | 'overdue';
}

export type AppTab = 'dashboard' | 'accounts' | 'inflow_outflow' | 'budgets' | 'goals' | 'debts' | 'loans' | 'reports';

export interface TransactionUpdate {
  title: string;
  amount: number;
  date: string;
  category: string;
  accountId: string;
  accountType: 'cash' | 'card';
}

interface UserProfile {
  name: string;
  email: string;
  avatarUrl?: string;
}

export interface AppState {
  userProfile: UserProfile;
  cashAccounts: CashAccount[];
  cards: BankCard[];
  creditCards: CreditCard[];
  creditCardPurchases: CreditCardPurchase[];
  creditCardInstallments: CreditCardInstallment[];
  creditCardInstallmentPayments: CreditCardInstallmentPayment[];
  incomes: Income[];
  expenses: Expense[];
  debts: Debt[];
  transactions: Transaction[];
  notifications: AppNotification[];
  subscriptions: Subscription[];
  loansGiven: LoanGiven[];
  budgets?: Budget[];
  savingsGoals?: SavingsGoal[];
  pinCode: string;
  pinEnabled: boolean;
  currency: string;
}
