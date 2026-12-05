import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const key = '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc';
const eta = 1796393084n;
const contractId = '0.0.11729190';
const contractEvm = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const queueHash = '0x' + '11'.repeat(32);
const expected = { hash: queueHash, contractId, contractEvm };

// A local mirror so the module's own MIRROR constant points at us.
const results = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (/^\/api\/v1\/contracts\/[^/]+\/results$/.test(url.pathname)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results }));
    return;
  }
  res.writeHead(404);
  res.end('{}');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.MIRROR_URL = `http://127.0.0.1:${server.address().port}`;
const { decodeProposal, findActivationResult } = await import('../src/records.mjs');
test.after(() => server.close());

const proposeCall = iface.encodeFunctionData('propose', [key, 6800n, eta]);
const proposedLog = iface.encodeEventLog(iface.getEvent('Proposed'), [key, 6800n, eta]);

const raw = {
  hash: queueHash, result: 'SUCCESS', to: contractEvm, contract_id: contractId,
  timestamp: '1796392934.828881153', function_parameters: proposeCall,
  logs: [{ contract_id: contractId, topics: proposedLog.topics, data: proposedLog.data }],
};

test('a complete propose record binds key, value, eta and its own timestamp', () => {
  const d = decodeProposal(raw, iface, { ...expected, key, value: '6800', eta: String(eta) });
  assert.equal(d.ok, true, JSON.stringify(d.failures));
  assert.equal(d.record.functionName, 'propose');
  assert.equal(d.record.contract_id, contractId);
  assert.equal(d.record.log.key, key);
  assert.equal(d.record.log.value, '6800');
  assert.equal(d.record.log.eta, String(eta));
  assert.equal(d.record.timestamp, '1796392934.828881153');
  assert.equal(d.at, 1796392934828881153n);
});

test('a proposal record that is not SUCCESS is refused', () => {
  const d = decodeProposal({ ...raw, result: 'REVERTED' }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'PROPOSAL_NOT_SUCCESS'));
});

test('a proposal record for another market is refused', () => {
  const d = decodeProposal({ ...raw, to: '0xdead' }, iface, expected);
  assert.equal(d.ok, false);
  assert.ok(d.failures.some((f) => f.code === 'WRONG_MARKET_TARGET'));
  const d2 = decodeProposal({ ...raw, contract_id: '0.0.5' }, iface, expected);
  assert.ok(d2.failures.some((f) => f.code === 'WRONG_MARKET_CONTRACT'));
});

test('a different transaction hash is refused', () => {
  const d = decodeProposal({ ...raw, hash: '0x' + '22'.repeat(32) }, iface, expected);
  assert.ok(d.failures.some((f) => f.code === 'RECORD_HASH_MISMATCH'));
});

test('a call that was not propose is refused', () => {
  const activateCall = iface.encodeFunctionData('activate', [key]);
  const d = decodeProposal({ ...raw, function_parameters: activateCall }, iface, expected);
  assert.ok(d.failures.some((f) => f.code === 'WRONG_FUNCTION'));
});

test('a missing Proposed event is refused', () => {
  const d = decodeProposal({ ...raw, logs: [] }, iface, expected);
  assert.ok(d.failures.some((f) => f.code === 'PROPOSED_LOG_COUNT'));
});

test('a Proposed event that disagrees with the call is refused', () => {
  const otherLog = iface.encodeEventLog(iface.getEvent('Proposed'), [key, 6900n, eta]);
  const d = decodeProposal({ ...raw, logs: [{ contract_id: contractId, topics: otherLog.topics, data: otherLog.data }] }, iface, expected);
  assert.ok(d.failures.some((f) => f.code === 'PROPOSED_VALUE_DIFFERS_FROM_CALL'));
});

test('a Proposed event from another emitter is refused', () => {
  const d = decodeProposal({ ...raw, logs: [{ contract_id: '0.0.5', topics: proposedLog.topics, data: proposedLog.data }] }, iface, expected);
  assert.ok(d.failures.some((f) => f.code === 'WRONG_PROPOSED_EMITTER'));
});

test('a value or ETA that differs from the caller expectation is refused', () => {
  const d = decodeProposal(raw, iface, { ...expected, key, value: '7000' });
  assert.ok(d.failures.some((f) => f.code === 'PROPOSAL_VALUE_MISMATCH'));
  const d2 = decodeProposal(raw, iface, { ...expected, key, eta: '1796393999' });
  assert.ok(d2.failures.some((f) => f.code === 'PROPOSAL_ETA_MISMATCH'));
});

test('a malformed proposal timestamp is refused', () => {
  const d = decodeProposal({ ...raw, timestamp: '1796392934' }, iface, expected);
  assert.ok(d.failures.some((f) => f.code === 'PROPOSAL_TIMESTAMP_MALFORMED'));
});

// --- Activation must not accept a stale candidate from a reused market -----

const activationRaw = (hash, at, value = 6800n) => {
  const activateCall = iface.encodeFunctionData('activate', [key]);
  const log = iface.encodeEventLog(iface.getEvent('Activated'), [key, value, BigInt(Math.floor(Number(at)))]);
  return {
    hash, result: 'SUCCESS', to: contractEvm, contract_id: contractId,
    timestamp: at, function_parameters: activateCall,
    logs: [{ contract_id: contractId, topics: log.topics, data: log.data }],
  };
};

test('an activation from before this repayment is not accepted', async () => {
  results.length = 0;
  results.push(activationRaw('0x' + 'aa'.repeat(32), '1796393000.000000000'));
  const found = await findActivationResult({
    contractId, contractEvm, iface, key, value: '6800', after: '1796393050.000000000', attempts: 1,
  });
  assert.equal(found.ok, false);
});

test('an activation with a different value is not accepted', async () => {
  results.length = 0;
  results.push(activationRaw('0x' + 'bb'.repeat(32), '1796393100.000000000', 6900n));
  const found = await findActivationResult({
    contractId, contractEvm, iface, key, value: '6800', after: '1796393050.000000000', attempts: 1,
  });
  assert.equal(found.ok, false);
});

test('the first activation after the repayment with the same value is accepted', async () => {
  results.length = 0;
  results.push(activationRaw('0x' + 'cc'.repeat(32), '1796393100.000000000'));
  results.push(activationRaw('0x' + 'aa'.repeat(32), '1796393000.000000000')); // stale, indexer order
  const found = await findActivationResult({
    contractId, contractEvm, iface, key, value: '6800', after: '1796393050.000000000', attempts: 1,
  });
  assert.equal(found.ok, true);
  assert.equal(found.record.hash, '0x' + 'cc'.repeat(32));
});

test('activation lookup refuses to run without a repayment time or value', async () => {
  await assert.rejects(() => findActivationResult({ contractId, contractEvm, iface, key, value: '6800' }), /repayment timestamp/);
  await assert.rejects(() => findActivationResult({ contractId, contractEvm, iface, key, after: '1796393050.000000000' }), /expected activated value/);
});
