// Endpoint-lane tests for the capped preview, against website/borrower-flow
// 0b3f178a. Everything here is mocked: no network, no model, no key, no chain.
//
// The deployed request shape is exercised as-is (max_completion_tokens +
// response_format + redirect:'manual' + the gpt-6-luna pin) so a failure means a
// real change in what the preview sends.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyzeHandler, AllowanceExhausted, categorize } from '../src/api/analyze.mjs';
import { createModelAdapter, BANKR_ENDPOINT, ProviderConfigError } from '../src/api/provider.mjs';
import { readChain } from '../src/api/chain-lite.mjs';
import worker, { readLimitedBody, AllowanceDurableObject } from '../src/api/flow.mjs';

const NOTICE = 'Governance moves the liquidation threshold from 72% to 68% next Friday.';
const FIELDS = {
  market: 'HBAR', asset: 'HBAR', parameter: 'liquidationThresholdBps',
  oldValue: 7200, newValue: 6800, effectiveTime: null,
  sourcePassage: 'liquidation threshold from 72% to 68%',
};
const QUEUE = {
  status: 'OK', key: '0xabc', value: '6800', eta: '1796558400', queued: true, used: false,
  pastEta: false, block: 43965000, blockTimestamp: '1796479305.0',
};

const request = (body, headers = { 'content-type': 'application/json' }, method = 'POST') => ({
  method, headers, body: typeof body === 'string' ? body : JSON.stringify(body),
});

function handlerDeps(over = {}) {
  return {
    providerEnabled: true,
    extract: async () => ({ ok: true, fields: FIELDS, modelLabel: 'gpt-6-luna' }),
    chain: { read: async () => QUEUE },
    allowance: { reserve: async () => ({ id: 'res-1' }) },
    now: () => 1_800_000_000_000,
    newId: () => 'corr-test',
    ...over,
  };
}

/* ---------------------------------------------------------------- handler -- */

test('a matching queued value is the only thing called verified', async () => {
  const res = await createAnalyzeHandler(handlerDeps())(request({ notice: NOTICE }));
  const body = JSON.parse(res.body);
  assert.equal(res.status, 200);
  assert.equal(body.verification.status, 'VERIFIED_QUEUE_MATCH');
  assert.equal(body.verification.block, QUEUE.block);
  assert.equal(body.decision.verdict, 'REPAY_CANDIDATE');
  assert.equal(body.requestId, 'corr-test');
});

test('the 68-proposed / 69-queued case refuses and never says verified', async () => {
  const res = await createAnalyzeHandler(handlerDeps({ chain: { read: async () => ({ ...QUEUE, value: '6900' }) } }))(request({ notice: NOTICE }));
  const body = JSON.parse(res.body);
  assert.equal(body.verification.status, 'MISMATCH');
  assert.equal(body.decision.verdict, 'REFUSE');
  assert.equal(body.decision.reason, 'QUEUE_MISMATCH');
  assert.ok(!res.body.includes('VERIFIED'));
});

test('an unqueued parameter refuses instead of treating absence as safe', async () => {
  const body = JSON.parse((await createAnalyzeHandler(handlerDeps({ chain: { read: async () => ({ ...QUEUE, queued: false }) } }))(request({ notice: NOTICE }))).body);
  assert.equal(body.verification.status, 'NOT_QUEUED');
  assert.equal(body.decision.reason, 'NO_QUEUED_CHANGE');
});

test('the provider is disabled by default and spends nothing', async () => {
  let reserved = 0;
  const res = await createAnalyzeHandler(handlerDeps({ providerEnabled: false, allowance: { reserve: async () => { reserved += 1; return { id: 'x' }; } } }))(request({ notice: NOTICE }));
  assert.equal(res.status, 503);
  assert.equal(JSON.parse(res.body).code, 'PROVIDER_DISABLED');
  assert.equal(reserved, 0);
});

test('a dispatched call is counted, never refunded and never called charged', async () => {
  let released = 0;
  const res = await createAnalyzeHandler(handlerDeps({
    allowance: { reserve: async () => ({ id: 'r' }), release: async () => { released += 1; } },
    extract: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
  }))(request({ notice: NOTICE }));
  const body = JSON.parse(res.body);
  assert.equal(res.status, 504);
  assert.equal(released, 0);
  assert.deepEqual(body.reservation, { counted: true });
  assert.equal(body.billing, 'UNCONFIRMED');
  assert.equal(body.charged, undefined);
});

