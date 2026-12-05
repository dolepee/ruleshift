// Execution and proof are separate. Execution writes the intent first, re-reads
// every guard, sends exactly one payment and persists its hash before waiting.
// Proof is then built from mirror records, never from what the sender claims.
//
// Every expectation used after the send is read back out of the anchored intent,
// so a mutated `decision` object cannot widen what the proof accepts.

import { buildIntent, buildOutcome, verifyOrder } from './hcs-intent.mjs';
import { findIntentRecord, verifyRepayment, verifyOutcomeRecord, checkActivation } from './proof.mjs';

export const ABORT = {
  HCS_INTENT_FAILED: 'HCS_INTENT_FAILED',
  INTENT_UNPROVEN: 'INTENT_UNPROVEN',
  INTENT_ORDER: 'INTENT_ORDER',
  STALE_STATE: 'STALE_STATE',
  GUARD_FAILED: 'GUARD_FAILED',
  UNKNOWN_SEND: 'UNKNOWN_SEND',
  EVIDENCE_UNSTORED: 'EVIDENCE_UNSTORED',
  PAID_BUT_UNPROVEN: 'PAID_BUT_UNPROVEN',
  OUTCOME_UNANCHORED: 'OUTCOME_UNANCHORED',
  ORDER_VIOLATION: 'ORDER_VIOLATION',
};

const required = (v) => v !== undefined && v !== null && v !== '';
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

