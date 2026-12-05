// Strict, read-only re-verification of a prospective HCS run.
//
//   node scripts/verify-hcs-run.mjs [path/to/run.json]
//
// The run file supplies identifiers only: topic, sequence numbers and transaction
// hashes. Every expectation is read back out of the anchored intent, never from the
// run file and never from a constant in this script. The queue transaction is
// fetched by the hash the intent itself carries.
//
// A missing or non-numeric debt, or a proposal without its queue transaction hash
// and consensus time, is a failure. `VERIFIED` is printed only when every check
// passes; anything less is `PARTIAL` (a real payment with historical timestamping
// value, not a full prospective proof) or `UNPROVEN`. Nothing is sent, and no key
// is read.

import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { readTopicMessage } from '../src/hcs-adapter.mjs';
import { decodeRepayment, decodeProposal, decodeActivation, readContractResult } from '../src/records.mjs';
import {
  verifyAnchoredIntent, expectedFromIntent, verifyRepayment, verifyOutcomeRecord,
  checkActivation, verifyFullOrder,
} from '../src/proof.mjs';

const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const runPath = process.argv[2]
  ? new URL(process.argv[2], `file://${process.cwd()}/`)
  : new URL('../evidence/run2-identifiers.json', import.meta.url);
const run = JSON.parse(readFileSync(runPath, 'utf8'));

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const LT_KEY = ethers.id('liquidationThresholdBps');

const failures = [];
const fail = (code, extra = {}) => failures.push({ code, ...extra });
const expect = (value, code, extra = {}) => {
  if (!value) fail(code, extra);
  return value;
};

// 1. The intent, at its exact sequence, from its own bytes.
const intentRead = expect(run.topicId && run.intentSeq, 'RUN_IDENTIFIERS_MISSING', { field: 'topicId/intentSeq' })
  ? await readTopicMessage(run.topicId, run.intentSeq, { attempts: 4 })
  : { ok: false, error: 'no intent identifiers' };
if (!intentRead.ok) {
  console.log(JSON.stringify({
    topic: run.topicId ?? null,
    status: 'UNPROVEN',
    fullVerification: false,
    reason: `the intent at sequence ${run.intentSeq} could not be read: ${intentRead.error}`,
  }, null, 1));
  process.exit(1);
}
const intentRecord = intentRead.record;
const intent = JSON.parse(intentRecord.contents);
// Record identity only. The strict intent check below still requires the intent
// itself to bind these values; a value taken from the run file cannot repair it.
const contractId = run.contractId ?? intent.contractId;
const contractEvm = run.market ?? intent.contractEvm;
const payer = run.payer ?? intent.submitter;

const intentCheck = verifyAnchoredIntent({
  parsed: intent,
  expected: {
    topicId: run.topicId,
    payer: run.payer,
    contractId: intent.contractId,
    contractEvm: intent.contractEvm,
    key: LT_KEY,
  },
});
const intentFailures = [...intentCheck.failures];
if (!eq(intentRecord.payerAccountId, payer)) {
  intentFailures.push({ code: 'INTENT_PAYER_MISMATCH', got: intentRecord.payerAccountId });
}
if (intent.submitter && !eq(intent.submitter, intentRecord.payerAccountId)) {
  intentFailures.push({ code: 'INTENT_SUBMITTER_NOT_PAYER', submitter: intent.submitter, payer: intentRecord.payerAccountId });
}

// 2. The queue transaction the intent names. There is no fallback to a timestamp
//    or to a hash supplied by the run file.
let queue = null;
if (intentCheck.ok) {
  const queueHash = intent.proposal.txHash;
  const queueRead = await readContractResult(queueHash, { attempts: 4 });
  if (!queueRead.ok) {
    fail('QUEUE_RECORD_UNREADABLE', { hash: queueHash, error: queueRead.error });
  } else {
    const decoded = decodeProposal(queueRead.raw, iface, {
      hash: queueRead.raw.hash,
      contractId: intent.contractId,
      contractEvm: intent.contractEvm,
      key: intent.proposal.key,
      value: intent.proposal.value,
      eta: intent.proposal.eta,
    });
    queue = decoded;
    if (!decoded.ok) fail('QUEUE_UNPROVEN', { failures: decoded.failures });
    else {
      const intentAt = (() => {
        const m = /^(\d+)\.(\d{1,9})$/.exec(String(intent.proposal.at ?? ''));
        return m ? BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0')) : null;
      })();
      if (intentAt === null || consensusNs(decoded.record.timestamp) !== intentAt) {
        fail('QUEUE_BINDING_MISMATCH', { intentAt: intent.proposal.at, recordAt: decoded.record.timestamp });
      }
    }
  }
}

function consensusNs(value) {
  const m = /^(\d+)\.(\d{1,9})$/.exec(String(value ?? ''));
  return m ? BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0')) : null;
}

// 3. The repayment, decoded from its own mirror record. The hash comes from the
//    record, not from the run file; the run file is only checked against it.
let repay = { ok: false, failures: [{ code: 'REPAY_NOT_READ' }], at: null };
let recordCheck = { ok: false, failures: [{ code: 'REPAY_NOT_READ' }] };
let repayRaw = null;
if (expect(run.repayHash, 'RUN_IDENTIFIERS_MISSING', { field: 'repayHash' })) {
  const read = await readContractResult(run.repayHash, { attempts: 6 });
  if (!read.ok) {
    fail('REPAY_RECORD_UNREADABLE', { hash: run.repayHash, error: read.error });
  } else {
    repayRaw = read.raw;
    if (!eq(read.raw.hash, run.repayHash)) fail('RUN_FILE_HASH_DIFFERS_FROM_RECORD', { run: run.repayHash, record: read.raw.hash });
    // Layer 1: the record is a real successful repay on the named market. This
    // uses identifiers only and does not depend on the intent's bad fields.
    recordCheck = decodeRepayment(read.raw, iface, {
      hash: read.raw.hash,
      contractId,
      contractEvm,
    });
    if (!recordCheck.ok) fail('REPAY_RECORD_UNPROVEN', { failures: recordCheck.failures });
    // Layer 2: every expectation comes from the anchored intent. A broken intent
    // makes this fail even when the payment itself is real.
    repay = verifyRepayment({ record: recordCheck.record, expected: expectedFromIntent(intent, { repayHash: read.raw.hash }) });
  }
}