test('a corrupt, missing or exhausted ledger fails closed', async () => {
  const corrupt = await createAnalyzeHandler(handlerDeps({ allowance: { reserve: async () => { throw new Error('unreadable'); } } }))(request({ notice: NOTICE }));
  assert.equal(corrupt.status, 503);
  assert.equal(JSON.parse(corrupt.body).code, 'ALLOWANCE_UNAVAILABLE');

  const noId = await createAnalyzeHandler(handlerDeps({ allowance: { reserve: async () => ({}) } }))(request({ notice: NOTICE }));
  assert.equal(JSON.parse(noId.body).code, 'ALLOWANCE_UNAVAILABLE');

  const spent = await createAnalyzeHandler(handlerDeps({ allowance: { reserve: async () => { throw new AllowanceExhausted('2026-12-06T00:00:00Z'); } } }))(request({ notice: NOTICE }));
  assert.equal(spent.status, 429);
  assert.equal(JSON.parse(spent.body).code, 'ALLOWANCE_EXHAUSTED');
});

test('a public failure carries a category, a numeric upstream status and our id only', async () => {
  const logged = [];
  const res = await createAnalyzeHandler(handlerDeps({
    log: (event) => logged.push(event),
    extract: async () => ({
      ok: false, reason: 'MODEL_UPSTREAM_STATUS',
      diagnostic: { kind: 'UPSTREAM_STATUS', status: 401, code: 'invalid_api_key', message: 'bad key bk_live_abc123', requestId: 'upstream-9', snippet: '{"error":"bk_live_abc123"}' },
    }),
  }))(request({ notice: NOTICE }));
  const body = JSON.parse(res.body);
  assert.equal(res.status, 502);
  assert.equal(body.code, 'DEPENDENCY_REJECTED');
  assert.equal(body.upstreamStatus, 401);
  assert.equal(body.requestId, 'corr-test');
  assert.equal(body.retryable, false);
  for (const leak of ['invalid_api_key', 'bk_live_abc123', 'upstream-9']) {
    assert.ok(!res.body.includes(leak), `the public body must not contain ${leak}`);
  }
  assert.equal(logged.length, 1, 'the detail is logged once, under the same id');
  assert.equal(logged[0].diagnostic.code, 'invalid_api_key');
});

test('every transport or output failure maps to one fixed category', async () => {
  assert.equal(categorize({ kind: 'TRANSPORT', aborted: false }), 'DEPENDENCY_UNREACHABLE');
  assert.equal(categorize({ kind: 'TRANSPORT', aborted: true }), 'DEPENDENCY_TIMEOUT');
  assert.equal(categorize({ kind: 'UPSTREAM_STATUS', status: 500 }), 'DEPENDENCY_REJECTED');
  assert.equal(categorize({ kind: 'UPSTREAM_BODY' }), 'DEPENDENCY_BAD_RESPONSE');
  assert.equal(categorize({ kind: 'MODEL_OUTPUT' }), 'DEPENDENCY_BAD_RESPONSE');
});

/* --------------------------------------------------------------- provider -- */

const bankrReply = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }] }) });

test('the deployed Bankr request shape is unchanged', async () => {
  let seen = null;
  const extract = createModelAdapter({
    apiKey: 'bk_live_secret', model: 'gpt-6-luna',
    fetchImpl: async (url, init) => { seen = { url, init }; return bankrReply(JSON.stringify(FIELDS)); },
  });
  await extract(NOTICE);

  assert.equal(seen.url, BANKR_ENDPOINT);
  assert.equal(seen.url, 'https://llm.bankr.bot/v1/chat/completions');
  assert.equal(seen.init.headers['X-API-Key'], 'bk_live_secret');
  assert.equal(seen.init.headers.authorization, undefined, 'no bearer header');
  assert.equal(seen.init.redirect, 'manual', 'a redirect must not carry the key');

  const sent = JSON.parse(seen.init.body);
  assert.equal(sent.model, 'gpt-6-luna');
  assert.equal(sent.max_completion_tokens, 400);
  assert.equal(sent.response_format.type, 'json_object');
  assert.ok(!('max_tokens' in sent), 'one token-limit field only');
});

