import assert from 'node:assert/strict';
import test from 'node:test';
import { repayReceipt, holdReceipt, seal, unseal } from '../src/receipt.mjs';
import { verifyReceipt, consensusTime, HOLD_LIMITS } from '../src/verify.mjs';

const CONTRACT_ID = '0.0.11729190';
const noticeText = 'Governance moves the liquidation threshold from 72% to 68% next Friday.';
const queue = { proposalKey: 'liquidationThresholdBps', proposalId: '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc', value: '6800', eta: '1796393084' };
const position = { borrower: '0x834E9a0935c9C097bC2702596Ffbcf0c15600f41', collateral: '144930000', debt: '100000000' };

const repay = repayReceipt({
  network: 'hedera-testnet', contract: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d', contractId: CONTRACT_ID, noticeText,
  extraction: { parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800 },
  queue, position,
  control: { borrower: '0x5a04', collateral: '144930000', debt: '100000000', provenance: 'export' },
  decision: { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', amount: '3380000', cap: '5000000', targetHfBps: 10_200 },
  observed: { readAt: '2026-12-04T14:00:00Z' },
  outcome: { txHash: '0xbad4d17b', amount: '3380000', debtAfter: '96620000', hfAfter: '1020000000000000000' },
});

const evidence = {
  contractId: CONTRACT_ID, network: 'hedera-testnet',
  proposal: { hash: '0xeee90425', contractId: CONTRACT_ID, timestamp: '1796392934.828881153',
    calldata: { key: queue.proposalId, value: '6800', eta: '1796393084' },
    log: { key: queue.proposalId, value: '6800', eta: '1796393084' } },
  repay: { hash: '0xbad4d17b', contractId: CONTRACT_ID, timestamp: '1796392958.744448897', amount: '3380000',
    calldata: { borrower: position.borrower, key: queue.proposalId, expectedDebt: '100000000', expectedValue: '6800', expectedEta: '1796393084' },
    log: { borrower: position.borrower, amount: '3380000' } },
  activation: { hash: '0x04c9e48d', contractId: CONTRACT_ID, timestamp: '1796393096.979205751',
    calldata: { key: queue.proposalId }, log: { key: queue.proposalId, value: '6800' } },
  control: { collateral: '144930000', debt: '100000000', provenance: 'export' },
};

test('consensus timestamps parse strictly', () => {
  assert.equal(consensusTime('1796392934.828881153'), 1796392934828881153n);
  assert.equal(consensusTime('1796392934'), null);
  assert.equal(consensusTime('1796392934.1234567890'), null);
});

test('a fully evidenced REPAY verifies, with the control noted as export-sourced', () => {
  const r = verifyReceipt(repay, evidence);
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.equal(r.status, 'VERIFIED_PARTIAL');
  assert.match(r.notes.join(' '), /not re-read from a historical block/);
});

test('control read from a historical block gives a full verdict', () => {
  const r = verifyReceipt(repay, { ...evidence, control: { ...evidence.control, provenance: 'chain-historical' } });
  assert.equal(r.status, 'VERIFIED');
});

test('payment must come after the proposal record', () => {
  const r = verifyReceipt(repay, { ...evidence, repay: { ...evidence.repay, timestamp: '1796392900.000000000' } });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'ORDER_PROPOSAL_NOT_BEFORE_PAYMENT'));
});

test('activation must come after the payment', () => {
  const r = verifyReceipt(repay, { ...evidence, activation: { ...evidence.activation, timestamp: '1796392900.000000000' } });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'ORDER_PAYMENT_NOT_BEFORE_ACTIVATION'));
});

test('a missing record fails closed', () => {
  assert.equal(verifyReceipt(repay, null).ok, false);
  assert.equal(verifyReceipt(repay, { ...evidence, activation: null }).status, 'REJECTED');
  assert.equal(verifyReceipt(repay, { ...evidence, proposal: { ...evidence.proposal, timestamp: null } }).ok, false);
});