export async function runProspective(input) {
  const { decision, context, hcs, guards, pay, store, fetchRepay, fetchActivation, now, onProgress = () => {} } = input;
  if (decision.verdict !== 'REPAY') return { status: 'NO_PAYMENT', reason: decision.verdict };

  // Pre-sign: exact expectations must exist before anything is written.
  if (!required(decision.expectedDebt) || !required(decision.amount) || !required(context.proposal.key) || !required(context.proposal.eta)) {
    return { status: 'ABORTED', code: ABORT.GUARD_FAILED, reason: 'missing expected debt, amount, key or ETA' };
  }
  // The queue is authority only through its own transaction record.
  if (!required(context.proposal.txHash) || !required(context.proposal.at) || !required(context.proposal.value)) {
    return { status: 'ABORTED', code: ABORT.GUARD_FAILED, reason: 'the queued proposal transaction hash and its consensus time are required' };
  }
  if (!/^\d+$/.test(String(decision.amount)) || BigInt(decision.amount) <= 0n) {
    return { status: 'ABORTED', code: ABORT.GUARD_FAILED, reason: 'repayment must be a positive integer' };
  }
  if (!required(decision.cap) || BigInt(decision.cap) < BigInt(decision.amount)) {
    return { status: 'ABORTED', code: ABORT.GUARD_FAILED, reason: 'the cap does not cover the exact repayment' };
  }

  const intent = buildIntent({ ...context, expectedDebt: decision.expectedDebt, amount: decision.amount, cap: decision.cap, decision });
  // Progress reporting is a convenience for the resume file. It must never turn
  // a completed step into a failure: the fsynced store row is the real handle.
  const progress = async (event) => { try { await onProgress(event); } catch { /* keep going */ } };

  // 1. Intent on the trusted topic. The receipt names the exact sequence; that
  //    number is the only claim about where our bytes landed.
  let submitted;
  try {
    submitted = await hcs.submit(intent);
  } catch (error) {
    return { status: 'ABORTED', code: ABORT.HCS_INTENT_FAILED, intent, error: String(error).slice(0, 160) };
  }
  if (!required(submitted?.sequence)) {
    return { status: 'ABORTED', code: ABORT.INTENT_UNPROVEN, intent, note: 'the intent was submitted but the receipt named no topic sequence; reconcile the topic, do not resend' };
  }

  // 2. Wait for that exact sequence and prove its bytes, payer and topic. A
  //    healthy-looking topic listing is not proof that this message is indexed.
  let records;
  try {
    records = await hcs.readSequence(submitted.sequence);
  } catch (error) {
    return {
      status: 'ABORTED', code: ABORT.INTENT_UNPROVEN, intent, sequence: String(submitted.sequence),
      note: `the intent was submitted at sequence ${submitted.sequence} but those bytes are not indexed yet; reconcile by sequence, do not resend`,
      error: String(error).slice(0, 160),
    };
  }
  const found = findIntentRecord(intent, records, { topicId: context.topicId, payer: context.payer });
  if (!found.ok) return { status: 'ABORTED', code: ABORT.INTENT_UNPROVEN, intent, sequence: String(submitted.sequence), failures: found.failures };
  if (String(found.record?.sequence) !== String(submitted.sequence)) {
    return { status: 'ABORTED', code: ABORT.INTENT_UNPROVEN, intent, sequence: String(submitted.sequence), failures: [{ code: 'SEQUENCE_MISMATCH', got: found.record?.sequence }] };
  }
  await progress({ stage: 'INTENT_ANCHORED', topicId: context.topicId, payer: context.payer, sequence: String(submitted.sequence), digest: intent.digest, at: found.record.consensusTimestamp });

  // 3. The queued change must precede the intent, by the queue transaction's
  //    own consensus time as bound into the intent.
  const queueFirst = verifyOrderPart(intent.proposal.at, found.record.consensusTimestamp);
  if (!queueFirst) return { status: 'ABORTED', code: ABORT.INTENT_ORDER, intent, proposalAt: intent.proposal.at, intentAt: found.record.consensusTimestamp };

  // 4. Re-read every guard after the intent finalises. A read error is not a pass.
  let fresh;
  try {
    fresh = await guards.recheck();
  } catch (error) {
    return { status: 'ABORTED', code: ABORT.STALE_STATE, intent, reason: 'guard re-read failed', error: String(error).slice(0, 160) };
  }
  const guardFailure = compareGuards(fresh, intent);
  if (!fresh || fresh.ok !== true) return { status: 'ABORTED', code: ABORT.STALE_STATE, intent, reason: fresh?.reason ?? 'guard recheck not ok' };
  if (guardFailure) return { status: 'ABORTED', code: ABORT.GUARD_FAILED, intent, reason: guardFailure };

  // 5. One payment. The hash is persisted before the receipt is awaited, so an
  //    error afterwards is "unknown", never "did not happen".
  let hash;
  try {
    hash = await pay(intent.amount);
  } catch (error) {
    return { status: 'UNKNOWN_SEND', code: ABORT.UNKNOWN_SEND, intent, error: String(error).slice(0, 160), note: 'reconcile with the mirror; do not resend' };
  }
  if (!hash) return { status: 'UNKNOWN_SEND', code: ABORT.UNKNOWN_SEND, intent, note: 'no hash returned; reconcile, do not resend' };
  await progress({ stage: 'PAID', txHash: hash, amount: intent.amount });

  // The send happened. From here every failure is reported with the known hash.
  try {
    await store.persist({ hash, intentDigest: intent.digest, at: new Date(now ?? Date.now()).toISOString() });
  } catch (error) {
    return {
      status: 'PAID_BUT_UNPROVEN', code: ABORT.EVIDENCE_UNSTORED, intent, txHash: hash,
      note: 'the payment was sent but its evidence record could not be persisted; reconcile from the mirror with this hash, never resend',
      error: String(error).slice(0, 160),
    };
  }

  // Expectations come from the anchored intent, not from the caller's object.
  const expected = {
    hash,
    contractId: intent.contractId,
    contractEvm: intent.contractEvm,
    borrower: intent.borrower,
    key: intent.proposal.key,
    value: intent.proposal.value,
    eta: intent.proposal.eta,
    debt: intent.debt,
    amount: intent.amount,
    cap: intent.cap,
  };

  // 6. Prove the payment from its own record.
  let repayRecord;
  try {
    repayRecord = await fetchRepay(hash);
  } catch (error) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, note: 'the payment hash exists but its record could not be read; reconcile, do not resend', error: String(error).slice(0, 160) };
  }
  const repay = verifyRepayment({ record: repayRecord, expected });
  if (!repay.ok) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, failures: repay.failures, note: 'the payment hash exists; do not resend, reconcile the record instead' };
  }
  await progress({ stage: 'REPAY_PROVEN', txHash: hash, at: repayRecord.timestamp });

  // 7. Outcome, linked to the intent and to that transaction.
  const outcome = buildOutcome({ intent, tx: { hash, amount: repayRecord.amount, repaid: repayRecord.log, debtAfter: repayRecord.debtAfter }, observedAt: new Date(now ?? Date.now()).toISOString() });
  let sentOutcome;
  try {
    sentOutcome = await hcs.submit(outcome);
  } catch (error) {
    return { status: 'OUTCOME_UNANCHORED', code: ABORT.OUTCOME_UNANCHORED, intent, txHash: hash, outcome, note: 'payment stands; re-anchor the outcome, never re-pay', error: String(error).slice(0, 160) };
  }
  if (!required(sentOutcome?.sequence)) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, outcome, note: 'the outcome was submitted but its receipt named no sequence; reconcile the topic, never re-pay' };
  }

  let after;
  try {
    after = await hcs.readSequence(sentOutcome.sequence);
  } catch (error) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, outcome, sequence: String(sentOutcome.sequence), note: 'the outcome was submitted but those bytes are not indexed yet; reconcile by sequence, never re-pay', error: String(error).slice(0, 160) };
  }
  const outcomeCheck = verifyOutcomeRecord({ outcome, intentRecord: { ...found, parsed: found.parsed }, repayAt: repay.at, records: after, topicId: context.topicId, payer: context.payer });
  if (!outcomeCheck.ok) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, outcome, failures: outcomeCheck.failures };
  }
  if (String(outcomeCheck.record?.sequence) !== String(sentOutcome.sequence)) {
    return { status: 'PAID_BUT_UNPROVEN', code: ABORT.PAID_BUT_UNPROVEN, intent, txHash: hash, outcome, sequence: String(sentOutcome.sequence), failures: [{ code: 'SEQUENCE_MISMATCH', got: outcomeCheck.record?.sequence }] };
  }
  await progress({ stage: 'OUTCOME_ANCHORED', sequence: String(sentOutcome.sequence), digest: outcome.digest, at: outcomeCheck.record.consensusTimestamp });

  // 8. Activation is fetched only once it exists; missing is pending, not a lie.
  let activation = { pending: true };
  if (fetchActivation) {
    let rec;
    try {
      // Only this repayment's activation can count: same key, same value, and
      // strictly after the repayment. Older activations on a reused market are
      // stale candidates, not evidence.
      rec = await fetchActivation({
        key: intent.proposal.key, value: intent.proposal.value, after: repayRecord.timestamp,
      });
    } catch (error) {
      return {
        status: 'PENDING_ACTIVATION', intent, txHash: hash, repayAt: repayRecord.timestamp, outcome,
        outcomeAt: outcomeCheck.record.consensusTimestamp, activation: null, activationUnread: true,
        note: 'the activation record could not be read; this is not proof either way, and nothing should be resent',
        error: String(error).slice(0, 160),
      };
    }
    if (rec) {
      activation = checkActivation({
        record: rec, repayAt: repay.at, contractEvm: intent.contractEvm, contractId: intent.contractId,
        key: intent.proposal.key, value: intent.proposal.value,
      });
      if (!activation.ok) {
        return {
          status: 'PAID_BUT_UNPROVEN',
          code: activation.failures.some((f) => f.code === 'ACTIVATION_BEFORE_PAYMENT') ? ABORT.ORDER_VIOLATION : ABORT.PAID_BUT_UNPROVEN,
          txHash: hash, failures: activation.failures,
          note: 'the payment moved; the activation record did not satisfy its checks',
        };
      }
      const ok = verifyOrder({ proposalAt: intent.proposal.at, intentAt: found.record.consensusTimestamp, repayAt: repayRecord.timestamp, activationAt: rec.timestamp });
      if (!ok.ok) return { status: 'PAID_BUT_UNPROVEN', code: ABORT.ORDER_VIOLATION, txHash: hash, failures: ok.failures };
    }
  }

  return {
    status: activation.pending ? 'PENDING_ACTIVATION' : 'VERIFIED',
    intent, txHash: hash, intentSequence: String(submitted.sequence), repayAt: repayRecord.timestamp,
    outcome, outcomeAt: outcomeCheck.record.consensusTimestamp, outcomeSequence: String(sentOutcome.sequence),
    activation: activation.pending ? null : activation,
  };
}

