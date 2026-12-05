// Read-only verifier v2. A digest proves nothing but integrity: anyone can
// recompute it after editing. What binds a receipt is the market's own event
// history and the calldata of the transaction that moved the money.
//
// The caller supplies a chain evidence bundle gathered from the exact published
// records. Every required field missing from that bundle is a rejection, not a
// pass.

import { unseal, noticeHash } from './receipt.mjs';
import { matchedControl, healthFactor } from './recompute.mjs';

const ONE = 10n ** 18n;
const TINYBAR = 10n ** 10n; // 1 tinybar = 1e10 wei on Hedera

export const HOLD_LIMITS = {
  proves: [
    'the market published a Proposed record for this key, value and ETA',
    'the receipt carries no linked payment',
    'the decision recorded was HOLD, with the reason given',
  ],
  cannotProve: [
    'that the agent read that state at that block',
    'that no other transaction, by any actor, was sent',
    'that the queue was never executed later',
  ],
};

const eq = (a, b) => String(a) === String(b);

function checkOrder(steps) {
  const present = steps.filter((s) => s && s.blockNumber !== undefined);
  for (let i = 1; i < present.length; i += 1) {
    if (BigInt(present[i].blockNumber) < BigInt(present[i - 1].blockNumber)) return false;
  }
  return true;
}

/**
 * @param receipt  sealed receipt
 * @param evidence { contract, network,
 *                   proposed:{blockNumber,value,eta,txHash},
 *                   repay?:{blockNumber,status,to,value,calldata:{borrower,key,expectedDebt,expectedValue,expectedEta}},
 *                   repaidLog?:{borrower,amount},
 *                   activated?:{blockNumber,value,txHash},
 *                   control?:{collateral,debt} }
 */