test('an unknown market label is rejected and a written HBAR alias is accepted', async () => {
  const alias = createModelAdapter({ apiKey: 'bk', model: 'gpt-6-luna', market: 'HBAR', asset: 'HBAR', fetchImpl: async () => bankrReply(JSON.stringify({ ...FIELDS, market: 'RuleShift HBAR' })) });
  assert.equal((await alias(NOTICE)).ok, true);

  const stranger = createModelAdapter({ apiKey: 'bk', model: 'gpt-6-luna', market: 'HBAR', asset: 'HBAR', fetchImpl: async () => bankrReply(JSON.stringify({ ...FIELDS, market: 'Bonzo' })) });
  const refused = await stranger(NOTICE);
  assert.equal(refused.ok, false);
});

test('the key and model are required, and the key never appears in a diagnostic', async () => {
  assert.throws(() => createModelAdapter({ model: 'gpt-6-luna' }), ProviderConfigError);
  assert.throws(() => createModelAdapter({ apiKey: 'bk' }), ProviderConfigError);

  const extract = createModelAdapter({
    apiKey: 'bk_live_secret', model: 'gpt-6-luna',
    fetchImpl: async () => ({ ok: false, status: 401, headers: {}, text: async () => '{"error":{"code":"invalid_api_key","message":"bad bk_live_secret"}}' }),
  });
  const out = await extract(NOTICE);
  assert.equal(out.reason, 'MODEL_UPSTREAM_STATUS');
  assert.equal(out.diagnostic.status, 401);
  assert.ok(!JSON.stringify(out).includes('bk_live_secret'));
});

/* ------------------------------------------------------------ chain-lite -- */

const words = (...vals) => '0x' + vals.map((v) => BigInt(v).toString(16).padStart(64, '0')).join('');
const nowSecs = () => Math.floor(Date.now() / 1000);

function chainFakes({ chainId = '0x128', blockAge = 10, blockNumber = 43965000, result } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: body?.method });
    if (body?.method === 'eth_chainId') return { ok: true, json: async () => ({ result: chainId }) };
    if (String(url).includes('/blocks')) {
      return { ok: true, json: async () => ({ blocks: [{ number: blockNumber, timestamp: { from: `${nowSecs() - blockAge}.000000000` } }] }) };
    }
    if (body?.method === 'eth_call') return { ok: true, json: async () => ({ result }) };
    throw new Error(`unexpected call ${url}`);
  };
  return { fetchImpl, calls };
}

