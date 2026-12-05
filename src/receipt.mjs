// Versioned decision receipts. A receipt is a claim, not an authority: nothing in
// it can authorise a payment, and building or anchoring one never triggers a
// second transfer.

import { createHash } from 'node:crypto';

export const RECEIPT_VERSION = 1;

/** Stable JSON: keys sorted, bigints as strings, so the digest is reproducible. */
export function canonical(value) {
  const sort = (v) => {
    if (v === null || typeof v !== 'object') return typeof v === 'bigint' ? v.toString() : v;
    if (Array.isArray(v)) return v.map(sort);
    return Object.keys(v).sort().reduce((acc, k) => { acc[k] = sort(v[k]); return acc; }, {});
  };
  return JSON.stringify(sort(value));
}

export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');

/** The body is everything except the digest itself. */
export function seal(body) {
  const { digest: _previous, ...rest } = body;
  const withVersion = { ...rest, v: RECEIPT_VERSION };
  return { ...withVersion, digest: digest(withVersion) };
}

export function unseal(receipt) {
  const { digest: claimed, ...rest } = receipt;
  return { ok: claimed === digest(rest), claimed, computed: digest(rest) };
}

export const noticeHash = (text) => createHash('sha256').update(text.trim()).digest('hex');

/** REPAY receipt: the decision, the exact queue, the loan, the amount, the tx. */
export function repayReceipt(input) {
  return seal({
    kind: 'REPAY',
    network: input.network,
    contract: input.contract,
    contractId: input.contractId,
    notice: { hash: noticeHash(input.noticeText), text: input.noticeText },
    extraction: input.extraction,
    queue: input.queue,
    position: input.position,
    control: input.control ?? null,
    decision: input.decision,
    observed: input.observed,
    outcome: input.outcome,
  });
}

/** HOLD receipt: the same shape without an outcome, because nothing was sent. */
export function holdReceipt(input) {
  return seal({
    kind: 'HOLD',
    network: input.network,
    contract: input.contract,
    contractId: input.contractId,
    notice: { hash: noticeHash(input.noticeText), text: input.noticeText },
    extraction: input.extraction,
    queue: input.queue,
    position: input.position,
    decision: input.decision,
    observed: input.observed,
    outcome: null,
  });
}