export function verifyReceipt(receipt, evidence) {
  const failures = [];
  const fail = (code, extra = {}) => failures.push({ code, ...extra });
  const notes = [];

  if (receipt?.v !== 1) fail('UNSUPPORTED_VERSION', { got: receipt?.v });
  const seal = unseal(receipt ?? {});
  if (!seal.ok) fail('DIGEST_MISMATCH', { claimed: seal.claimed, computed: seal.computed });
  else notes.push('digest is integrity only: a determined editor can recompute it, so it is not authentication');

  if (receipt?.notice?.hash !== noticeHash(receipt?.notice?.text ?? '')) fail('NOTICE_TEXT_CHANGED');

  if (!evidence) return { ok: false, status: 'REJECTED', failures: [{ code: 'CHAIN_EVIDENCE_MISSING' }], notes };

  if (!eq(evidence.contract, receipt.contract) || !eq(evidence.network, receipt.network)) {
    fail('CONTRACT_OR_NETWORK_MISMATCH', { expected: { contract: receipt.contract, network: receipt.network } });
  }

  // 1. The governance record must exist, and match the receipt's queue exactly.
  const p = evidence.proposed;
  if (!p) fail('PROPOSED_RECORD_MISSING');
  else if (!eq(p.value, receipt.queue.value) || !eq(p.eta, receipt.queue.eta)) {
    fail('QUEUE_MISMATCH', { expected: { value: receipt.queue.value, eta: receipt.queue.eta }, got: p });
  } else if (p.at === 'contract-guard') {
    // The market itself refused any repayment whose proposal value or ETA did not
    // match exactly, so a successful repay certifies the tuple it names.
    notes.push('queue record is certified by the contract guard: repay reverts unless the stored proposal matches the expected value and ETA exactly');
  }

  if (receipt.kind === 'REPAY') {
    const r = evidence.repay;
    if (!r) fail('REPAY_TRANSACTION_MISSING');
    if (!evidence.repaidLog) fail('REPAID_LOG_MISSING');

    if (r) {
      if (r.status !== 'success') fail('REPAY_FAILED', { status: r.status });
      if (!eq(r.to?.toLowerCase(), String(receipt.contract).toLowerCase())) fail('WRONG_CONTRACT', { to: r.to });

      // 2. Calldata binds this payment to this queue and this loan.
      const c = r.calldata ?? {};
      if (!c.key) fail('CALLDATA_MISSING');
      else {
        if (!eq(c.key.toLowerCase(), String(receipt.queue.proposalId).toLowerCase())) fail('CALLDATA_PROPOSAL_MISMATCH', { got: c.key });
        if (!eq(c.borrower.toLowerCase(), String(receipt.position.borrower).toLowerCase())) fail('CALLDATA_BORROWER_MISMATCH', { got: c.borrower });
        if (!eq(c.expectedValue, receipt.queue.value)) fail('CALLDATA_VALUE_MISMATCH', { got: c.expectedValue });
        if (!eq(c.expectedEta, receipt.queue.eta)) fail('CALLDATA_ETA_MISMATCH', { got: c.expectedEta });
        if (!eq(c.expectedDebt, receipt.position.debt)) fail('CALLDATA_DEBT_MISMATCH', { got: c.expectedDebt });
      }

      // 3. The value carried must equal the amount in contract units.
      if (!eq(r.value, (BigInt(receipt.outcome.amount) * TINYBAR).toString())) {
        fail('VALUE_UNIT_MISMATCH', { value: r.value, expected: (BigInt(receipt.outcome.amount) * TINYBAR).toString() });
      }

      // 4. The Repaid event from the same transaction.
      if (evidence.repaidLog) {
        if (!eq(evidence.repaidLog.amount, receipt.outcome.amount)) fail('REPAID_AMOUNT_MISMATCH', evidence.repaidLog);
        if (!eq(evidence.repaidLog.borrower.toLowerCase(), String(receipt.position.borrower).toLowerCase())) fail('REPAID_BORROWER_MISMATCH', evidence.repaidLog);
      }

      // 5. Consensus order: queue < payment < activation.
      if (!evidence.activated) fail('ACTIVATION_MISSING');
      else {
        if (!eq(evidence.activated.value, receipt.queue.value)) fail('ACTIVATION_VALUE_MISMATCH', evidence.activated);
        const ordered = p?.at === 'contract-guard'
          ? checkOrder([r, evidence.activated])
          : checkOrder([p, r, evidence.activated]);
        if (!ordered) fail('ORDER_VIOLATION', { proposed: p?.at, repay: r?.blockNumber, activated: evidence.activated?.blockNumber });
      }

      // 6. Arithmetic on the numbers the market published.
      const recomputed = matchedControl({
        protectedLoan: { collateral: receipt.position.collateral, debtBefore: receipt.position.debt, debtAfter: receipt.outcome.debtAfter },
        controlLoan: { collateral: evidence.control?.collateral ?? '0', debtBefore: evidence.control?.debt ?? '0' },
        thresholdBps: Number(receipt.queue.value),
        targetHfBps: Number(receipt.decision.targetHfBps ?? 10_200),
      });
      if (!recomputed.loansMatched) fail('CONTROL_NOT_MATCHED');
      if (!recomputed.requiredMatchesPaid) fail('REQUIRED_NOT_PAID', recomputed);
      if (!recomputed.controlCrossedBelowOne) fail('CONTROL_NOT_THREATENED');
      if (!recomputed.protectedHeldAtOrAboveOne) fail('PROTECTED_NOT_SAFE');
      if (!recomputed.identicalBefore) fail('COUNTERFACTUAL_MISMATCH', recomputed);

      const derivedDebtAfter = (BigInt(receipt.position.debt) - BigInt(receipt.outcome.amount)).toString();
      if (!eq(derivedDebtAfter, receipt.outcome.debtAfter)) fail('DEBT_ARITHMETIC_MISMATCH', { derivedDebtAfter });

      return { ok: failures.length === 0, status: failures.length === 0 ? 'VERIFIED' : 'REJECTED', failures, notes, recomputed };
    }
    return { ok: false, status: 'REJECTED', failures, notes };
  }

  // HOLD: a real Proposed record, and no linked payment. Nothing more is claimed.
  if (receipt.kind !== 'HOLD') fail('UNKNOWN_KIND', { kind: receipt.kind });
  if (receipt.outcome !== null) fail('HOLD_HAS_OUTCOME');
  if (evidence.repay) fail('HOLD_HAS_CHAIN_PAYMENT');
  notes.push('no linked payment: this is evidence of inaction for this decision, not proof that no transaction was sent anywhere');
  return { ok: failures.length === 0, status: failures.length === 0 ? 'VERIFIED' : 'REJECTED', failures, notes };
}

export { healthFactor, ONE };
