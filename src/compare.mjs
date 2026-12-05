// Read-only comparison of protective actions. It never executes anything: it
// reports what each option would cost, what health it would project, and which
// option is cheapest on the same asset. Quotes are optional and refused unless
// fresh, unblocked and matching the exact asset pair and amount.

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
 *          targetHfBps?: number|string, availableCollateralTinybars?: bigint|string|null,
 *          swapQuote?: {assetIn: string, assetOut: string, amountIn: string, amountOut: string,
 *                       status: string, expiresAt: number|string, block: number|string} | null,
 *          nowSeconds?: number|string}} input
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

  const observed = input.availableCollateralTinybars === undefined || input.availableCollateralTinybars === null
    ? null : nonNeg('availableCollateral', input.availableCollateralTinybars);

  const base = {
    sameAsset: true,
    inputs: { collateral: C.toString(), debt: D.toString(), nextLtBps: lt.toString(), targetHfBps: target.toString(),
      cap: cap.toString(), consumed: consumed.toString(), availableCap: availableCap.toString() },
    healthNow: hfBps(C, lt, D),
  };

  if (repayNeed === 0n) {
    return { ...base, status: 'HOLD', reason: 'ALREADY_AT_TARGET', execution: 'NONE' };
  }

  const repay = {
    amountTinybars: repayNeed.toString(),
    withinCap: repayNeed <= availableCap,
    projectedHfBps: hfBps(C, lt, D - repayNeed),
  };
  const topUp = {
    amountTinybars: topUpNeed.toString(),
    source: 'HYPOTHETICAL',
    observedAvailableTinybars: observed === null ? null : observed.toString(),
    affordableFromObserved: observed === null ? null : topUpNeed <= observed,
    projectedHfBps: hfBps(C + topUpNeed, lt, D),
  };

  // Same-asset marginal quantities: what one tinybar buys in health, at the margin.
  const marginal = {
    repayPerTinybar: ((C * lt) / (D * D)).toString(),
    topUpPerTinybar: (lt / D).toString(),
  };

  // The cheaper option is the one needing fewer tinybars of the same asset.
  const cheaper = repayNeed <= topUpNeed ? 'REPAY' : 'TOP_UP';
  const executable = cheaper === 'REPAY' ? repay.withinCap : (observed === null ? null : topUp.affordableFromObserved);

  const swap = checkQuote(input.swapQuote, { now, ltTarget: topUpNeed });
  return {
    ...base,
    status: 'COMPARED',
    repay,
    topUp,
    marginal,
    cheaper,
    executable,
    swap,
    execution: 'NONE',
    note: 'read-only comparison; nothing is sent. A hypothetical top-up assumes collateral the wallet may not hold.',
  };
}

function checkQuote(quote, { now, ltTarget }) {
  if (!quote) return { status: 'NONE', reason: 'NO_QUOTE' };
  const refuse = (reason, extra = {}) => ({ status: 'REFUSED', reason, ...extra });
  if (String(quote.status).toUpperCase() !== 'OK') return refuse('QUOTE_NOT_OK', { got: quote.status });
  if (quote.expiresAt === undefined || BigInt(quote.expiresAt) <= now) return refuse('QUOTE_STALE', { expiresAt: String(quote.expiresAt) });
  if (quote.assetIn === quote.assetOut) return refuse('QUOTE_SAME_ASSET');
  if (BigInt(quote.amountIn ?? 0) <= 0n || BigInt(quote.amountOut ?? 0) <= 0n) return refuse('QUOTE_AMOUNT_INVALID');
  if (ltTarget > 0n && BigInt(quote.amountOut) < ltTarget) {
    return refuse('QUOTE_INSUFFICIENT_OUTPUT', { needTinybars: ltTarget.toString(), gotTinybars: String(quote.amountOut) });
  }
  return {
    status: 'QUOTED', assetIn: quote.assetIn, assetOut: quote.assetOut,
    amountIn: String(quote.amountIn), amountOut: String(quote.amountOut),
    block: String(quote.block ?? ''), expiresAt: String(quote.expiresAt),
    note: 'quote is context only; no swap is executed by this service',
  };
}