const reader = (fakes) => readChain({ rpcUrl: 'https://rpc.test', mirror: 'https://mirror.test', market: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d', fetchImpl: fakes.fetchImpl });

test('a queued change reads at a pinned fresh block and returns value, eta and flags', async () => {
  const fakes = chainFakes({ result: words(6900, 1796558400, 1, 0) });
  const out = await reader(fakes).read({ parameter: 'liquidationThresholdBps', memoEffectiveTime: null });
  assert.equal(out.status, 'OK');
  assert.equal(out.value, '6900');
  assert.equal(out.queued, true);
  assert.equal(out.used, false);
  assert.equal(out.block, 43965000);
  assert.deepEqual(fakes.calls.map((c) => c.method).filter(Boolean), ['eth_chainId', 'eth_call']);
});

test('a wrong chain, a stale block and a used queue are refused before any value is trusted', async () => {
  assert.equal((await reader(chainFakes({ chainId: '0x1', result: words(1, 2, 1, 0) })).read({ parameter: 'liquidationThresholdBps' })).reason, 'CHAIN_NOT_TESTNET');
  assert.equal((await reader(chainFakes({ blockAge: 900, result: words(1, 2, 1, 0) })).read({ parameter: 'liquidationThresholdBps' })).reason, 'BLOCK_STALE');
  assert.equal((await reader(chainFakes({ result: words(1, 2, 1, 1) })).read({ parameter: 'liquidationThresholdBps' })).reason, 'QUEUE_USED');
});

test('an unsupported parameter never reaches the chain', async () => {
  const fakes = chainFakes({ result: words(1, 2, 1, 0) });
  const out = await reader(fakes).read({ parameter: 'oraclePrice' });
  assert.equal(out.reason, 'UNSUPPORTED_PARAMETER');
  assert.equal(fakes.calls.length, 0);
});

test('CHARACTERISATION: the preview compares a memo ETA as a date, so numeric seconds are refused', async () => {
  // Records today's behaviour rather than endorsing it: an ISO memo time that
  // matches the queue passes, a numeric seconds string becomes NaN and is
  // refused as ETA_MISMATCH. Widening the parser should change this test.
  const iso = await reader(chainFakes({ result: words(6900, 1796558400, 1, 0) })).read({ parameter: 'liquidationThresholdBps', memoEffectiveTime: new Date(1796558400 * 1000).toISOString() });
  assert.equal(iso.status, 'OK');

  const numeric = await reader(chainFakes({ result: words(6900, 1796558400, 1, 0) })).read({ parameter: 'liquidationThresholdBps', memoEffectiveTime: '1796558400' });
  assert.equal(numeric.reason, 'ETA_MISMATCH');
});

test('a memo ETA that differs from the queue is refused', async () => {
  const other = new Date(1796558401 * 1000).toISOString();
  const out = await reader(chainFakes({ result: words(6900, 1796558400, 1, 0) })).read({ parameter: 'liquidationThresholdBps', memoEffectiveTime: other });
  assert.equal(out.reason, 'ETA_MISMATCH');
});

/* ----------------------------------------------------------------- worker -- */

const envBase = (over = {}) => ({
  ENABLE_PROVIDER: '0',
  BANKR_MODEL: 'gpt-6-luna',
  RPC_URL: 'https://rpc.test',
  MIRROR_URL: 'https://mirror.test',
  MARKET_ADDRESS: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d',
  ALLOWANCE: { idFromName: () => 'id', get: () => ({ fetch: async () => new Response('{}', { status: 500 }) }) },
  ...over,
});

const callWorker = async (env, { path = '/api/analyze', method = 'POST', body = { notice: NOTICE } } = {}) => {
  const init = { method, headers: { 'content-type': 'application/json' } };
  if (method !== 'GET') init.body = JSON.stringify(body);
  return worker.fetch(new Request(`https://preview.test${path}`, init), env);
};

test('the preview is off unless switched on, and an unpinned model is also off', async () => {
  const off = await callWorker(envBase());
  assert.equal(off.status, 503);
  assert.equal((await off.json()).code, 'PROVIDER_DISABLED');

  const wrongModel = await callWorker(envBase({ ENABLE_PROVIDER: '1', BANKR_LLM_KEY: 'bk', BANKR_MODEL: 'gpt-5.4-mini' }));
  assert.equal(wrongModel.status, 503);
  assert.equal((await wrongModel.json()).code, 'PROVIDER_DISABLED');

  const noKey = await callWorker(envBase({ ENABLE_PROVIDER: '1' }));
  assert.equal(noKey.status, 503);
});

test('the worker answers only its one path and one method', async () => {
  assert.equal((await callWorker(envBase(), { path: '/api/other' })).status, 404);
  assert.equal((await callWorker(envBase({ ENABLE_PROVIDER: '1', BANKR_LLM_KEY: 'bk' }), { method: 'GET' })).status, 405);
});

test('the streamed body is capped before it is read into memory', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('x'.repeat(3000)));
      controller.enqueue(new TextEncoder().encode('y'.repeat(3000)));
      controller.close();
    },
  });
  const request = new Request('https://preview.test/api/analyze', { method: 'POST', body: stream, duplex: 'half' });
  assert.equal(await readLimitedBody(request, 4096), null);
});

test('the Durable Object refuses a reservation when its caps are invalid', async () => {
  const sql = { exec: (query) => (query.startsWith('CREATE') ? [] : { toArray: () => [] }) };
  const state = { storage: { sql } };
  const limited = new AllowanceDurableObject(state, { LIMIT_PER_DAY: '0', MAX_TOTAL_RESERVATIONS: '0' });
  const res = await limited.fetch(new Request('https://allowance/reserve', { method: 'POST' }));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'ALLOWANCE_UNAVAILABLE');
});
