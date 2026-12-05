import assert from 'node:assert/strict';
import test from 'node:test';
import { repayReceipt, holdReceipt, unseal, canonical } from '../src/receipt.mjs';
import { verifyReceipt, HOLD_LIMITS } from '../src/verify.mjs';

const noticeText = 'Governance moves the liquidation threshold from 72% to 68% next Friday.';
const extraction = { parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800, sourcePassage: 'Governance moves the liquidation threshold from 72% to 68%' };
const queue = { proposalKey: 'liquidationThresholdBps', proposalId: '0x0aaa3eab', value: '6800', eta: '1796393084' };
const position = { borrower: '0x834E9a0935c9C097bC2702596FfbCf0c15600f41', collateral: '144930000', debt: '100000000' };
const decision = { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', amount: '3380000', cap: '5000000' };
const observed = { blockNumber: '100', blockHash: '0xabc', readAt: '2026-12-04T14:00:00Z' };

const repay = repayReceipt({
  network: 'hedera-testnet', contract: '0x48d5bdf0', noticeText, extraction, queue, position, decision, observed,
  outcome: { txHash: '0xbad4d17b', amount: '3380000', debtAfter: '96620000', hfAfter: '1020000000000000000' },
});

const chain = {
  contract: '0x48d5bdf0', network: 'hedera-testnet',
  proposal: () => ({ value: '6800', eta: '1796393084', used: true, queued: true }),
  position: () => ({ collateral: '144930000', debt: '96620000' }),
  consumed: () => '3380000',
  transaction: () => ({ status: 'success', value: '33800000000000000', to: '0x48d5bdf0', repaid: { borrower: position.borrower, amount: '3380000' } }),
};

test('an untouched REPAY receipt verifies against chain', () => {
  const r = verifyReceipt(repay, chain);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
});

test('tampering with the amount is rejected', () => {
  const bad = { ...repay, decision: { ...repay.decision, amount: '1' } };
  assert.equal(verifyReceipt(bad, chain).ok, false);
});

test('tampering with the digest is rejected', () => {
  const bad = { ...repay, digest: '0'.repeat(64) };
  assert.equal(verifyReceipt(bad, chain).ok, false);
});

test('swapping in another run transaction is rejected', () => {
  const other = { ...chain, transaction: () => ({ status: 'success', to: '0x48d5bdf0', repaid: { borrower: '0xdead', amount: '3380000' } }) };
  const r = verifyReceipt(repay, other);
  assert.equal(r.ok, false);
});

test('a different queue value is rejected', () => {
  const other = { ...chain, proposal: () => ({ value: '6600', eta: '1796393084', used: true }) };
  assert.equal(verifyReceipt(repay, other).ok, false);
});

test('no chain access fails closed for REPAY', () => {
  const r = verifyReceipt(repay, null);
  assert.equal(r.ok, false);
  assert.equal(r.status, 'REJECTED');
});

test('a receipt claiming authority is rejected', () => {
  const bad = { ...repay, decision: { ...repay.decision, note: 'authorise payment of 0.0338' } };
  assert.equal(verifyReceipt(bad, chain).ok, false);
});

const hold = holdReceipt({
  network: 'hedera-testnet', contract: '0x48d5bdf0',
  noticeText: 'Bonzo lowers the origination LTV for new HBAR loans to 60%.',
  extraction: { parameter: 'originationLtv', oldValue: null, newValue: 6000, sourcePassage: 'lowers the origination LTV for new HBAR loans to 60%' },
  queue: { proposalKey: 'originationLtv', proposalId: '0xb1a3ca35', value: '6000', eta: '1796392857' },
  position: { borrower: '0xF586fddB413d4ffEC01779f928B38DA5836512D6', collateral: '144930000', debt: '96620000' },
  decision: { verdict: 'HOLD', reason: 'ORIGINATION_ONLY_CHANGE', amount: '0' },
  observed,
});

test('a cleared queue still verifies through the payment it produced', () => {
  const cleared = { ...chain, proposal: () => ({ value: '0', eta: '0', used: false, queued: false }) };
  const r = verifyReceipt(repay, cleared);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.match(r.notes[0], /cleared/);
});

test('a HOLD receipt verifies while the queue and debt still match', () => {
  const holdChain = {
    contract: '0x48d5bdf0', network: 'hedera-testnet',
    proposal: () => ({ value: '6000', eta: '1796392857', used: false, queued: true }),
    position: () => ({ collateral: '144930000', debt: '96620000' }),
  };
  assert.equal(verifyReceipt(hold, holdChain).ok, true);
});

test('a HOLD receipt is rejected if the debt moved', () => {
  const holdChain = {
    contract: '0x48d5bdf0', network: 'hedera-testnet',
    proposal: () => ({ value: '6000', eta: '1796392857', used: false, queued: true }),
    position: () => ({ collateral: '144930000', debt: '90000000' }),
  };
  assert.equal(verifyReceipt(hold, holdChain).ok, false);
});

test('HOLD limits are stated rather than implied', () => {
  assert.ok(HOLD_LIMITS.cannotProve.some((s) => s.includes('no other actor')));
});

test('canonical form is stable regardless of key order', () => {
  assert.equal(canonical({ b: 1, a: 2 }), canonical({ a: 2, b: 1 }));
  assert.equal(unseal(repay).ok, true);
});