// 4. The outcome, at its exact sequence.
let outcome = { ok: false, failures: [{ code: 'OUTCOME_NOT_READ' }] };
if (expect(run.outcomeSeq, 'RUN_IDENTIFIERS_MISSING', { field: 'outcomeSeq' })) {
  const read = await readTopicMessage(run.topicId, run.outcomeSeq, { attempts: 4 });
  if (!read.ok) {
    fail('OUTCOME_RECORD_UNREADABLE', { sequence: run.outcomeSeq, error: read.error });
  } else {
    const record = read.record;
    if (String(record.sequence) !== String(run.outcomeSeq)) fail('OUTCOME_SEQUENCE_MISMATCH', { got: record.sequence });
    let parsed = null;
    try { parsed = JSON.parse(record.contents); } catch { fail('OUTCOME_NOT_JSON'); }
    if (parsed) {
      outcome = verifyOutcomeRecord({
        outcome: { digest: parsed.digest, txHash: parsed.txHash },
        intentRecord: { parsed: intent },
        repayAt: repay.at,
        records: [record],
        topicId: run.topicId,
        payer,
      });
    }
  }
}

// 5. Activation, by the hash the run names, checked against the anchored rule.
let activation = { ok: false, pending: false, failures: [{ code: 'ACTIVATION_NOT_READ' }] };
let activationAtRaw = null;
if (expect(run.activationHash, 'RUN_IDENTIFIERS_MISSING', { field: 'activationHash' })) {
  const read = await readContractResult(run.activationHash, { attempts: 4 });
  if (!read.ok) {
    fail('ACTIVATION_RECORD_UNREADABLE', { hash: run.activationHash, error: read.error });
  } else {
    activationAtRaw = read.raw.timestamp;
    const decoded = decodeActivation(read.raw, iface, { contractId, contractEvm });
    if (!decoded.ok) fail('ACTIVATION_RECORD_UNPROVEN', { failures: decoded.failures });
    activation = checkActivation({
      record: decoded.record,
      repayAt: repay.at,
      contractEvm: intent.contractEvm,
      contractId: intent.contractId,
      key: intent.proposal?.key,
      value: intent.proposal?.value,
    });
  }
}

// 6. Order across the four consensus times, with the queue time read from the
//    queue transaction itself.
let order = { ok: false, failures: [{ code: 'ORDER_NOT_CHECKED' }] };
if (queue?.ok && repay.at !== null && outcome.record?.consensusTimestamp && activationAtRaw) {
  order = verifyFullOrder({
    proposalAt: queue.record.timestamp,
    intentAt: intentRecord.consensusTimestamp,
    repayAt: repayRaw.timestamp,
    outcomeAt: outcome.record.consensusTimestamp,
    activationAt: activationAtRaw,
  });
}

const allOk = intentFailures.length === 0 && queue?.ok === true && repay.ok && outcome.ok
  && activation.ok && order.ok;
const paymentReal = recordCheck.ok === true;
const status = allOk ? 'VERIFIED' : (paymentReal ? 'PARTIAL' : 'UNPROVEN');
const summary = [
  ...failures,
  ...intentFailures,
  ...(queue?.ok === false ? (queue.failures ?? []) : []),
  ...(repay.ok ? [] : (repay.failures ?? [])),
  ...(outcome.ok ? [] : (outcome.failures ?? [])),
  ...(activation.ok ? [] : (activation.failures ?? [])),
  ...(order.ok ? [] : (order.failures ?? [])),
];

console.log(JSON.stringify({
  topic: run.topicId,
  intentSeq: intentRecord.sequence,
  outcomeSeq: run.outcomeSeq,
  status,
  fullVerification: allOk,
  note: allOk
    ? 'full prospective verification: anchored intent, queue binding, repayment, outcome, activation and order'
    : (paymentReal
      ? 'PARTIAL is historical timestamping evidence from a real payment, not a full prospective proof; do not present it as VERIFIED'
      : 'UNPROVEN: the payment record itself could not be established'),
  intent: { ok: intentFailures.length === 0, failures: intentFailures, debt: intent.debt, amount: intent.amount, cap: intent.cap, proposal: intent.proposal },
  queue: queue ? { ok: queue.ok, failures: queue.failures, hash: queue.record?.hash, at: queue.record?.timestamp } : null,
  repayment: {
    recordOk: recordCheck.ok,
    recordFailures: recordCheck.failures,
    intentBound: repay.ok,
    intentBoundFailures: repay.failures,
    hash: repayRaw?.hash,
    at: repayRaw?.timestamp,
    amount: repayRaw ? String(repayRaw.amount) : null,
  },
  outcome: { ok: outcome.ok, failures: outcome.failures, at: outcome.record?.consensusTimestamp ?? null },
  activation: { ok: activation.ok, failures: activation.failures, at: activationAtRaw },
  order,
  failures: summary,
}, (key, value) => (typeof value === 'bigint' ? value.toString() : value), 1));

process.exit(allOk ? 0 : 1);
