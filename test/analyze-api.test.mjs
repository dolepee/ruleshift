import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyzeHandler, AllowanceExhausted } from '../src/api/analyze.mjs';

const req = (body, headers = { 'content-type': 'application/json' }, method = 'POST') => ({ method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const fields = { parameter: 'liquidationThresholdBps', oldValue: 6800, newValue: 6690, effectiveTime: null, sourcePassage: 'from 68% to 66.9%' };
const queueOk = { status: 'OK', queued: true, key: '0xabc', value: '6690', eta: '1796472880', used: false, pastEta: false, block: 43965000, blockTimestamp: '1796479305.0' };

const deps = (over = {}) => ({
  providerEnabled: true,
  extract: async () => ({ ok: true, fields, modelLabel: 'test-model' }),
  chain: { read: async () => queueOk },
  allowance: { reserve: async () => ({ id: 'res-1' }), release: async () => { throw new Error('release must never be called after dispatch'); } },
  now: () => 1_800_000_000,
  ...over,
});

const bodyOf = (res) => JSON.parse(res.body);

test('a matching pinned read is the only thing called verified', async () => {
  const res = await createAnalyzeHandler(deps())(req({ notice: 'threshold moves to 66.9%' }));
  const body = bodyOf(res);
  assert.equal(res.status, 200);
  assert.equal(body.verification.status, 'VERIFIED_QUEUE_MATCH');
  assert.equal(body.verification.block, 43965000);
  assert.equal(body.decision.verdict, 'REPAY_CANDIDATE');
  assert.ok(!res.body.includes('sk-'));
});

test('the provider is disabled by default and spends nothing', async () => {
  let reserved = 0;
  const res = await createAnalyzeHandler(deps({ providerEnabled: false, allowance: { reserve: async () => { reserved += 1; return { id: 'x' }; } } }))(req({ notice: 'x' }));
  assert.equal(res.status, 503);
  assert.equal(bodyOf(res).code, 'PROVIDER_DISABLED');
  assert.equal(reserved, 0);
});

test('a dispatched call never releases its reservation', async () => {
  let released = 0;
  const res = await createAnalyzeHandler(deps({
    allowance: { reserve: async () => ({ id: 'r' }), release: async () => { released += 1; } },
    extract: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
  }))(req({ notice: 'x' }));
  assert.equal(res.status, 504);
  assert.equal(released, 0, 'a charged attempt must not be refunded');
  assert.deepEqual(bodyOf(res).reservation, { counted: true });
  assert.equal(bodyOf(res).billing, 'UNCONFIRMED', 'no billing evidence means no charged claim');
  assert.equal(bodyOf(res).code, 'DEPENDENCY_TIMEOUT');
  assert.ok(bodyOf(res).requestId, 'a correlation id is always returned');
});

test('schema refusal after dispatch still spends the reservation', async () => {
  let released = 0;
  const res = await createAnalyzeHandler(deps({
    allowance: { reserve: async () => ({ id: 'r' }), release: async () => { released += 1; } },
    extract: async () => ({ ok: false, reason: 'SOURCE_NOT_VERBATIM' }),
  }))(req({ notice: 'x' }));
  assert.equal(bodyOf(res).decision.reason, 'SOURCE_NOT_VERBATIM');
  assert.equal(released, 0);
});

test('an exhausted or corrupt ledger fails closed', async () => {
  const exhausted = await createAnalyzeHandler(deps({ allowance: { reserve: async () => { throw new AllowanceExhausted('2026-12-06T00:00:00Z'); } } }))(req({ notice: 'x' }));
  assert.equal(exhausted.status, 429);
  const corrupt = await createAnalyzeHandler(deps({ allowance: { reserve: async () => { throw new Error('ledger corrupt'); } } }))(req({ notice: 'x' }));
  assert.equal(corrupt.status, 503);
  assert.equal(bodyOf(corrupt).code, 'ALLOWANCE_UNAVAILABLE');
  const noId = await createAnalyzeHandler(deps({ allowance: { reserve: async () => ({}) } }))(req({ notice: 'x' }));
  assert.equal(bodyOf(noId).code, 'ALLOWANCE_UNAVAILABLE');
});

test('used, stale, wrong-chain and mismatched queues are refused, never verified', async () => {
  for (const [reason, expect] of [['QUEUE_USED', 'QUEUE_USED'], ['BLOCK_STALE', 'BLOCK_STALE'], ['CHAIN_NOT_TESTNET', 'CHAIN_NOT_TESTNET'], ['ETA_MISMATCH', 'ETA_MISMATCH']]) {
    const res = await createAnalyzeHandler(deps({ chain: { read: async () => ({ status: 'REFUSED', reason }) } }))(req({ notice: 'x' }));
    const body = bodyOf(res);
    assert.equal(body.verification.status, 'NOT_VERIFIED');
    assert.equal(body.verification.reason, expect);
    assert.equal(body.decision.verdict, 'HOLD');
  }
});

test('an unqueued parameter refuses and a mismatch is labelled', async () => {
  const unqueued = await createAnalyzeHandler(deps({ chain: { read: async () => ({ ...queueOk, queued: false }) } }))(req({ notice: 'x' }));
  assert.equal(bodyOf(unqueued).verification.status, 'NOT_QUEUED');
  assert.equal(bodyOf(unqueued).decision.reason, 'NO_QUEUED_CHANGE');
  const mismatch = await createAnalyzeHandler(deps({ chain: { read: async () => ({ ...queueOk, value: '6900' }) } }))(req({ notice: 'x' }));
  assert.equal(bodyOf(mismatch).verification.status, 'MISMATCH');
});

test('input limits and methods are enforced with machine-readable codes', async () => {
  const h = createAnalyzeHandler(deps());
  assert.equal(bodyOf(await h(req({ notice: 'x' }, {}, 'GET'))).code, 'METHOD_NOT_ALLOWED');
  assert.equal(bodyOf(await h(req({ notice: 'x' }, { 'content-type': 'text/plain' }))).code, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(bodyOf(await h(req('{not json'))).code, 'INVALID_JSON');
  assert.equal(bodyOf(await h(req({ notice: '   ' }))).code, 'NOTICE_REQUIRED');
  assert.equal(bodyOf(await h(req({ notice: 'a'.repeat(1_601) }))).code, 'NOTICE_TOO_LONG');
  assert.equal(bodyOf(await h(req({ notice: 'a'.repeat(9_000) }))).code, 'PAYLOAD_TOO_LARGE');
});

test('a chain exception is unavailable, not a verdict', async () => {
  const res = await createAnalyzeHandler(deps({ chain: { read: async () => { throw new Error('rpc down'); } } }))(req({ notice: 'x' }));
  assert.equal(bodyOf(res).verification.reason, 'CHAIN_UNAVAILABLE');
  assert.equal(bodyOf(res).decision.verdict, 'HOLD');
});

test('a public failure exposes only a category, a status and our correlation id', async () => {
  const logged = [];
  const res = await createAnalyzeHandler(deps({
    log: (event) => logged.push(event),
    newId: () => 'corr-123',
    extract: async () => ({ ok: false, reason: 'MODEL_UPSTREAM_STATUS', diagnostic: { kind: 'UPSTREAM_STATUS', status: 401, code: 'invalid_api_key', message: 'bad key bk_secret', requestId: 'upstream-req-9', snippet: '{"error":"bk_secret"}' } }),
  }))(req({ notice: 'x' }));
  const body = bodyOf(res);
  assert.equal(res.status, 502);
  assert.equal(body.code, 'DEPENDENCY_REJECTED');
  assert.equal(body.status, undefined, 'no upstream status in the body');
  assert.equal(body.requestId, 'corr-123');
  assert.equal(res.headers['x-correlation-id'], 'corr-123');
  const text = res.body;
  for (const leak of ['invalid_api_key', 'bk_secret', 'upstream-req-9', '401', 'error']) {
    assert.ok(!text.includes(leak), `public body must not contain ${leak}`);
  }
  assert.equal(logged.length, 1, 'the detail goes to the server log once');
  assert.equal(logged[0].requestId, 'corr-123');
  assert.equal(logged[0].diagnostic.status, 401);
  assert.equal(logged[0].diagnostic.code, 'invalid_api_key');
});

test('each upstream failure class maps to one fixed category', async () => {
  const cases = [
    [{ ok: false, reason: 'MODEL_TRANSPORT', diagnostic: { kind: 'TRANSPORT', aborted: false } }, 'DEPENDENCY_UNREACHABLE'],
    [{ ok: false, reason: 'MODEL_TRANSPORT', diagnostic: { kind: 'TRANSPORT', aborted: true } }, 'DEPENDENCY_TIMEOUT'],
    [{ ok: false, reason: 'MODEL_UPSTREAM_STATUS', diagnostic: { kind: 'UPSTREAM_STATUS', status: 500 } }, 'DEPENDENCY_REJECTED'],
    [{ ok: false, reason: 'MODEL_UPSTREAM_BODY', diagnostic: { kind: 'UPSTREAM_BODY' } }, 'DEPENDENCY_BAD_RESPONSE'],
    [{ ok: false, reason: 'MODEL_EMPTY_OUTPUT', diagnostic: { kind: 'MODEL_OUTPUT' } }, 'DEPENDENCY_BAD_RESPONSE'],
  ];
  for (const [extracted, expected] of cases) {
    const body = bodyOf(await createAnalyzeHandler(deps({ extract: async () => extracted }))(req({ notice: 'x' })));
    assert.equal(body.code, expected);
    assert.equal(body.ok, false);
  }
});
