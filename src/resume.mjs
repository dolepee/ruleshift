// Read-only resume of a prospective run.
//
// Input is the run file the runner wrote: exact identifiers (topic, intent
// sequence, repayment hash, outcome sequence) and nothing that authorises a
// payment. This module only reads. It has no submit function, no client and no
// key, so there is no code path here that can send an HCS message or a payment.
//
// Readers are injected so the same logic runs against the mirror node or a
// checked-in rehearsal fixture.

import { digest } from './receipt.mjs';
import { verifyRepayment, checkActivation, verifyOutcomeRecord } from './proof.mjs';
import { consensusTime } from './hcs-adapter.mjs';
import { verifyOrder } from './hcs-intent.mjs';

const present = (v) => v !== undefined && v !== null && v !== '';
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function parseIntentRecord(record, run) {
  const failures = [];
  if (!record) return { ok: false, failures: [{ code: 'INTENT_RECORD_MISSING' }] };
  if (String(record.sequence) !== String(run.intentSequence)) {
    failures.push({ code: 'INTENT_SEQUENCE_MISMATCH', expected: String(run.intentSequence), got: String(record.sequence) });
  }
  if (!present(record.topicId) || !eq(record.topicId, run.topicId)) {
    failures.push({ code: 'INTENT_WRONG_TOPIC', got: record.topicId });
  }
  if (!present(record.payerAccountId) || !eq(record.payerAccountId, run.payer)) {
    failures.push({ code: 'INTENT_WRONG_PAYER', got: record.payerAccountId });
  }
  let parsed;
  try { parsed = JSON.parse(record.contents); } catch { return { ok: false, failures: [...failures, { code: 'INTENT_NOT_JSON' }] }; }
  if (parsed.kind !== 'INTENT') failures.push({ code: 'INTENT_WRONG_KIND', got: parsed.kind });
  const recomputed = digest(Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'digest')));
  if (parsed.digest !== recomputed) failures.push({ code: 'INTENT_BYTES_ALTERED' });
  if (present(run.intentDigest) && parsed.digest !== run.intentDigest) {
    failures.push({ code: 'INTENT_DIGEST_MISMATCH', expected: run.intentDigest, got: parsed.digest });
  }
  if (failures.length) return { ok: false, failures, parsed };
  return { ok: true, failures: [], parsed, at: record.consensusTimestamp };
}

/**
 * @param run      the saved identifiers
 * @param readers  { readIntent(sequence), readRepay(hash), readOutcome(sequence), findActivation({key,value,after}) }
 */
