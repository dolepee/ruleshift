import assert from 'node:assert/strict';
import test from 'node:test';
import { repayReceipt, holdReceipt, seal, unseal } from '../src/receipt.mjs';
import { verifyReceipt, HOLD_LIMITS } from '../src/verify.mjs';

const noticeText = 'Governance moves the liquidation threshold from 72% to 68% next Friday.';
const queue = { proposalKey: 'liquidationThresholdBps', proposalId: '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc', value: '6800', eta: '1796393084' };
const position = { borrower: '0x834E9a0935c9C097bC2702596FfbCf0c15600f41', collateral: '144930000', debt: '100000000' };
const control = { borrower: '0x5a044bEc9dcAb9f8194EE06cFcB3D9983D347958', collateral: '144930000', debt: '100000000' };

const repay = repayReceipt({
  network: 'hedera-testnet', contract: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d', noticeText,
  extraction: { parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800 },
  queue, position, control,
  decision: { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', amount: '3380000', cap: '5000000', targetHfBps: 10_200 },
  observed: { blockNumber: '100', blockHash: '0xabc', readAt: '2026-12-04T14:00:00Z' },
  outcome: { txHash: '0xbad4d17b', amount: '3380000', debtAfter: '96620000', hfAfter: '1020000000000000000' },
});

const evidence = {
  contract: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d', network: 'hedera-testnet',
  proposed: { blockNumber: '90', value: '6800', eta: '1796393084', txHash: '0xprop' },
  repay: { blockNumber: '95', status: 'success', to: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d',
    value: (3380000n * 10n ** 10n).toString(),
    calldata: { borrower: position.borrower, key: queue.proposalId, expectedDebt: '100000000', expectedValue: '6800', expectedEta: '1796393084' } },
  repaidLog: { borrower: position.borrower, amount: '3380000' },
  activated: { blockNumber: '120', value: '6800', txHash: '0xact' },
  control: { collateral: '144930000', debt: '100000000' },
};

test('a fully evidenced REPAY verifies', () => {
  const r = verifyReceipt(repay, evidence);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.equal(r.recomputed.required, '3380000');
  assert.equal(r.recomputed.identicalBefore, true);
});

test('digest is integrity only, and an edited receipt with a fresh digest still fails', () => {
  const edited = { ...repay, outcome: { ...repay.outcome, amount: '1' } };
  const resealed = seal(edited);
  assert.equal(unseal(resealed).ok, true, 'attacker can recompute the digest');
  const r = verifyReceipt(resealed, evidence);
  assert.equal(r.ok, false);
  assert.equal(r.status, 'REJECTED');
});

test('missing chain evidence fails closed', () => {
  assert.equal(verifyReceipt(repay, null).ok, false);
  assert.equal(verifyReceipt(repay, undefined).ok, false);
});

test('absent activation is rejected', () => {
  const r = verifyReceipt(repay, { ...evidence, activated: undefined });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'ACTIVATION_MISSING'));
});

test('payment before the queue is an order violation', () => {
  const r = verifyReceipt(repay, { ...evidence, repay: { ...evidence.repay, blockNumber: '80' } });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'ORDER_VIOLATION'));
});

test('wrong calldata proposal is rejected', () => {
  const r = verifyReceipt(repay, { ...evidence, repay: { ...evidence.repay, calldata: { ...evidence.repay.calldata, key: '0xdead' } } });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'CALLDATA_PROPOSAL_MISMATCH'));
});

test('value in the wrong unit is rejected', () => {
  const r = verifyReceipt(repay, { ...evidence, repay: { ...evidence.repay, value: '3380000' } });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'VALUE_UNIT_MISMATCH'));
});

test('a control loan that was never matched is rejected', () => {
  const r = verifyReceipt(repay, { ...evidence, control: { collateral: '999', debt: '100000000' } });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'CONTROL_NOT_MATCHED'));
});

const hold = holdReceipt({
  network: 'hedera-testnet', contract: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d',
  noticeText: 'Bonzo lowers the origination LTV for new HBAR loans to 60%.',
  extraction: { parameter: 'originationLtv', oldValue: null, newValue: 6000 },
  queue: { proposalKey: 'originationLtv', proposalId: '0xb1a3ca35', value: '6000', eta: '1796392857' },
  position: { borrower: '0xF586fddB413d4ffEC01779f928B38DA5836512D6', collateral: '144930000', debt: '96620000' },
  decision: { verdict: 'HOLD', reason: 'ORIGINATION_ONLY_CHANGE', amount: '0' },
  observed: { blockNumber: '100', blockHash: '0xabc', readAt: '2026-12-04T14:00:00Z' },
});

const holdEvidence = {
  contract: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d', network: 'hedera-testnet',
  proposed: { blockNumber: '88', value: '6000', eta: '1796392857', txHash: '0xhorig' },
};

test('a HOLD receipt verifies only with its Proposed record', () => {
  assert.equal(verifyReceipt(hold, holdEvidence).ok, true);
});

test('HOLD without chain evidence fails closed', () => {
  assert.equal(verifyReceipt(hold, null).ok, false);
  assert.equal(verifyReceipt(hold, {}).ok, false);
});

test('HOLD carrying a payment is rejected', () => {
  const r = verifyReceipt(hold, { ...holdEvidence, repay: { blockNumber: '99' } });
  assert.equal(r.ok, false);
});

test('HOLD limits are stated', () => {
  assert.ok(HOLD_LIMITS.cannotProve.some((s) => s.includes('no other transaction')));
});
