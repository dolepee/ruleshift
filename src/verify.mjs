// Verifier v3. Records come from Hedera mirror contract results: exact hash,
// exact emitter, decoded calldata, decoded logs, decimal consensus timestamps.
// Ordering is strict and total; absence of any record is a rejection.

import { unseal, noticeHash } from './receipt.mjs';
import { matchedControl } from './recompute.mjs';

const TINYBAR = 10n ** 10n;
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** 1796392934.828881153 -> 1796392934828881153n. Rejects anything malformed. */
export function consensusTime(value) {
  const m = /^(\d+)\.(\d{1,9})$/.exec(String(value ?? ''));
  if (!m) return null;
  return BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0'));
}

export const HOLD_LIMITS = {
  proves: [
    'a Proposed record exists for this key, value and ETA, from this market',
    'the receipt carries no linked payment',
  ],
  cannotProve: [
    'that the decision was made at that time',
    'that the agent read that state',
    'that no other transaction, by any actor, was sent',
    'that the queue was never executed later',
  ],
};

function recordChecks(record, contractId, label, failures) {
  if (!record) { failures.push({ code: `${label}_RECORD_MISSING` }); return null; }
  if (!record.hash) failures.push({ code: `${label}_HASH_MISSING` });
  if (!record.contractId || !eq(record.contractId, contractId)) {
    failures.push({ code: `${label}_WRONG_EMITTER`, got: record.contractId });
  }
  const at = consensusTime(record.timestamp);
  if (at === null) failures.push({ code: `${label}_TIMESTAMP_MISSING_OR_MALFORMED`, got: record.timestamp });
  return at;
}

/**
 * @param receipt   sealed receipt
 * @param evidence  {
 *   contractId, network,
 *   proposal:{hash,contractId,timestamp,calldata:{key,value,eta},log:{key,value,eta}},
 *   repay?:{hash,contractId,timestamp,amount,calldata:{borrower,key,expectedDebt,expectedValue,expectedEta},log:{borrower,amount}},
 *   activation?:{hash,contractId,timestamp,calldata:{key},log:{key,value}},
 *   control?:{collateral,debt,provenance:'chain-historical'|'export'}
 * }
 */
