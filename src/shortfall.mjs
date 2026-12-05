// Deterministic cap-shortfall explanation.
//
// When the repayment that would reach the target health factor exceeds the
// market's authorised cap, this says exactly what the cap buys, where it falls
// short, and that nothing is executed partially. Integer arithmetic only: the
// same inputs always produce the same numbers, and no model is involved.

const BPS = 10_000n;

const hfBps = (collateral, ltBps, debt) => (debt === 0n ? null : (collateral * BigInt(ltBps)) / debt);

/**
 * @param {{collateral: bigint|string, debt: bigint|string, nextLtBps: number|string,
 *          capTinybars: bigint|string, targetHfBps?: number|string}} input
 */
export function capShortfall({ collateral, debt, nextLtBps, capTinybars, targetHfBps = 10_200 }) {
  const C = BigInt(collateral);
  const D = BigInt(debt);
  const lt = BigInt(nextLtBps);
  const target = BigInt(targetHfBps);
  const cap = BigInt(capTinybars);
  if (lt <= 0n || lt > BPS) throw new Error(`liquidation threshold out of range: ${lt}`);
  if (target <= 0n) throw new Error(`target health factor out of range: ${target}`);

  const collateralValueAtLt = (C * lt) / BPS;         // debt that would sit at HF 1.0
  const maxDebtAtTarget = (collateralValueAtLt * BPS) / target; // debt that lands on the target
  const requiredRepay = D > maxDebtAtTarget ? D - maxDebtAtTarget : 0n;

  if (requiredRepay === 0n) {
    return {
      requiredRepayTinybars: '0',
      capCoversRequired: true,
      projectedDebtTinybars: D.toString(),
      projectedHfBps: hfBps(C, lt, D)?.toString() ?? null,
      shortfallTinybars: '0',
      execution: 'NONE_NECESSARY',
      reason: 'ALREADY_AT_TARGET',
    };
  }
  if (requiredRepay <= cap) {
    return {
      requiredRepayTinybars: requiredRepay.toString(),
      capCoversRequired: true,
      projectedDebtTinybars: (D - requiredRepay).toString(),
      projectedHfBps: hfBps(C, lt, D - requiredRepay)?.toString() ?? null,
      shortfallTinybars: '0',
      execution: 'REPAY_FULL',
      reason: 'WITHIN_CAP',
    };
  }

  // The cap is spent in full in this projection, and nothing is sent: the market
  // reverts AboveCap, and a partial payment cannot be safely sized here.
  const debtAtCap = D - cap;
  return {
    requiredRepayTinybars: requiredRepay.toString(),
    capCoversRequired: false,
    capTinybars: cap.toString(),
    projectedDebtTinybars: debtAtCap.toString(),
    projectedHfBps: hfBps(C, lt, debtAtCap)?.toString() ?? null,
    targetHfBps: target.toString(),
    shortfallTinybars: (requiredRepay - cap).toString(),
    execution: 'NONE',
    reason: 'CAP_BELOW_REQUIRED',
    note: 'No partial repayment is executed: the authorised cap does not reach the target health factor.',
  };
}
