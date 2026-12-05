import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { decodeRepayment, decodeActivation } from '../src/records.mjs';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const borrower = '0x834E9a0935c9C097bC2702596FfbCf0c15600f41';
const key = '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc';
const eta = 1796393084n;
const debt = 100000000n;
const amount = 3380000n;
const contractId = '0.0.11729190';
const contractEvm = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const expected = { hash: '0xbad4d17b', contractId, contractEvm };

const repayCall = iface.encodeFunctionData('repay', [borrower, key, debt, 6800n, eta]);
const repaidLog = iface.encodeEventLog(iface.getEvent('Repaid'), [borrower, amount, 1n, 2n]);

const raw = {
  hash: '0xbad4d17b', result: 'SUCCESS', to: contractEvm, contract_id: contractId,
  timestamp: '1796392958.744448897', amount: '3380000', function_parameters: repayCall,
  logs: [{ contract_id: contractId, topics: repaidLog.topics, data: repaidLog.data }],
};

test('a complete repayment record decodes and derives its post-state', () => {
  const d = decodeRepayment(raw, iface, expected);
  assert.equal(d.ok, true, JSON.stringify(d.failures));
  assert.equal(d.record.amount, '3380000');
  assert.equal(d.record.debtBefore, '100000000');
  assert.equal(d.record.debtAfter, '96620000');
  assert.equal(d.record.log.contract_id, contractId);
});

test('a record without its own hash is refused', () => {
  const { hash: _h, ...rest } = raw;
  const d = decodeRepayment(rest, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'RECORD_HASH_MISSING'));
});

test('a record for a different transaction is refused', () => {
  const d = decodeRepayment({ ...raw, hash: '0xfeed' }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'RECORD_HASH_MISMATCH'));
});

test('a record without an emitter is refused', () => {
  const d = decodeRepayment({ ...raw, contract_id: undefined }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'RECORD_EMITTER_MISSING'));
});

test('a record with a revert result is refused', () => {
  const d = decodeRepayment({ ...raw, result: 'REVERTED' }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'REPAY_NOT_SUCCESS'));
});

test('a record without a Repaid log is refused', () => {
  const d = decodeRepayment({ ...raw, logs: [] }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'REPAID_LOG_COUNT'));
});

test('two Repaid logs are ambiguous and refused', () => {
  const d = decodeRepayment({ ...raw, logs: [raw.logs[0], raw.logs[0]] }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'REPAID_LOG_COUNT'));
});

test('a Repaid log from another contract is refused', () => {
  const logs = [{ ...raw.logs[0], contract_id: '0.0.5' }];
  const d = decodeRepayment({ ...raw, logs }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'WRONG_REPAID_EMITTER'));
});

test('a call to another function is refused', () => {
  const call = iface.encodeFunctionData('activate', [key]);
  const d = decodeRepayment({ ...raw, function_parameters: call }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'WRONG_FUNCTION'));
});

test('a malformed amount is refused', () => {
  const d = decodeRepayment({ ...raw, amount: 'lots' }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'RECORD_AMOUNT_MALFORMED'));
});

test('a zero amount is refused', () => {
  const d = decodeRepayment({ ...raw, amount: '0' }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'RECORD_AMOUNT_NOT_POSITIVE'));
});

// --- activation -------------------------------------------------------------

const activateCall = iface.encodeFunctionData('activate', [key]);
const activatedLog = iface.encodeEventLog(iface.getEvent('Activated'), [key, 6800n, eta]);

const actRaw = {
  hash: '0xfeed', result: 'SUCCESS', to: contractEvm, contract_id: contractId,
  timestamp: '1796393096.979205751', function_parameters: activateCall,
  logs: [{ contract_id: contractId, topics: activatedLog.topics, data: activatedLog.data }],
};

test('a complete activation record decodes with key and value', () => {
  const d = decodeActivation(actRaw, iface, { contractId, contractEvm });
  assert.equal(d.ok, true, JSON.stringify(d.failures));
  assert.equal(d.record.calldata.key, key);
  assert.equal(d.record.log.key, key);
  assert.equal(d.record.log.value, '6800');
});

test('an activation without its log is refused', () => {
  const d = decodeActivation({ ...actRaw, logs: [] }, iface, { contractId, contractEvm });
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'ACTIVATED_LOG_MISSING'));
});

test('an activation whose log is emitted elsewhere is refused', () => {
  const logs = [{ ...actRaw.logs[0], contract_id: '0.0.5' }];
  const d = decodeActivation({ ...actRaw, logs }, iface, { contractId, contractEvm });
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'WRONG_ACTIVATED_EMITTER'));
});

test('an activation from a different function is refused', () => {
  const d = decodeActivation({ ...actRaw, function_parameters: repayCall }, iface, { contractId, contractEvm });
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'WRONG_FUNCTION'));
});
