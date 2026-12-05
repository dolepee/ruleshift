// Deterministic decision engine. The language model extracts a notice; this
// module decides. Nothing here can be talked into spending by a convincing memo.

import { capShortfall, requiredRepayTinybars } from './shortfall.mjs';

export const REPAY = 'REPAY';
export const HOLD = 'HOLD';
export const ESCALATE = 'ESCALATE';
export const REFUSE = 'REFUSE';

const BPS = 10_000n;

const rate = (bps) => BigInt(bps);

/**
 * @param {object} input
 * @param {{parameter: string, newValue: number|string, effectiveTime?: number}} input.notice
 * @param {{queued: boolean, value?: number|string, eta?: number, parameter?: string}} input.onchain
 * @param {{collateral: bigint, debt: bigint, liquidationThresholdBps: number}} input.position
 * @param {{maxRepayCap: bigint, targetHfBps?: number, nowSeconds?: number}} input.policy
 */
export function decide({ notice, onchain, position, policy }) {
  const targetHf = rate(policy.targetHfBps ?? 10_200);
  const now = BigInt(policy.nowSeconds ?? Math.floor(Date.now() / 1000));

  // The memo must correspond to a change that is actually queued on chain, for
  // any parameter. Nothing is believed until the chain agrees.
  if (!onchain.queued) {
    return { verdict: REFUSE, reason: 'NO_QUEUED_CHANGE' };
  }
  if (BigInt(onchain.value) !== BigInt(notice.newValue)) {
    return { verdict: REFUSE, reason: 'QUEUED_VALUE_DIFFERS_FROM_NOTICE' };
  }

  // An origination LTV governs new loans only. It cannot make an existing
  // position liquidatable, so it is verified and then ignored.
  if (notice.parameter === 'originationLtv') {
    return { verdict: HOLD, reason: 'ORIGINATION_ONLY_CHANGE' };
  }
  if (notice.parameter !== 'liquidationThresholdBps') {
    if (notice.parameter === 'borrowCap') return { verdict: HOLD, reason: 'PARAMETER_DOES_NOT_AFFECT_EXISTING_POSITIONS' };
    return { verdict: REFUSE, reason: 'UNSUPPORTED_PARAMETER' };
  }
  if (onchain.parameter !== 'liquidationThresholdBps') {
    return { verdict: REFUSE, reason: 'WRONG_QUEUE_KEY' };
  }
  if (onchain.eta !== undefined && now < BigInt(onchain.eta)) {
    // queued but not yet executable: the threat is real, the moment has not come
  }

  const nextLt = rate(notice.newValue);
  const { collateral, debt } = position;

  const ONE = 10n ** 18n;
  const hfAfter = debt === 0n ? null : (collateral * nextLt * ONE) / (debt * BPS);
  if (hfAfter !== null && hfAfter >= ONE) {
    return { verdict: HOLD, reason: 'STILL_HEALTHY_AFTER_CHANGE', hfAfter: hfAfter.toString() };
  }

  // Minimum repayment so that health factor after the change reaches the target.
  // One shared calculation with the cap advisory: floor(collateral * lt / target).
  const minRepay = requiredRepayTinybars({ collateral, debt, ltBps: nextLt, targetHfBps: targetHf });
  if (minRepay === 0n) {
    return { verdict: HOLD, reason: 'STILL_HEALTHY_AFTER_CHANGE', hfAfter: hfAfter?.toString() ?? null };
  }

  // When a verified consumption snapshot is supplied, the gate compares against
  // the remaining authorised amount. Without it the gross cap is all that is
  // known, and the advisory says so rather than implying headroom.
  const capKnown = policy.consumed !== undefined && policy.consumed !== null;
  const available = capKnown
    ? (BigInt(policy.maxRepayCap) > BigInt(policy.consumed) ? BigInt(policy.maxRepayCap) - BigInt(policy.consumed) : 0n)
    : BigInt(policy.maxRepayCap);

  if (minRepay > available) {
    // Advisory only: the verdict and the send path are unchanged. A human can see
    // what the cap buys, where it runs out, and that nothing is executed partially.
    const advisory = capShortfall({
      collateral, debt, nextLtBps: nextLt, capTinybars: policy.maxRepayCap,
      consumedTinybars: capKnown ? policy.consumed : 0n, targetHfBps: targetHf,
      basis: capKnown ? 'REMAINING_CAP' : 'GROSS_CAP',
    });
    return {
      verdict: ESCALATE, reason: capKnown ? 'ABOVE_REMAINING_CAP' : 'ABOVE_CAP',
      minRepay: minRepay.toString(), cap: policy.maxRepayCap.toString(), advisory,
    };
  }

  return { verdict: REPAY, reason: 'QUEUED_THREAT_WITHIN_CAP', minRepay: minRepay.toString(), hfAfter: hfAfter?.toString() ?? null };
}
