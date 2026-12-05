// Read-only verifier. It never signs, never sends, and fails closed: if a chain
// check cannot be performed, the result is UNVERIFIED rather than a pass.

import { unseal, noticeHash } from './receipt.mjs';

const codes = {
  DIGEST: 'DIGEST_MISMATCH',
  VERSION: 'UNSUPPORTED_VERSION',
  NOTICE: 'NOTICE_TEXT_CHANGED',
  MARKET: 'CONTRACT_OR_NETWORK_MISMATCH',
  QUEUE: 'QUEUE_MISMATCH',
  POSITION: 'POSITION_MISMATCH',
  OUTCOME: 'OUTCOME_MISMATCH',
  CONSENT: 'AUTHORITY_CLAIMED',
  MISSING: 'CHAIN_PROOF_MISSING',
};

const eq = (a, b) => String(a) === String(b);

/**
 * @param receipt  the JSON receipt
 * @param chain    optional read-only adapter:
 *                 { contract, network,
 *                   proposal(key) -> {value, eta, used, queued},
 *                   position(addr) -> {collateral, debt},
 *                   consumed(addr, key) -> string,
 *                   transaction(hash) -> {status, value, to, repaid:{borrower, amount}|null} }
 */
export function verifyReceipt(receipt, chain) {
  const failures = [];
  let receiptQueueCleared = false;
  const fail = (reason, extra = {}) => failures.push({ code: codes[reason] ?? reason, ...extra });

  if (receipt?.v !== 1) fail('VERSION', { got: receipt?.v });
  const seal = unseal(receipt ?? {});
  if (!seal.ok) fail('DIGEST', { claimed: seal.claimed, computed: seal.computed });

  if (receipt?.notice?.hash !== noticeHash(receipt?.notice?.text ?? '')) fail('NOTICE');

  // A receipt must never be mistaken for a permission.
  const text = JSON.stringify(receipt ?? {}).toLowerCase();
  for (const word of ['authorise', 'authorize', 'approve', 'allow payment', 'permission to pay']) {
    if (text.includes(word)) fail('CONSENT', { word });
  }

  const kind = receipt?.kind;
  if (kind !== 'REPAY' && kind !== 'HOLD') fail('VERSION', { kind });

  if (chain) {
    if (!eq(chain.contract, receipt.contract) || !eq(chain.network, receipt.network)) {
      fail('MARKET', { expected: { contract: receipt.contract, network: receipt.network } });
    } else {
      const reads = chain.proposal(receipt.queue.proposalKey);
      // After activation the market clears the proposal tuple. When that has
      // happened the queue can no longer be re-proved, and the receipt is bound
      // by the payment itself: consumed amount, Repaid event and debt.
      if (reads.queued || reads.used) {
        if (!eq(reads.value, receipt.queue.value) || !eq(reads.eta, receipt.queue.eta)) {
          fail('QUEUE', { expected: { value: receipt.queue.value, eta: receipt.queue.eta }, got: reads });
        }
      } else {
        receiptQueueCleared = true;
      }
      if (kind === 'REPAY') {
        if (!reads.used && !receiptQueueCleared) fail('QUEUE', { used: false });
        const pos = chain.position(receipt.position.borrower);
        if (!eq(pos.debt, receipt.outcome.debtAfter)) fail('POSITION', { expected: receipt.outcome.debtAfter, got: pos.debt });
        const consumed = chain.consumed(receipt.position.borrower, receipt.queue.proposalKey);
        if (!eq(consumed, receipt.outcome.amount)) fail('OUTCOME', { consumed, amount: receipt.outcome.amount });
        const tx = chain.transaction(receipt.outcome.txHash);
        if (!tx || tx.status !== 'success' || !tx.repaid) fail('OUTCOME', { tx });
        else if (!eq(tx.repaid.amount, receipt.outcome.amount) || !eq(tx.repaid.borrower, receipt.position.borrower)) {
          fail('OUTCOME', { repaid: tx.repaid });
        }
        if (tx && tx.to && tx.to.toLowerCase() !== String(receipt.contract).toLowerCase()) fail('OUTCOME', { to: tx.to });
      } else {
        const pos = chain.position(receipt.position.borrower);
        if (!eq(pos.debt, receipt.position.debt)) fail('POSITION', { expected: receipt.position.debt, got: pos.debt });
        if (reads.used) fail('QUEUE', { note: 'holding receipt points at a proposal that was executed' });
      }
    }
  } else if (kind === 'REPAY') {
    // Without chain access a REPAY receipt is a claim. Fail closed.
    fail('MISSING');
  }

  return {
    ok: failures.length === 0,
    failures,
    status: failures.length === 0 ? 'VERIFIED' : 'REJECTED',
    notes: receiptQueueCleared
      ? ['the market cleared this proposal after execution, so the queue is bound through the payment, not the live tuple']
      : [],
  };
}

/** What a HOLD receipt can and cannot prove, stated once, used everywhere. */
export const HOLD_LIMITS = {
  proves: [
    'the agent read this notice and this queue at the stated block',
    'the decision recorded was HOLD, with the reason given',
    'no payment hash is attached to this decision',
  ],
  cannotProve: [
    'that no other actor sent a transaction',
    'that the queue was never executed later',
    'that the agent did not decide differently somewhere else',
  ],
};
