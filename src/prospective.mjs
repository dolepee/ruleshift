// Execution and proof are separate. Execution writes the intent first, re-reads
// every guard, sends exactly one payment and persists its hash before waiting.
// Proof is then built from mirror records, never from what the sender claims.

import { buildIntent, buildOutcome, verifyOrder } from './hcs-intent.mjs';
import { findIntentRecord, verifyRepayment, verifyOutcomeRecord, checkActivation } from './proof.mjs';

export const ABORT = {
  HCS_INTENT_FAILED: 'HCS_INTENT_FAILED',
  INTENT_UNPROVEN: 'INTENT_UNPROVEN',
  INTENT_ORDER: 'INTENT_ORDER',
  STALE_STATE: 'STALE_STATE',
  GUARD_FAILED: 'GUARD_FAILED',
  UNKNOWN_SEND: 'UNKNOWN_SEND',
  PAID_BUT_UNPROVEN: 'PAID_BUT_UNPROVEN',
  OUTCOME_UNANCHORED: 'OUTCOME_UNANCHORED',
  ORDER_VIOLATION: 'ORDER_VIOLATION',
};

const required = (v) => v !== undefined && v !== null && v !== '';

export async function runProspective(input) {
  const { decision, context, hcs, guards, pay, store, fetchRepay, fetchActivation, now } = input;
  if (decision.verdict !== 'REPAY') return { status: 'NO_PAYMENT', reason: decision.verdict };

  // Pre-sign: exact expectations must exist before anything is written.
  if (!required(decision.expectedDebt) || !required(context.proposal.key) || !required(context.proposal.eta)) {
    return { status: 'ABORTED', code: ABORT.GUARD_FAILED, reason: 'missing expected debt, key or ETA' };
  }

  const intent = buildIntent({ ...context, amount: decision.amount, cap: decision.cap, decision });

  // 1. Intent on the trusted topic.
  try {
    await hcs.submit(intent);
  } catch (error) {
    return { status: 'ABORTED', code: ABORT.HCS_INTENT_FAILED, intent, error: String(error).slice(0, 160) };
  }

  // 2. Prove it exists on the topic with the right payer and intact bytes.
  const records = await hcs.readAll();
  const found = findIntentRecord(intent, records, { topicId: context.topicId, payer: context.payer });
  if (!found.ok) return { status: 'ABORTED', code: ABORT.INTENT_UNPROVEN, intent, failures: found.failures };

  // 3. The queued change must precede the intent.
  const queueFirst = verifyOrderPart(context.proposalAt, found.record.consensusTimestamp);
  if (!queueFirst) return { status: 'ABORTED', code: ABORT.INTENT_ORDER, intent, proposalAt: context.proposalAt, intentAt: found.record.consensusTimestamp };

  // 4. Re-read every guard after the intent finalises.
  const fresh = await guards.recheck();
  if (!fresh || fresh.ok !== true) {
    return { status: 'ABORTED', code: ABORT.STALE_STATE, intent, reason: fresh?.reason ?? 'guard-recheck-failed' };
  }
  const guardFailure = compareGuards(fresh, decision, context);
  if (guardFailure) return { status: 'ABORTED', code: ABORT.GUARD_FAILED, intent, reason: guardFailure };

  // 5. One payment. The hash is persisted before the receipt is awaited, so an
  //    error afterwards is "unknown", never "did not happen".
  let hash = null;
  try {
    hash = await pay(decision.amount);
  } catch (error) {
    return { status: 'UNKNOWN_SEND', code: ABORT.UNKNOWN_SEND, intent, error: String(error).slice(0, 160), note: 'reconcile with the mirror; do not resend' };
  }
  if (!hash) return { status: 'UNKNOWN_SEND', code: ABORT.UNKNOWN_SEND, intent, note: 'no hash returned; reconcile, do not resend' };
  await store.persist({ hash, intentDigest: intent.digest, at: new Date(now ?? Date.now()).toISOString() });

  // 6. Prove the payment from its own record.
  const repayRecord = await fetchRepay(hash);
  const repay = verifyRepayment({ record: repayRecord, contractId: context.contractId, contractEvm: context.contractEvm, borrower: context.borrower, proposal: { ...context.proposal, debt: decision.expectedDebt }, expectedAmount: decision.amount });
  if (!repay.ok) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, failures: repay.failures, note: 'the payment hash exists; do not resend, reconcile the record instead' };
  }

  // 7. Outcome, linked to the intent and to that transaction.
  const outcome = buildOutcome({ intent, tx: { hash, amount: repayRecord.amount, repaid: repayRecord.log, debtAfter: repayRecord.debtAfter }, observedAt: new Date(now ?? Date.now()).toISOString() });
  try {
    await hcs.submit(outcome);
  } catch (error) {
    return { status: 'OUTCOME_UNANCHORED', code: ABORT.OUTCOME_UNANCHORED, intent, txHash: hash, outcome, note: 'payment stands; re-anchor the outcome, never re-pay', error: String(error).slice(0, 160) };
  }

  const after = await hcs.readAll();
  const outcomeCheck = verifyOutcomeRecord({ outcome, intentRecord: { ...found, parsed: found.parsed }, repayAt: repay.at, records: after, topicId: context.topicId, payer: context.payer });
  if (!outcomeCheck.ok) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, outcome, failures: outcomeCheck.failures };
  }

  // 8. Activation is fetched only once it exists; missing is pending, not a lie.
  let activation = { pending: true };
  if (fetchActivation) {
    const rec = await fetchActivation();
    if (rec) {
      activation = checkActivation({ record: rec, repayAt: repay.at, contractEvm: context.contractEvm });
      if (!activation.ok) {
        return {
          status: 'PAID_BUT_UNPROVEN',
          code: activation.failures.some((f) => f.code === 'ACTIVATION_BEFORE_PAYMENT') ? ABORT.ORDER_VIOLATION : ABORT.PAID_BUT_UNPROVEN,
          txHash: hash, failures: activation.failures,
          note: 'the payment moved; the activation record did not satisfy its checks',
        };
      }
      const ok = verifyOrder({ proposalAt: context.proposalAt, intentAt: found.record.consensusTimestamp, repayAt: repayRecord.timestamp, activationAt: rec.timestamp });
      if (!ok.ok) return { status: 'PAID_BUT_UNPROVEN', code: ABORT.ORDER_VIOLATION, txHash: hash, failures: ok.failures };
    }
  }

  return {
    status: activation.pending ? 'PENDING_ACTIVATION' : 'VERIFIED',
    intent, txHash: hash, repayAt: repayRecord.timestamp,
    outcome, outcomeAt: outcomeCheck.record.consensusTimestamp,
    activation: activation.pending ? null : activation,
  };
}

