// The prospective flow. Intent first, then a strict guard re-read, then exactly one
// payment, then an outcome. Any failure stops the flow; nothing retries a payment to
// repair a receipt.

import { buildIntent, buildOutcome, verifyLink, verifyOrder } from './hcs-intent.mjs';

export const ABORT = {
  HCS_INTENT_FAILED: 'HCS_INTENT_FAILED',
  STALE_STATE: 'STALE_STATE',
  GUARD_FAILED: 'GUARD_FAILED',
  OUTCOME_UNANCHORED: 'OUTCOME_UNANCHORED',
  ORDER_VIOLATION: 'ORDER_VIOLATION',
};

/**
 * @param input.decision  {verdict:'REPAY', reason, amount, cap, targetHfBps}
 * @param input.context   {network, topicId, submitter, market, contractId, borrower, proposal:{key,value,eta}, noticeHash, createdAt, nonce}
 * @param input.hcs       { submit(topicId, message) -> {at} | throws }
 * @param input.guards.recheck() -> {ok, reason?, debt, proposal:{value,eta,used}, lastDebtRead}
 * @param input.pay       (amountTinybar) -> {hash, amount, repaid:{borrower,amount}, debtAfter, at}
 */
export async function runProspective(input) {
  const { decision, context, hcs, guards, pay, now } = input;

  if (decision.verdict !== 'REPAY') return { status: 'NO_PAYMENT', reason: decision.verdict };

  const intent = buildIntent({ ...context, amount: decision.amount, cap: decision.cap, decision });

  // 1. Intent first. No intent, no money.
  let intentAt;
  try {
    const s = await hcs.submit(context.topicId, JSON.stringify(intent));
    intentAt = s?.at;
    if (!intentAt) throw new Error('no consensus timestamp');
  } catch (error) {
    return { status: 'ABORTED', code: ABORT.HCS_INTENT_FAILED, intent, error: String(error).slice(0, 160) };
  }

  // 2. Re-read every guard after the intent finalises. Stale or changed state stops
  //    the flow; it never falls through to a payment.
  const fresh = await guards.recheck();
  if (!fresh?.ok) {
    return { status: 'ABORTED', code: ABORT.STALE_STATE, intent, intentAt, reason: fresh?.reason ?? 'guard-recheck-failed' };
  }
  if (String(fresh.debt) !== String(decision.expectedDebt) && decision.expectedDebt !== undefined) {
    return { status: 'ABORTED', code: ABORT.GUARD_FAILED, intent, intentAt, reason: 'debt changed after intent' };
  }
  if (String(fresh.proposal.value) !== String(context.proposal.value) || String(fresh.proposal.eta) !== String(context.proposal.eta) || fresh.proposal.used) {
    return { status: 'ABORTED', code: ABORT.GUARD_FAILED, intent, intentAt, reason: 'queue changed after intent' };
  }

  // 3. Exactly one payment.
  const tx = await pay(decision.amount);
  if (!tx?.hash) return { status: 'ABORTED', code: ABORT.GUARD_FAILED, intent, intentAt, reason: 'payment returned no transaction' };

  const outcome = buildOutcome({ intent, tx, observedAt: new Date(now ?? Date.now()).toISOString() });
  const link = verifyLink(outcome, intent, tx);
  if (!link.ok) return { status: 'ABORTED', code: ABORT.GUARD_FAILED, intent, intentAt, outcome, failures: link.failures };

  // 4. Anchor the outcome. If this fails, the payment stands and nothing retries it.
  try {
    const s = await hcs.submit(context.topicId, JSON.stringify(outcome));
    if (!s?.at) throw new Error('no consensus timestamp');
    const order = verifyOrder({ proposalAt: context.proposalAt, intentAt, repayAt: tx.at, activationAt: context.activationAt });
    if (!order.ok) return { status: 'ABORTED', code: ABORT.ORDER_VIOLATION, intent, intentAt, outcome, orderAt: s.at, failures: order.failures };
    return { status: 'VERIFIED', intent, intentAt, outcome, outcomeAt: s.at, txHash: tx.hash };
  } catch (error) {
    return {
      status: 'OUTCOME_UNANCHORED', code: ABORT.OUTCOME_UNANCHORED,
      intent, intentAt, outcome, txHash: tx.hash,
      note: 'the payment is real and was not retried; the outcome record is missing and must be re-anchored, not re-paid',
      error: String(error).slice(0, 160),
    };
  }
}
