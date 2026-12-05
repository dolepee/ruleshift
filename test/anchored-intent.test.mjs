import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIntent, buildOutcome } from '../src/hcs-intent.mjs';
import { verifyAnchoredIntent, verifyRepayment, verifyOutcomeRecord } from '../src/proof.mjs';
import { digest, seal } from '../src/receipt.mjs';

const LT_KEY = '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc';
const BORROWER = '0x834E9a0935c9C097bC2702596FfbCf0c15600f41';
const MARKET_EVM = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const CONTRACT_ID = '0.0.11729190';
const PAYER = '0.0.11726386';
const TOPIC = '0.0.999001';

const input = (over = {}) => ({
  network: 'hedera-testnet', topicId: TOPIC, submitter: PAYER,
  market: 'HBAR', contractId: CONTRACT_ID, contractEvm: MARKET_EVM,
  borrower: BORROWER,
  proposal: { key: LT_KEY, value: '6800', eta: '1796393084', txHash: `0x${'ab'.repeat(32)}`, at: '1796392934.828881153' },
  expectedDebt: '100000000', amount: '3380000', cap: '5000000',
  decision: { verdict: 'REPAY', reason: 'QUEUED_THREAT_WITHIN_CAP', targetHfBps: 10_200 },
  noticeHash: 'aa11', createdAt: '2026-12-05T07:00:00Z', nonce: 'n-1',
  ...over,
});
const build = (over = {}) => buildIntent(input(over));
const codes = (failures) => failures.map((f) => f.code);

test('a complete anchored intent passes', () => {
  const r = verifyAnchoredIntent({ parsed: build(), expected: { topicId: TOPIC, payer: PAYER, contractId: CONTRACT_ID, contractEvm: MARKET_EVM, key: LT_KEY } });
  assert.equal(r.ok, true, JSON.stringify(r.failures));
});

test('a literal "undefined" debt is rejected, not skipped', () => {
  // The builder now refuses this, so the anchored shape is forged directly.
  const r = verifyAnchoredIntent({ parsed: seal({ ...build(), debt: 'undefined' }) });
  assert.equal(r.ok, false);
  assert.ok(codes(r.failures).includes('INTENT_DEBT_INVALID'), JSON.stringify(r.failures));
});

test('a missing debt is rejected', () => {
  const intent = build();
  delete intent.debt;
  const r = verifyAnchoredIntent({ parsed: intent });
  assert.ok(codes(r.failures).includes('INTENT_DEBT_MISSING'));
});

test('a non-numeric amount or cap is rejected', () => {
  assert.ok(codes(verifyAnchoredIntent({ parsed: seal({ ...build(), amount: '3380000x' }) }).failures).includes('INTENT_AMOUNT_INVALID'));
  assert.ok(codes(verifyAnchoredIntent({ parsed: seal({ ...build(), cap: '' }) }).failures).includes('INTENT_CAP_MISSING'));
});

test('the queue transaction hash and consensus time are mandatory', () => {
  const intent = build();
  delete intent.proposal.txHash;
  delete intent.proposal.at;
  const r = verifyAnchoredIntent({ parsed: intent });
  assert.equal(r.ok, false);
  const missing = r.failures.filter((f) => f.code === 'QUEUE_BINDING_MISSING').map((f) => f.field);
  assert.deepEqual(missing.sort(), ['proposal.at', 'proposal.txHash']);
});

test('a malformed queue hash is not a binding', () => {
  const r = verifyAnchoredIntent({ parsed: build({ proposal: { key: LT_KEY, value: '6800', eta: '1796393084', txHash: '0xqueue', at: '1796392934.828881153' } }) });
  assert.ok(codes(r.failures).includes('QUEUE_BINDING_INVALID'));
});

test('the intent must bind the EVM market, not only the Hedera contract id', () => {
  const intent = build();
  delete intent.contractEvm;
  assert.ok(codes(verifyAnchoredIntent({ parsed: intent }).failures).includes('INTENT_FIELD_MISSING'));
});

