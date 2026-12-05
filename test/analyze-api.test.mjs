import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyzeHandler, AllowanceExhausted } from '../src/api/analyze.mjs';

const req = (body, headers = { 'content-type': 'application/json' }, method = 'POST') => ({ method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const fields = { parameter: 'liquidationThresholdBps', oldValue: 6800, newValue: 6690, effectiveTime: null, sourcePassage: 'from 68% to 66.9%' };

const deps = (over = {}) => ({
  extract: async () => ({ ok: true, fields, modelLabel: 'test-model' }),
  chain: { read: async () => ({ queued: true, key: '0xabc', value: '6690', eta: '1796472880', block: 43965000, blockTimestamp: '1796479305.0' }) },
  allowance: { reserve: async () => ({ id: 'res-1' }), release: async () => {} },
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
  assert.ok(!res.body.includes('sk-'), 'no key material in the response');
});

test('a queued but different value is a mismatch, never verified', async () => {
  const res = await createAnalyzeHandler(deps({ chain: { read: async () => ({ queued: true, value: '6900', eta: '1', block: 1 }) } }))(req({ notice: 'x' }));
  assert.equal(bodyOf(res).verification.status, 'MISMATCH');
  assert.equal(bodyOf(res).decision.verdict, 'REFUSE');
});

test('an unqueued parameter refuses', async () => {
  const res = await createAnalyzeHandler(deps({ chain: { read: async () => ({ queued: false, block: 2 }) } }))(req({ notice: 'x' }));
  assert.equal(bodyOf(res).verification.status, 'NOT_QUEUED');
  assert.equal(bodyOf(res).decision.reason, 'NO_QUEUED_CHANGE');
});

test('the allowance is reserved before the model and released on failure', async () => {
  let reserved = 0; let released = 0;
  const res = await createAnalyzeHandler(deps({
    allowance: { reserve: async () => { reserved += 1; return { id: 'r' }; }, release: async () => { released += 1; } },
    extract: async () => { throw Object.assign(new Error('boom'), { name: 'Error' }); },
  }))(req({ notice: 'x' }));
  assert.equal(reserved, 1);
  assert.equal(released, 1);
  assert.equal(res.status, 502);
  assert.equal(bodyOf(res).code, 'MODEL_ERROR');
});

test('an exhausted allowance returns 429 without calling the model', async () => {
  let called = false;
  const res = await createAnalyzeHandler(deps({
    allowance: { reserve: async () => { throw new AllowanceExhausted('2026-12-06T00:00:00Z'); } },
    extract: async () => { called = true; return { ok: true, fields }; },
  }))(req({ notice: 'x' }));
  assert.equal(called, false);
  assert.equal(res.status, 429);
  assert.equal(bodyOf(res).resetAt, '2026-12-06T00:00:00Z');
});

test('a model timeout is 504 and releases the reservation', async () => {
  let released = 0;
  const res = await createAnalyzeHandler(deps({
    allowance: { reserve: async () => ({ id: 'r' }), release: async () => { released += 1; } },
    extract: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
  }))(req({ notice: 'x' }));
  assert.equal(res.status, 504);
  assert.equal(released, 1);
});

test('input limits and methods are enforced with machine-readable codes', async () => {
  const h = createAnalyzeHandler(deps());
  assert.equal(bodyOf(await h(req({ notice: 'x' }, {}, 'GET'))).code, 'METHOD_NOT_ALLOWED');
  assert.equal(bodyOf(await h(req({ notice: 'x' }, { 'content-type': 'text/plain' }))).code, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(bodyOf(await h(req('{not json', { 'content-type': 'application/json' }))).code, 'INVALID_JSON');
  assert.equal(bodyOf(await h(req({ notice: '   ' }))).code, 'NOTICE_REQUIRED');
  assert.equal(bodyOf(await h(req({ notice: 'a'.repeat(1_601) }))).code, 'NOTICE_TOO_LONG');
  assert.equal(bodyOf(await h(req({ notice: 'a'.repeat(9_000) }))).code, 'PAYLOAD_TOO_LARGE');
});

test('a chain read failure is labelled unavailable, never verified', async () => {
  const res = await createAnalyzeHandler(deps({ chain: { read: async () => { throw new Error('rpc down'); } } }))(req({ notice: 'x' }));
  const body = bodyOf(res);
  assert.equal(body.verification.status, 'UNAVAILABLE');
  assert.equal(body.decision.verdict, 'HOLD');
});

test('a refused extraction is reported, not turned into a decision', async () => {
  const res = await createAnalyzeHandler(deps({ extract: async () => ({ ok: false, reason: 'SOURCE_NOT_VERBATIM' }) }))(req({ notice: 'x' }));
  const body = bodyOf(res);
  assert.equal(body.decision.verdict, 'REFUSE');
  assert.equal(body.decision.reason, 'SOURCE_NOT_VERBATIM');
  assert.equal(body.verification.status, 'NOT_ATTEMPTED');
});
