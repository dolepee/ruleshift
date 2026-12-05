// Recompute the rule effect from market state, not from our own receipt. These
// functions take chain numbers only; they never read the agent's log.

const BPS = 10_000n;
const ONE = 10n ** 18n;

/** Health factor in 1e18 units: collateral * threshold / debt. */
export function healthFactor(collateral, debt, thresholdBps) {
  if (debt === 0n) return null;
  return (collateral * BigInt(thresholdBps) * ONE) / (debt * BPS);
}

/** The repayment required to reach `targetHfBps` at the new threshold. */
export function requiredRepayment(collateral, debtBefore, thresholdBps, targetHfBps) {
  const maxDebt = (collateral * BigInt(thresholdBps)) / BigInt(targetHfBps);
  return debtBefore > maxDebt ? debtBefore - maxDebt : 0n;
}

/**
 * The matched-control argument, computed rather than asserted: two identical
 * loans, one repayment, and the counterfactual the control loan actually
 * demonstrates.
 */
export function matchedControl({ protectedLoan, controlLoan, thresholdBps, targetHfBps }) {
  const p = { collateral: BigInt(protectedLoan.collateral), debtBefore: BigInt(protectedLoan.debtBefore), debtAfter: BigInt(protectedLoan.debtAfter) };
  const c = { collateral: BigInt(controlLoan.collateral), debtBefore: BigInt(controlLoan.debtBefore) };

  const protectedNow = healthFactor(p.collateral, p.debtAfter, thresholdBps);
  const controlNow = healthFactor(c.collateral, c.debtBefore, thresholdBps);
  const protectedCounterfactual = healthFactor(p.collateral, p.debtBefore, thresholdBps);
  const needed = requiredRepayment(p.collateral, p.debtBefore, thresholdBps, targetHfBps);
  const paid = p.debtBefore - p.debtAfter;

  return {
    loansMatched: p.collateral === c.collateral && p.debtBefore === c.debtBefore,
    protectedNow: protectedNow?.toString() ?? null,
    controlNow: controlNow?.toString() ?? null,
    protectedCounterfactual: protectedCounterfactual?.toString() ?? null,
    required: needed.toString(),
    actuallyPaid: paid.toString(),
    requiredMatchesPaid: needed === paid,
    controlCrossedBelowOne: controlNow !== null && controlNow < ONE,
    protectedHeldAtOrAboveOne: protectedNow !== null && protectedNow >= ONE,
    counterfactualWouldHaveCrossed: protectedCounterfactual !== null && protectedCounterfactual < ONE,
    identicalBefore: protectedCounterfactual?.toString() === controlNow?.toString(),
  };
}