const repayRecord = (over = {}) => ({
  hash: '0xbad4d17b', functionName: 'repay', result: 'SUCCESS', to: MARKET_EVM, contract_id: CONTRACT_ID,
  timestamp: '1796392958.744448897', amount: '3380000',
  calldata: { borrower: BORROWER, key: LT_KEY, expectedDebt: '100000000', expectedValue: '6800', expectedEta: '1796393084' },
  log: { contract_id: CONTRACT_ID, borrower: BORROWER, amount: '3380000' },
  debtBefore: '100000000', debtAfter: '96620000', ...over,
});
const expected = {
  hash: '0xbad4d17b', contractId: CONTRACT_ID, contractEvm: MARKET_EVM, borrower: BORROWER,
  key: LT_KEY, value: '6800', eta: '1796393084', debt: '100000000', amount: '3380000', cap: '5000000',
};

test('a broken anchored debt fails the payment binding instead of throwing', () => {
  const r = verifyRepayment({ record: repayRecord(), expected: { ...expected, debt: 'undefined' } });
  assert.equal(r.ok, false);
  assert.ok(codes(r.failures).includes('EXPECTED_DEBT_INVALID'), JSON.stringify(r.failures));
});

test('a valid anchored debt still proves the recorded payment', () => {
  const r = verifyRepayment({ record: repayRecord(), expected });
  assert.equal(r.ok, true, JSON.stringify(r.failures));
});

const outcomeRecord = (intent, over = {}) => {
  const outcome = buildOutcome({
    intent,
    tx: { hash: '0xbad4d17b', amount: '3380000', repaid: { borrower: BORROWER, amount: '3380000' }, debtAfter: '96620000' },
    observedAt: '2026-12-05T07:02:00Z',
  });
  return {
    topicId: TOPIC, sequence: '42', consensusTimestamp: '1796393100.000000001', payerAccountId: PAYER,
    contents: JSON.stringify(outcome), ...over,
  };
};

test('an outcome cannot be proven against a non-numeric anchored debt', () => {
  const intent = seal({ ...build(), debt: 'undefined' });
  const record = outcomeRecord(intent);
  const r = verifyOutcomeRecord({
    outcome: JSON.parse(record.contents), intentRecord: { parsed: intent }, repayAt: 1796392958744448897n,
    records: [record], topicId: TOPIC, payer: PAYER,
  });
  assert.equal(r.ok, false);
  assert.ok(codes(r.failures).includes('INTENT_DEBT_INVALID'), JSON.stringify(r.failures));
});

test('an outcome for a different repaid borrower is rejected', () => {
  const intent = build();
  const record = outcomeRecord(intent, {});
  const parsed = JSON.parse(record.contents);
  parsed.repaidBorrower = '0xa406d06cB6c22fE0D9c5c7b549c508FEA76255FD';
  // Re-seal so only the borrower link is wrong, not the bytes.
  parsed.digest = digest(Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'digest')));
  record.contents = JSON.stringify(parsed);
  const r = verifyOutcomeRecord({
    outcome: parsed, intentRecord: { parsed: intent }, repayAt: 1796392958744448897n,
    records: [record], topicId: TOPIC, payer: PAYER,
  });
  assert.ok(codes(r.failures).includes('OUTCOME_REPAID_BORROWER_DIFFERS_FROM_INTENT'), JSON.stringify(r.failures));
});

test('the builder refuses a missing debt snapshot', () => {
  assert.throws(() => build({ expectedDebt: undefined }), /INTENT_DEBT_INVALID/);
  assert.throws(() => build({ expectedDebt: '' }), /INTENT_DEBT_INVALID/);
  assert.throws(() => build({ expectedDebt: 'undefined' }), /INTENT_DEBT_INVALID/);
  assert.throws(() => build({ amount: '3380000x' }), /INTENT_AMOUNT_INVALID/);
});
