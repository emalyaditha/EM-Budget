import type { BankCard, CategoryExpense } from '../types';

const banks: [string, RegExp][] = [
  ['Commercial Bank', /\b(?:commercial bank|combank|comb bank|com bank)\b/i],
  ['Sampath Bank', /\bsampath\b/i],
  ['Hatton National Bank', /\b(?:HNB|hatton national)\b/i],
  ['Bank of Ceylon', /\b(?:BOC|bank of ceylon)\b/i],
  ["People's Bank", /\b(?:people['’]?s bank|peoplesbank)\b/i],
  ['Seylan Bank', /\bseylan\b/i],
  ['Nations Trust Bank', /\b(?:NTB|nations trust|frimi)\b/i],
  ['NDB Bank', /\b(?:NDB|national development bank)\b/i],
  ['DFCC Bank', /\bDFCC\b/i],
  ['HSBC', /\bHSBC\b/i],
  ['Standard Chartered', /\b(?:standard chartered|SCB)\b/i],
  ['NSB', /\b(?:NSB|national savings bank)\b/i],
  ['Pan Asia Bank', /\b(?:pan asia|PABC)\b/i],
  ['Union Bank', /\bunion bank\b/i],
  ['Cargills Bank', /\bcargills bank\b/i],
  ['HDFC Bank', /\bHDFC\b/i],
  ['ICICI Bank', /\bICICI\b/i],
  ['State Bank of India', /\b(?:SBI|state bank of india)\b/i],
];
function bankName(text: string) {
  return banks.find(([, pattern]) => pattern.test(text))?.[0] ?? '';
}
export function matchCard(cards: BankCard[], bank: string, last4: string) {
  const possible = cards.filter(
    (c) =>
      !c.isCanceled &&
      !c.isFrozen &&
      (!bank ||
        (bankName(c.bankName) || c.bankName.trim().toLowerCase()) === (bankName(bank) || bank.trim().toLowerCase())) &&
      (!last4 || c.cardNumber?.replace(/\D/g, '').endsWith(last4)),
  );
  return (bank || last4) && possible.length === 1 ? possible[0].id : '';
}
function readDate(s: string) {
  const m = s.match(/\b(\d{4}|\d{1,2})[./-](\d{1,2}|[a-z]{3})[./-](\d{4}|\d{2})\b/i);
  if (!m) return '';
  const [day, year] = m[1].length === 4 ? [m[3], m[1]] : [m[1], m[3]];
  const month =
    Number(m[2]) || 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(m[2].toLowerCase()) + 1;
  const iso = [year.length === 2 ? '20' + year : year, String(month).padStart(2, '0'), day.padStart(2, '0')].join('-');
  const date = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(iso) ? iso : '';
}
export function suggestCategory(merchant: string): CategoryExpense {
  if (/\b(keells|cargills|food city|restaurant|cafe|pizza|groceries|supermarket|uber eats)\b/i.test(merchant))
    return 'Food';
  if (/\b(uber|pickme|fuel|petrol|ceypetco)\b/i.test(merchant)) return 'Transport';
  if (/\b(pharmacy|hospital|medical)\b/i.test(merchant)) return 'Medical';
  if (/\b(dialog|mobitel|electricity|water board)\b/i.test(merchant)) return 'Utilities';
  if (/\b(netflix|spotify|cinema)\b/i.test(merchant)) return 'Entertainment';
  return 'Other';
}
export function parseBankSms(raw: string) {
  if (raw.length > 2000) return null;
  // Only discard a terminal safety reminder. A code or instruction anywhere
  // else still reaches the rejection checks below.
  const text = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(?:get protected\s*[-–—:]?\s*)?do not share (?:your )?otp[.!]?$/i, '')
    .trim();
  if (
    /\b(?:otp|one[- ]time|verification code|passcode|security code|pin|declined|unsuccessful|failed|rejected|reversed|refund(?:ed)?|cancelled|canceled|pending|reversal)\b/i.test(
      text,
    )
  )
    return null;
  if (
    /\b(?:not debited|unsuccessful|not successful|was not processed|not credited|not received|do not share)\b/i.test(
      text,
    )
  )
    return null;
  const body = text
    .replace(/\bat\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\b/gi, ' ')
    .split(
      /\b(?:avail(?:able)?\.?\s*(?:bal(?:ance)?|credit|limit)|bal(?:ance)?|remaining|outstanding|ledger balance|a\/c bal)\b/i,
    )[0];
  const withdrawal = /\b(?:withdraw(?:n|al)?|wdr|w\/d|withdrew|cash w\/d|atm\s*(?:cash|wd|w\/d)|cash advance)\b/i.test(
    body,
  );
  const credit = /\b(?:credited|credit alert|received|deposit(?:ed)?|salary|inward|incoming|money in|cr)\b/i.test(body);
  const debit = /\b(?:debited|sent|outward|outgoing|money out|dr|transferred to)\b/i.test(body);
  const purchase = /\b(?:spent|purchase[d]?|paid|payment|pos|charged|used)\b/i.test(body);
  const direction = credit && debit ? '' : credit ? 'in' : debit || withdrawal || purchase ? 'out' : '';
  // A bank can tell us which way funds moved. Only the user knows why.
  const kind =
    direction === 'in'
      ? /\bsalary\b/i.test(body)
        ? 'income'
        : ''
      : direction === 'out'
        ? withdrawal || /\batm\b/i.test(body)
          ? 'withdrawal'
          : purchase && !/\b(?:loan|transfer|repayment|paid to)\b/i.test(body)
            ? 'expense'
            : ''
        : '';
  const amounts = [
    ...body.matchAll(
      /(?:\b(LKR|Rs|USD|INR|EUR|GBP|AUD|AED|JPY|SAR)(?![a-z])\.?|([$€£₹¥]))\s*:?\s*(\d(?:[\d,]*\d)?(?:\.\d+)?)/gi,
    ),
  ];
  if (amounts.length > 1 || /\b(?:balance|bal)\b.*\b(?:debited|paid|spent|purchase|withdrawal)\b/i.test(text))
    return null;
  const amountMatch = amounts[0];
  const number =
    amountMatch?.[3] ??
    body.match(
      /\b(?:amount|amt|debited by|credited by|received|sent|spent|paid)\s*[:=]?\s*(\d(?:[\d,]*\d)?(?:\.\d+)?)/i,
    )?.[1] ??
    '';
  const amount = /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d{1,2})?$/.test(number)
    ? number.replaceAll(',', '')
    : '';
  const unit = (amountMatch?.[1] || amountMatch?.[2] || '').toUpperCase();
  const currency =
    ({ RS: 'LKR', '¥': 'JPY', $: 'USD', '€': 'EUR', '£': 'GBP', '₹': 'INR' } as Record<string, string>)[unit] ?? unit;
  const last4 =
    body.match(/(?:[*x•]{2,}|\bending(?:\s+(?:in|with))?|\bcard(?: no\.?)?)\s*[-:]?\s*(\d{4})\b/i)?.[1] ?? '';
  const merchant =
    [
      ...body.matchAll(
        /\b(?:merchant(?: name)?(?:\s*[:=-]\s*|\s+)|(?:at|to|from|by)\s*[:=-]?\s+)([^,;\n]*?)(?=\s+(?:on|using|via|with|for|at|ref(?:erence)?|card|auth|txn|a\/c|LKR|Rs|USD|INR|date|time|tel|call|from|via|towards|for|approval|balance|hotline|\d{1,4}[:/-])\b|[,;]|$)/gi,
      ),
    ]
      .map((m) => m[1].replace(/[.\s-]+$/, '').trim())
      .find(
        (v) =>
          /[a-z]/i.test(v) &&
          !/\d{6}|[*•]{2}|x{3}|https?:|@|\b(?:your|account|card|LKR|USD|Rs|INR)\b/i.test(v) &&
          v.length <= 65,
      ) ?? '';
  if (!kind && !amount) return null;
  return {
    direction,
    bank: bankName(text),
    kind,
    merchant,
    amount,
    // Some ATM alerts report a combined debit. Suggest a split only for
    // this LKR pattern and let the user verify it before posting.
    atmFee:
      kind === 'withdrawal' &&
      currency === 'LKR' &&
      /\bdebited\b/i.test(body) &&
      Number(amount) >= 105 &&
      Number(amount) % 100 === 5
        ? '5.00'
        : '0.00',
    currency,
    last4,
    date: readDate(text),
    category: suggestCategory(merchant),
  };
}
