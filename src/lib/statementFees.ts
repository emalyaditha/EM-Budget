import type { StatementFees } from '../types';
import { interestForCycle } from './creditCards';
import { addMoney, toMinorUnits } from './money';

// Editable example supplied by the cardholder, not a verified issuer tariff.
export const sampleSampathFees: StatementFees = {
  lateFloor: 1750,
  latePercent: 5,
  advanceFloor: 500,
  advancePercent: 4.5,
  overLimit: 1000,
};
export function estimateFees(
  f: StatementFees,
  balance: number,
  apr: number,
  minimum: number,
  days: number,
  advance: number,
) {
  const fee = (amount: number, rate: number, floor: number) =>
    amount > 0 ? Math.max(toMinorUnits(floor), Math.round((toMinorUnits(amount) * rate) / 100)) / 100 : 0;
  const interest = interestForCycle(-Math.max(0, balance), apr, days);
  const late = fee(minimum, f.latePercent, f.lateFloor);
  return { interest, late, combined: addMoney(interest, late), cash: fee(advance, f.advancePercent, f.advanceFloor) };
}