test('the receipt outcome must name the checked repayment', () => {
  const r = verifyReceipt(repay, { ...evidence, repay: { ...evidence.repay, hash: '0xdeadbeef' } });
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f) => f.code === 'OUTCOME_TX_NOT_THE_CHECKED_REPAYMENT'));
});

test('debt after must follow from the recorded amount', () => {
  const bad = seal({ ...repay, outcome: { ...repay.outcome, debtAfter: '96000000' } });
  const r = verifyReceipt(bad, evidence);
  assert.ok(r.failures.some((f) => f.code === 'DEBT_ARITHMETIC_MISMATCH'));
});

test('a record from another emitter is rejected', () => {
  const r = verifyReceipt(repay, { ...evidence, activation: { ...evidence.activation, contractId: '0.0.999' } });
  assert.ok(r.failures.some((f) => f.code === 'ACTIVATION_WRONG_EMITTER'));
});

test('an edited receipt with a fresh valid digest still fails on chain ground', () => {
  const edited = seal({ ...repay, outcome: { ...repay.outcome, amount: '1' } });
  assert.equal(unseal(edited).ok, true);
  const r = verifyReceipt(edited, evidence);
  assert.equal(r.ok, false);
});

test('wrong key in the proposal record is rejected', () => {
  const r = verifyReceipt(repay, { ...evidence, proposal: { ...evidence.proposal, calldata: { ...evidence.proposal.calldata, key: '0xdead' } } });
  assert.ok(r.failures.some((f) => f.code === 'PROPOSAL_KEY_MISMATCH'));
});

test('an unmatched control is rejected', () => {
  const r = verifyReceipt(repay, { ...evidence, control: { collateral: '999', debt: '100000000', provenance: 'export' } });
  assert.ok(r.failures.some((f) => f.code === 'CONTROL_NOT_MATCHED'));
});

const hold = holdReceipt({
  network: 'hedera-testnet', contract: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d', contractId: CONTRACT_ID,
  noticeText: 'Bonzo lowers the origination LTV for new HBAR loans to 60%.',
  extraction: { parameter: 'originationLtv', oldValue: null, newValue: 6000 },
  queue: { proposalKey: 'originationLtv', proposalId: '0xb1a3ca354b0e68f4c28dd8dcd4961f06fdc8643ac3c1e4eab532783efd77b0b5', value: '6000', eta: '1796392857' },
  position: { borrower: '0xF586', collateral: '144930000', debt: '96620000' },
  decision: { verdict: 'HOLD', reason: 'ORIGINATION_ONLY_CHANGE', amount: '0' },
  observed: { readAt: '2026-12-04T14:00:00Z' },
});

const holdEvidence = {
  contractId: CONTRACT_ID, network: 'hedera-testnet',
  proposal: { hash: '0x119179b7', contractId: CONTRACT_ID, timestamp: '1796392870.000000000',
    calldata: { key: '0xb1a3ca354b0e68f4c28dd8dcd4961f06fdc8643ac3c1e4eab532783efd77b0b5', value: '6000', eta: '1796392857' },
    log: { key: '0xb1a3ca354b0e68f4c28dd8dcd4961f06fdc8643ac3c1e4eab532783efd77b0b5', value: '6000', eta: '1796392857' } },
};

test('HOLD verifies the proposal and claims nothing about decision time', () => {
  const r = verifyReceipt(hold, holdEvidence);
  assert.equal(r.status, 'VERIFIED_PROPOSAL');
  assert.match(r.notes.join(' '), /does not verify when the decision was made/);
});

test('HOLD without its record fails closed', () => {
  assert.equal(verifyReceipt(hold, null).ok, false);
  assert.equal(verifyReceipt(hold, {}).ok, false);
});

test('HOLD carrying a payment is rejected', () => {
  assert.equal(verifyReceipt(hold, { ...holdEvidence, repay: { hash: '0x1' } }).ok, false);
});

test('HOLD limits are stated', () => {
  assert.ok(HOLD_LIMITS.cannotProve.some((s) => s.includes('decision was made')));
});