export function verifyReceipt(receipt, evidence) {
  const failures = [];
  const notes = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });

  if (receipt?.v !== 1) fail('UNSUPPORTED_VERSION', { got: receipt?.v });
  const seal = unseal(receipt ?? {});
  if (!seal.ok) fail('DIGEST_MISMATCH', { claimed: seal.claimed, computed: seal.computed });
  else notes.push('digest is integrity only; it is not authentication');

  if (receipt?.notice?.hash !== noticeHash(receipt?.notice?.text ?? '')) fail('NOTICE_TEXT_CHANGED');
  if (!evidence) return { ok: false, status: 'REJECTED', failures: [{ code: 'CHAIN_EVIDENCE_MISSING' }], notes };

  if (!eq(evidence.contractId, receipt.contractId) || !eq(evidence.network, receipt.network)) {
    fail('CONTRACT_OR_NETWORK_MISMATCH', { expected: { contractId: receipt.contractId, network: receipt.network } });
  }

  const pAt = recordChecks(evidence.proposal, evidence.contractId, 'PROPOSAL', failures);
  if (evidence.proposal) {
    const c = evidence.proposal.calldata ?? {};
    if (!eq(c.key, receipt.queue.proposalId)) fail('PROPOSAL_KEY_MISMATCH', { got: c.key });
    if (!eq(c.value, receipt.queue.value)) fail('PROPOSAL_VALUE_MISMATCH', { got: c.value });
    if (!eq(c.eta, receipt.queue.eta)) fail('PROPOSAL_ETA_MISMATCH', { got: c.eta });
    const l = evidence.proposal.log;
    if (!l) fail('PROPOSAL_LOG_MISSING');
    else {
      if (!eq(l.key, receipt.queue.proposalId)) fail('PROPOSAL_LOG_KEY_MISMATCH', l);
      if (!eq(l.value, receipt.queue.value)) fail('PROPOSAL_LOG_VALUE_MISMATCH', l);
      if (!eq(l.eta, receipt.queue.eta)) fail('PROPOSAL_LOG_ETA_MISMATCH', l);
    }
  }

  if (receipt.kind === 'REPAY') {
    const r = evidence.repay;
    const rAt = recordChecks(r, evidence.contractId, 'REPAY', failures);

    if (r) {
      if (!eq(receipt.outcome.txHash, r.hash)) fail('OUTCOME_TX_NOT_THE_CHECKED_REPAYMENT', { receipt: receipt.outcome.txHash, checked: r.hash });
      const c = r.calldata ?? {};
      if (!c.key) fail('REPAY_CALLDATA_MISSING');
      if (!eq(c.key, receipt.queue.proposalId)) fail('REPAY_KEY_MISMATCH', { got: c.key });
      if (!eq(c.borrower, receipt.position.borrower)) fail('REPAY_BORROWER_MISMATCH', { got: c.borrower });
      if (!eq(c.expectedValue, receipt.queue.value)) fail('REPAY_VALUE_MISMATCH', { got: c.expectedValue });
      if (!eq(c.expectedEta, receipt.queue.eta)) fail('REPAY_ETA_MISMATCH', { got: c.expectedEta });
      if (!eq(c.expectedDebt, receipt.position.debt)) fail('REPAY_DEBT_MISMATCH', { got: c.expectedDebt });
      if (!eq(r.amount, receipt.outcome.amount)) fail('REPAY_AMOUNT_MISMATCH', { paid: r.amount, claimed: receipt.outcome.amount });

      // The displayed debt must follow from the amount the record shows.
      const derived = (BigInt(receipt.position.debt) - BigInt(receipt.outcome.amount)).toString();
      if (!eq(derived, receipt.outcome.debtAfter)) fail('DEBT_ARITHMETIC_MISMATCH', { derived, claimed: receipt.outcome.debtAfter });

      const l = r.log;
      if (!l) fail('REPAID_LOG_MISSING');
      else {
        if (!eq(l.amount, receipt.outcome.amount)) fail('REPAID_AMOUNT_MISMATCH', l);
        if (!eq(l.borrower, receipt.position.borrower)) fail('REPAID_BORROWER_MISMATCH', l);
      }
    }

    const aAt = recordChecks(evidence.activation, evidence.contractId, 'ACTIVATION', failures);
    if (evidence.activation) {
      if (!eq(evidence.activation.calldata?.key, receipt.queue.proposalId)) fail('ACTIVATION_KEY_MISMATCH', evidence.activation.calldata);
      // The indexed key in the event must be the same proposal, not merely present.
      if (!eq(evidence.activation.log?.key, receipt.queue.proposalId)) fail('ACTIVATION_LOG_KEY_MISMATCH', evidence.activation.log);
      if (!eq(evidence.activation.log?.value, receipt.queue.value)) fail('ACTIVATION_VALUE_MISMATCH', evidence.activation.log);
    }

    if (pAt !== null && rAt !== null && !(pAt < rAt)) fail('ORDER_PROPOSAL_NOT_BEFORE_PAYMENT', { proposal: evidence.proposal?.timestamp, repay: r?.timestamp });
    if (rAt !== null && aAt !== null && !(rAt < aAt)) fail('ORDER_PAYMENT_NOT_BEFORE_ACTIVATION', { repay: r?.timestamp, activation: evidence.activation?.timestamp });

    const control = evidence.control;
    if (!control || control.collateral === undefined) fail('CONTROL_MISSING');
    else if (control.provenance !== 'chain-historical') {
      notes.push('control loan numbers are taken from the published export, not re-read from a historical block; the matched-control argument is therefore not independently verified');
    }

    const recomputed = control && control.collateral !== undefined
      ? matchedControl({
          protectedLoan: { collateral: receipt.position.collateral, debtBefore: receipt.position.debt, debtAfter: receipt.outcome.debtAfter },
          controlLoan: { collateral: control.collateral, debtBefore: control.debt },
          thresholdBps: Number(receipt.queue.value),
          targetHfBps: Number(receipt.decision.targetHfBps ?? 10_200),
        })
      : null;
    if (recomputed) {
      if (!recomputed.loansMatched) fail('CONTROL_NOT_MATCHED');
      if (!recomputed.requiredMatchesPaid) fail('REQUIRED_NOT_PAID', recomputed);
      if (!recomputed.controlCrossedBelowOne) fail('CONTROL_NOT_THREATENED');
      if (!recomputed.protectedHeldAtOrAboveOne) fail('PROTECTED_NOT_SAFE');
    }

    const partial = control && control.provenance !== 'chain-historical';
    return {
      ok: failures.length === 0,
      status: failures.length ? 'REJECTED' : (partial ? 'VERIFIED_PARTIAL' : 'VERIFIED'),
      failures, notes, recomputed,
    };
  }

  // HOLD
  if (receipt.kind !== 'HOLD') fail('UNKNOWN_KIND', { kind: receipt.kind });
  if (receipt.outcome !== null) fail('HOLD_HAS_OUTCOME');
  if (evidence.repay) fail('HOLD_HAS_CHAIN_PAYMENT');
  // HOLD is only meaningful for the origination key, with a zero amount and the
  // origination reason; anything else is not the case this receipt claims.
  const ORIGINATION_KEY = '0xb1a3ca354b0e68f4c28dd8dcd4961f06fdc8643ac3c1e4eab532783efd77b0b5';
  if (!eq(receipt.queue.proposalId, ORIGINATION_KEY)) fail('HOLD_NOT_ORIGINATION_KEY', { got: receipt.queue.proposalId });
  if (!eq(evidence.proposal?.calldata?.key, ORIGINATION_KEY)) fail('HOLD_RECORD_NOT_ORIGINATION');
  if (!eq(receipt.decision?.reason, 'ORIGINATION_ONLY_CHANGE')) fail('HOLD_WRONG_REASON', { got: receipt.decision?.reason });
  if (!eq(receipt.decision?.amount, '0')) fail('HOLD_AMOUNT_NOT_ZERO', { got: receipt.decision?.amount });
  notes.push('proposal verified and no linked payment; this does not verify when the decision was made');

  return {
    ok: failures.length === 0,
    status: failures.length ? 'REJECTED' : 'VERIFIED_PROPOSAL',
    failures, notes,
  };
}
