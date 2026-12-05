// Prospective HCS intent and its linked outcome.
//
// An intent is written BEFORE any payment. It binds the market, the borrower, the
// queued rule, the exact amount in tinybars and the cap. An outcome refers to that
// intent by digest and to the real successful transaction. Neither can authorise a
// payment, and neither is a retry mechanism.

import { createHash } from 'node:crypto';
import { canonical, digest, seal } from './receipt.mjs';

export const INTENT_VERSION = 1;

export function intentDigest(intent) {
  const { digest: _d, ...rest } = intent;
  return digest(rest);
}

// Economic and queue fields are decimal integers, checked before anything is
// written. A missing snapshot must fail here rather than become the literal
// string "undefined" on a topic nobody can edit afterwards.
const decimal = (field, value) => {
  const s = String(value ?? '');
  if (!/^\d+$/.test(s) || BigInt(s) <= 0n) throw new Error(`INTENT_${field}_INVALID: ${s}`);
  return s;
};

export function buildIntent(input) {
  const proposal = input.proposal ?? {};
  return seal({
    v: INTENT_VERSION,
    kind: 'INTENT',
    network: input.network,
    topicId: input.topicId,
    submitter: input.submitter,
    market: input.market,
    contractId: input.contractId,
    contractEvm: input.contractEvm,
    borrower: input.borrower,
    proposal: {
      key: proposal.key,
      value: decimal('QUEUE_VALUE', proposal.value),
      eta: decimal('QUEUE_ETA', proposal.eta),
      // The queue transaction itself, not a caller-supplied timestamp.
      txHash: proposal.txHash,
      at: proposal.at,
    },
    debt: decimal('DEBT', input.expectedDebt),
    amount: decimal('AMOUNT', input.amount),
    cap: decimal('CAP', input.cap),
    decision: { verdict: input.decision.verdict, reason: input.decision.reason, targetHfBps: input.decision.targetHfBps },
    noticeHash: input.noticeHash,
    createdAt: input.createdAt,
    nonce: input.nonce,
  });
}

export function buildOutcome(input) {
  return seal({
    v: INTENT_VERSION,
    kind: 'OUTCOME',
    intentDigest: input.intent.digest,
    network: input.intent.network,
    market: input.intent.market,
    contractId: input.intent.contractId,
    borrower: input.intent.borrower,
    txHash: input.tx.hash,
    amount: String(input.tx.amount),
    repaidBorrower: input.tx.repaid.borrower,
    repaidAmount: String(input.tx.repaid.amount),
    debtAfter: String(input.tx.debtAfter),
    observedAt: input.observedAt,
  });
}

/** Does this outcome belong to this intent, and to the transaction it names? */
export function verifyLink(outcome, intent, tx) {
  const failures = [];
  if (outcome.intentDigest !== intent.digest) failures.push({ code: 'INTENT_DIGEST_MISMATCH' });
  if (outcome.txHash !== tx.hash) failures.push({ code: 'TX_HASH_MISMATCH' });
  if (String(outcome.amount) !== String(intent.amount)) failures.push({ code: 'AMOUNT_DIFFERS_FROM_INTENT' });
  if (String(outcome.repaidAmount) !== String(intent.amount)) failures.push({ code: 'REPAID_DIFFERS_FROM_INTENT' });
  if (outcome.borrower.toLowerCase() !== intent.borrower.toLowerCase()) failures.push({ code: 'BORROWER_MISMATCH' });
  if (outcome.repaidBorrower.toLowerCase() !== intent.borrower.toLowerCase()) failures.push({ code: 'REPAID_BORROWER_MISMATCH' });
  return { ok: failures.length === 0, failures };
}

/** Strict ordering over consensus timestamps, all four present. */
export function verifyOrder({ proposalAt, intentAt, repayAt, activationAt }) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d{1,9})$/.exec(String(v ?? ''));
    return m ? BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0')) : null;
  };
  const seq = [['proposal', proposalAt], ['intent', intentAt], ['repay', repayAt], ['activation', activationAt]].map(([k, v]) => [k, parse(v)]);
  const missing = seq.filter(([, v]) => v === null).map(([k]) => k);
  if (missing.length) return { ok: false, failures: [{ code: 'TIMESTAMP_MISSING', missing }] };
  for (let i = 1; i < seq.length; i += 1) {
    if (!(seq[i - 1][1] < seq[i][1])) return { ok: false, failures: [{ code: 'ORDER_VIOLATION', at: seq[i][0] }] };
  }
  return { ok: true, failures: [] };
}

export { canonical };
