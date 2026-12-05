// Deterministic decision engine. The language model extracts a notice; this
// module decides. Nothing here can be talked into spending by a convincing memo.

import { capShortfall } from './shortfall.mjs';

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
  // HF (1e18 units) = collateral * lt * 1e18 / (debt * BPS). Solving for the debt
  // that lands exactly on the target gives maxDebt = collateral * lt / targetHf.
  const maxDebt = (collateral * nextLt) / targetHf;
  const minRepay = debt > maxDebt ? debt - maxDebt : 0n;
  if (minRepay === 0n) {
    return { verdict: HOLD, reason: 'STILL_HEALTHY_AFTER_CHANGE', hfAfter: hfAfter?.toString() ?? null };
  }

  if (minRepay > policy.maxRepayCap) {
    // Advisory only: the verdict and the send path are unchanged. A human can see
    // what the cap buys, where it runs out, and that nothing is executed partially.
    const advisory = policy.consumed !== undefined
      ? capShortfall({
        collateral, debt, nextLtBps: nextLt, capTinybars: policy.maxRepayCap,
        consumedTinybars: policy.consumed, targetHfBps: targetHf,
      })
      : capShortfall({ collateral, debt, nextLtBps: nextLt, capTinybars: policy.maxRepayCap, targetHfBps: targetHf });
    return {
      verdict: ESCALATE, reason: 'ABOVE_CAP', minRepay: minRepay.toString(),
      cap: policy.maxRepayCap.toString(), advisory,
    };
  }

  return { verdict: REPAY, reason: 'QUEUED_THREAT_WITHIN_CAP', minRepay: minRepay.toString(), hfAfter: hfAfter?.toString() ?? null };
}