function verifyOrderPart(a, b) {
  const parse = (v) => { const m = /^(\d+)\.(\d{1,9})$/.exec(String(v ?? '')); return m ? BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0')) : null; };
  const x = parse(a), y = parse(b);
  return x !== null && y !== null && x < y;
}

function compareGuards(fresh, decision, context) {
  if (String(fresh.debt) !== String(decision.expectedDebt)) return 'debt changed after intent';
  if (String(fresh.proposal?.value) !== String(context.proposal.value)) return 'queue value changed after intent';
  if (String(fresh.proposal?.eta) !== String(context.proposal.eta)) return 'queue eta changed after intent';
  if (fresh.proposal?.used) return 'proposal already used';
  if (fresh.lastDebtRead === undefined || fresh.lastDebtRead === null) return 'freshness missing';
  if (Number(fresh.lastDebtRead) > 900 && Number(fresh.ageSeconds ?? 0) > 900) return 'stale debt snapshot';
  if (fresh.remainingCap !== undefined && BigInt(fresh.remainingCap) < BigInt(decision.amount)) return 'cap exhausted';
  return null;
}

/** Reconcile an uncertain send without ever resending. */
export async function reconcile(hash, fetchRepay, context) {
  const record = await fetchRepay(hash);
  if (!record) return { status: 'STILL_UNKNOWN' };
  const v = verifyRepayment({ record, contractId: context.contractId, contractEvm: context.contractEvm, borrower: context.borrower, proposal: { ...context.proposal, debt: context.expectedDebt }, expectedAmount: context.expectedAmount });
  return v.ok ? { status: 'PAID_AND_PROVEN', at: record.timestamp } : { status: 'PAID_BUT_UNPROVEN', failures: v.failures };
}