export async function resumeProof({ run, readers }) {
  for (const field of ['topicId', 'payer', 'contractId', 'contractEvm', 'intentSequence', 'repayHash']) {
    if (!present(run?.[field])) return { status: 'REFUSED', reason: `the run file has no ${field}` };
  }

  // 1. The intent, at its exact sequence, from its own bytes.
  let intentRecord;
  try {
    intentRecord = await readers.readIntent(run.intentSequence);
  } catch (error) {
    return { status: 'UNPROVEN', code: 'INTENT_UNREADABLE', reason: String(error).slice(0, 160), note: 'read-only; nothing was sent, retry the read later' };
  }
  const intent = parseIntentRecord(intentRecord, run);
  if (!intent.ok) return { status: 'UNPROVEN', code: 'INTENT_UNPROVEN', failures: intent.failures };
  const bound = intent.parsed;

  // 2. The repayment, against expectations re-read from the anchored intent.
  const expected = {
    hash: run.repayHash,
    contractId: bound.contractId,
    contractEvm: bound.contractEvm,
    borrower: bound.borrower,
    key: bound.proposal?.key,
    value: bound.proposal?.value,
    eta: bound.proposal?.eta,
    debt: bound.debt,
    amount: bound.amount,
    cap: bound.cap,
  };
  let repayRecord;
  try {
    repayRecord = await readers.readRepay(run.repayHash);
  } catch (error) {
    return { status: 'UNPROVEN', code: 'REPAY_UNREADABLE', reason: String(error).slice(0, 160), note: 'read-only; do not resend on an unread record' };
  }
  const repay = verifyRepayment({ record: repayRecord, expected });
  if (!repay.ok) return { status: 'UNPROVEN', code: 'REPAY_UNPROVEN', failures: repay.failures, note: 'read-only; reconcile the record, never resend' };
  // Proof compares consensus times as integers, never as strings.
  const repayAtNs = consensusTime(repayRecord.timestamp);
  if (repayAtNs === null) return { status: 'UNPROVEN', code: 'REPAY_UNPROVEN', failures: [{ code: 'REPAY_TIMESTAMP_MALFORMED', got: repayRecord.timestamp }] };

  // 3. The outcome, if it was anchored, at its exact sequence.
  let outcome = null;
  if (present(run.outcomeSequence)) {
    let outcomeRecord;
    try {
      outcomeRecord = await readers.readOutcome(run.outcomeSequence);
    } catch (error) {
      return { status: 'UNPROVEN', code: 'OUTCOME_UNREADABLE', reason: String(error).slice(0, 160) };
    }
    if (String(outcomeRecord?.sequence) !== String(run.outcomeSequence)) {
      return { status: 'UNPROVEN', code: 'OUTCOME_UNPROVEN', failures: [{ code: 'OUTCOME_SEQUENCE_MISMATCH', got: outcomeRecord?.sequence }] };
    }
    let parsed;
    try { parsed = JSON.parse(outcomeRecord.contents); } catch { return { status: 'UNPROVEN', code: 'OUTCOME_NOT_JSON' }; }
    if (present(run.outcomeDigest) && parsed.digest !== run.outcomeDigest) {
      return { status: 'UNPROVEN', code: 'OUTCOME_UNPROVEN', failures: [{ code: 'OUTCOME_DIGEST_MISMATCH' }] };
    }
    const check = verifyOutcomeRecord({
      outcome: { digest: parsed.digest, txHash: parsed.txHash },
      intentRecord: { parsed: bound },
      repayAt: repayAtNs,
      records: [outcomeRecord],
      topicId: run.topicId,
      payer: run.payer,
    });
    if (!check.ok) return { status: 'UNPROVEN', code: 'OUTCOME_UNPROVEN', failures: check.failures };
    outcome = { digest: parsed.digest, at: outcomeRecord.consensusTimestamp };
  }

  // 4. Activation, resolved only for this repayment. Missing is pending, not a lie.
  let activation;
  try {
    activation = await readers.findActivation({
      key: bound.proposal.key, value: bound.proposal.value, after: repayRecord.timestamp,
    });
  } catch (error) {
    return {
      status: 'PENDING_ACTIVATION', intentDigest: bound.digest, repayAt: repayRecord.timestamp, outcome,
      activationUnread: true,
      reason: String(error).slice(0, 160),
      note: 'the activation could not be read; this proves nothing either way and nothing should be resent',
    };
  }
  if (!activation) {
    return { status: 'PENDING_ACTIVATION', intentDigest: bound.digest, repayAt: repayRecord.timestamp, outcome, activation: null };
  }

  const checked = checkActivation({
    record: activation, repayAt: repayAtNs,
    contractEvm: bound.contractEvm, contractId: bound.contractId,
    key: bound.proposal.key, value: bound.proposal.value,
  });
  if (!checked.ok) {
    return { status: 'UNPROVEN', code: 'ACTIVATION_UNPROVEN', failures: checked.failures, note: 'the payment stands; the activation record does not satisfy its checks' };
  }
  const order = verifyOrder({
    proposalAt: bound.proposal.at,
    intentAt: intentRecord.consensusTimestamp,
    repayAt: repayRecord.timestamp,
    activationAt: activation.timestamp,
  });
  if (!order.ok) return { status: 'UNPROVEN', code: 'ORDER_VIOLATION', failures: order.failures };

  return {
    status: 'VERIFIED',
    intentDigest: bound.digest,
    intentAt: intentRecord.consensusTimestamp,
    repayAt: repayRecord.timestamp,
    amount: bound.amount,
    outcome,
    activationAt: activation.timestamp,
  };
}
