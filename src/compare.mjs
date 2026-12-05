// Read-only comparison of protective actions. Nothing is executed: it reports
// what each option would cost, what health it would project, which option is
// cheapest, and — separately — which option is actually feasible given the cap
// and any observed wallet collateral.

const BPS = 10_000n;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const hfBps = (collateral, ltBps, debt) => (debt === 0n ? null : ((collateral * BigInt(ltBps)) / debt).toString());

const nonNeg = (name, v) => {
  const b = BigInt(v);
  if (b < 0n) throw new Error(`${name} must not be negative`);
  return b;
};

/**
 * @param {{collateral: bigint|string, debt: bigint|string, nextLtBps: number|string,
 *          capTinybars: bigint|string, consumedTinybars?: bigint|string,
 *          targetHfBps?: number|string,
 *          walletCollateralTinybars?: bigint|string|null,
 *          swapQuote?: object|null, nowSeconds?: number|string,
 *          memoEffectiveTime?: number|string|null, queueEta?: number|string|null}} input
 */
export function compareProtection(input) {
  const C = nonNeg('collateral', input.collateral);
  const D = nonNeg('debt', input.debt);
  const lt = BigInt(input.nextLtBps);
  const target = BigInt(input.targetHfBps ?? 10_200);
  const cap = nonNeg('cap', input.capTinybars);
  const consumed = nonNeg('consumed', input.consumedTinybars ?? 0n);
  const now = BigInt(input.nowSeconds ?? Math.floor(Date.now() / 1000));
  if (lt <= 0n || lt > BPS) throw new Error('liquidation threshold out of range');
  if (target <= 0n) throw new Error('target health factor out of range');
  if (D === 0n) return { status: 'NO_DEBT', execution: 'NONE' };

  const availableCap = cap > consumed ? cap - consumed : 0n;
  const repayNeed = D > (C * lt) / target ? D - (C * lt) / target : 0n;
  const requiredCollateral = ceilDiv(D * target, lt);
  const topUpNeed = requiredCollateral > C ? requiredCollateral - C : 0n;

  const wallet = input.walletCollateralTinybars === undefined || input.walletCollateralTinybars === null
    ? null : nonNeg('walletCollateral', input.walletCollateralTinybars);

  const base = {
    sameAsset: true,
    assumptions: {
      position: 'OBSERVED_ONCHAIN',
      walletCollateral: wallet === null ? 'UNKNOWN' : 'OBSERVED_BALANCE',
      topUp: wallet === null ? 'HYPOTHETICAL' : 'HYPOTHETICAL_FROM_OBSERVED_BALANCE',
      swap: input.swapQuote ? 'QUOTED' : 'NONE',
    },
    inputs: { collateral: C.toString(), debt: D.toString(), nextLtBps: lt.toString(), targetHfBps: target.toString(),
      cap: cap.toString(), consumed: consumed.toString(), availableCap: availableCap.toString() },
    healthNow: hfBps(C, lt, D),
  };

  if (repayNeed === 0n) return { ...base, status: 'HOLD', reason: 'ALREADY_AT_TARGET', execution: 'NONE' };

  const repay = {
    action: 'REPAY', amountTinybars: repayNeed.toString(),
    requires: 'REPAY_CAP', withinCap: repayNeed <= availableCap,
  };
  const topUp = {
    action: 'TOP_UP', amountTinybars: topUpNeed.toString(),
    requires: 'WALLET_COLLATERAL',
    affordable: wallet === null ? null : topUpNeed <= wallet,
    walletCollateralTinybars: wallet === null ? null : wallet.toString(),
  };

  const cheapest = repayNeed <= topUpNeed
    ? { action: 'REPAY', amountTinybars: repayNeed.toString() }
    : { action: 'TOP_UP', amountTinybars: topUpNeed.toString() };

  // Feasibility is separate from cheapness. A cheaper option that the cap cannot
  // fund is not a recommendation.
  let feasible = null;
  if (repay.withinCap) feasible = { action: 'REPAY', amountTinybars: repayNeed.toString(), basis: 'WITHIN_REPAY_CAP' };
  else if (topUp.affordable === true) feasible = { action: 'TOP_UP', amountTinybars: topUpNeed.toString(), basis: 'WITHIN_OBSERVED_WALLET_COLLATERAL' };
  else if (topUp.affordable === null) feasible = null;

  const swap = checkQuote(input.swapQuote, { now, topUpNeed });
  return {
    ...base,
    status: 'COMPARED',
    repay, topUp, cheapest, feasible,
    recommendation: feasible
      ? (feasible.action === cheapest.action ? 'TAKE_CHEAPEST_FEASIBLE' : 'CHEAPEST_INFEASIBLE_TAKE_FEASIBLE')
      : 'HUMAN_REVIEW',
    humanReview: feasible ? null : {
      reason: repay.withinCap ? null : 'NO_FEASIBLE_OPTION_OBSERVED',
      requiredRepayTinybars: repayNeed.toString(),
      availableCapTinybars: availableCap.toString(),
      requiredTopUpTinybars: topUpNeed.toString(),
      walletCollateralTinybars: wallet === null ? null : wallet.toString(),
    },
    marginalPerMillionTinybars: {
      repay: (((C * lt) * 1_000_000n) / (D * D)).toString(),
      topUp: ((lt * 1_000_000n) / D).toString(),
      note: 'scaled to one million tinybars; sub-unit precision is dropped, not invented',
    },
    swap,
    execution: 'NONE',
    note: 'read-only comparison; nothing is sent. A top-up assumes collateral the wallet may not hold.',
  };
}

function checkQuote(quote, { now, topUpNeed }) {
  if (!quote) return { status: 'NONE', reason: 'NO_QUOTE' };
  const refuse = (reason, extra = {}) => ({ status: 'REFUSED', reason, ...extra });
  if (String(quote.status).toUpperCase() !== 'OK') return refuse('QUOTE_NOT_OK', { got: quote.status });
  if (quote.expiresAt === undefined || BigInt(quote.expiresAt) <= now) return refuse('QUOTE_STALE', { expiresAt: String(quote.expiresAt) });
  if (quote.assetIn === quote.assetOut) return refuse('QUOTE_SAME_ASSET');
  if (BigInt(quote.amountIn ?? 0) <= 0n || BigInt(quote.amountOut ?? 0) <= 0n) return refuse('QUOTE_AMOUNT_INVALID');
  if (topUpNeed > 0n && BigInt(quote.amountOut) < topUpNeed) {
    return refuse('QUOTE_INSUFFICIENT_OUTPUT', { needTinybars: topUpNeed.toString(), gotTinybars: String(quote.amountOut) });
  }
  return {
    status: 'QUOTED', assetIn: quote.assetIn, assetOut: quote.assetOut,
    amountIn: String(quote.amountIn), amountOut: String(quote.amountOut),
    block: String(quote.block ?? ''), expiresAt: String(quote.expiresAt),
    note: 'quote is context only; no swap is executed by this service',
  };
}
