// Deterministic cap-shortfall explanation.
//
// Shares the decision engine's arithmetic exactly: floor(collateral * lt / target)
// is computed once, the same way decide() computes it, so the two can never drift.
// Integer arithmetic only; no model, no execution, and no claim that a plan was
// carried out.

/** The single calculation both the decision and the advisory use. */
export function requiredRepayTinybars({ collateral, debt, ltBps, targetHfBps }) {
  const C = BigInt(collateral);
  const D = BigInt(debt);
  const maxDebtAtTarget = (C * BigInt(ltBps)) / BigInt(targetHfBps);
  return D > maxDebtAtTarget ? D - maxDebtAtTarget : 0n;
}

const assertNonNegative = (name, value) => {
  const v = BigInt(value);
  if (v < 0n) throw new Error(`${name} must not be negative: ${v}`);
  return v;
};

/**
 * @param {{collateral: bigint|string, debt: bigint|string, nextLtBps: number|string,
 *          capTinybars: bigint|string, consumedTinybars?: bigint|string,
 *          targetHfBps?: number|string}} input
 */
export function capShortfall({ collateral, debt, nextLtBps, capTinybars, consumedTinybars = 0n, targetHfBps = 10_200, basis = 'REMAINING_CAP' }) {
  const C = assertNonNegative('collateral', collateral);
  const D = assertNonNegative('debt', debt);
  const lt = BigInt(nextLtBps);
  const target = BigInt(targetHfBps);
  const cap = assertNonNegative('cap', capTinybars);
  const consumed = assertNonNegative('consumed', consumedTinybars);
  if (lt <= 0n || lt > 10_000n) throw new Error(`liquidation threshold out of range: ${lt}`);
  if (target <= 0n) throw new Error(`target health factor out of range: ${target}`);

  // The remaining authorised amount, not the gross cap.
  const available = cap > consumed ? cap - consumed : 0n;

  // Exactly decide()'s calculation, through the one shared function.
  const requiredRepay = requiredRepayTinybars({ collateral: C, debt: D, ltBps: lt, targetHfBps: target });
  const hfBps = (debtAfter) => (debtAfter === 0n ? null : ((C * lt) / debtAfter).toString());

  if (requiredRepay === 0n) {
    return {
      requiredRepayTinybars: '0', availableCapTinybars: available.toString(), capBasis: basis, capCoversRequired: true,
      projectedDebtTinybars: D.toString(), projectedHfBps: hfBps(D),
      shortfallTinybars: '0', execution: 'NONE_NECESSARY', reason: 'ALREADY_AT_TARGET',
    };
  }
  if (requiredRepay <= available) {
    return {
      requiredRepayTinybars: requiredRepay.toString(), availableCapTinybars: available.toString(), capBasis: basis, capCoversRequired: true,
      projectedDebtTinybars: (D - requiredRepay).toString(), projectedHfBps: hfBps(D - requiredRepay),
      shortfallTinybars: '0', execution: 'REPAY_WITHIN_CAP', reason: 'WITHIN_CAP',
      note: 'this is the plan the cap allows; it is not evidence that a payment was made',
    };
  }

  // Nothing is sent at all: the market reverts AboveCap and no safe partial size
  // exists here. The projection assumes the whole remaining cap, which is bound.
  const debtAtCap = D - available;
  return {
    requiredRepayTinybars: requiredRepay.toString(), availableCapTinybars: available.toString(), capBasis: basis, capCoversRequired: false,
    projectedDebtTinybars: debtAtCap.toString(), projectedHfBps: hfBps(debtAtCap),
    targetHfBps: target.toString(), shortfallTinybars: (requiredRepay - available).toString(),
    execution: 'NONE', reason: 'CAP_BELOW_REQUIRED',
    note: 'No partial repayment is executed: the remaining cap does not reach the target health factor.',
  };
}