function verifyOrderPart(a, b) {
  const parse = (v) => { const m = /^(\d+)\.(\d{1,9})$/.exec(String(v ?? '')); return m ? BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0')) : null; };
  const x = parse(a), y = parse(b);
  return x !== null && y !== null && x < y;
}

/**
 * Every guard is a positive statement. Missing evidence fails; it never passes
 * by default, and the values compared are the ones the intent anchored.
 */
export function compareGuards(fresh, intent) {
  if (!fresh || fresh.ok !== true) return fresh?.reason ?? 'guard recheck not ok';
  const problems = [];

  if (!required(fresh.proposal?.key)) problems.push('proposal key missing');
  else if (!eq(fresh.proposal.key, intent.proposal.key)) problems.push('proposal key changed');

  if (fresh.proposal?.queued !== true) problems.push('proposal not queued');
  if (fresh.proposal?.used !== false) problems.push('proposal not explicitly unused');

  if (!required(fresh.proposal?.value)) problems.push('queue value missing');
  else if (String(fresh.proposal.value) !== intent.proposal.value) problems.push('queue value changed');

  if (!required(fresh.proposal?.eta)) problems.push('queue eta missing');
  else if (String(fresh.proposal.eta) !== intent.proposal.eta) problems.push('queue eta changed');

  if (!required(fresh.debt)) problems.push('debt missing');
  else if (String(fresh.debt) !== intent.debt) problems.push('debt changed');

  const age = Number(fresh.ageSeconds);
  if (!Number.isFinite(age) || age < 0 || age > 900) problems.push('debt snapshot age missing, negative or over 900s');

  if (!required(fresh.remainingCap)) problems.push('remaining cap missing');
  else {
    let cap = null;
    try { cap = BigInt(fresh.remainingCap); } catch { problems.push('remaining cap malformed'); }
    if (cap !== null) {
      if (cap < 0n) problems.push('remaining cap negative');
      if (cap < BigInt(intent.amount)) problems.push('remaining cap below the exact repayment');
    }
  }

  return problems.length ? problems.join('; ') : null;
}

/** Reconcile an uncertain send without ever resending. */
export async function reconcile(hash, fetchRepay, context) {
  if (!required(hash)) return { status: 'STILL_UNKNOWN', note: 'no hash to reconcile against' };
  let record;
  try {
    record = await fetchRepay(hash);
  } catch (error) {
    return { status: 'STILL_UNKNOWN', error: String(error).slice(0, 160) };
  }
  if (!record) return { status: 'STILL_UNKNOWN' };
  const expected = {
    hash,
    contractId: context.contractId,
    contractEvm: context.contractEvm,
    borrower: context.borrower,
    key: context.proposal?.key,
    value: context.proposal?.value,
    eta: context.proposal?.eta,
    debt: context.expectedDebt,
    amount: context.expectedAmount,
    cap: context.cap,
  };
  const v = verifyRepayment({ record, expected });
  return v.ok ? { status: 'PAID_AND_PROVEN', at: record.timestamp } : { status: 'PAID_BUT_UNPROVEN', failures: v.failures };
}
