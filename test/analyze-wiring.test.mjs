import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileAllowance } from '../src/api/allowance.mjs';
import { createModelAdapter } from '../src/api/provider.mjs';
import { AllowanceExhausted } from '../src/api/analyze.mjs';

const notice = 'from 68% to 66.9% the liquidation threshold moves';

test('the durable allowance counts, refuses at the limit and releases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allow-'));
  const path = join(dir, 'allowance.json');
  const a = createFileAllowance({ path, limitPerDay: 2, now: () => Date.parse('2026-12-05T10:00:00Z') });
  const first = await a.reserve();
  await a.reserve();
  assert.equal((await a.status()).remaining, 0);
  await assert.rejects(() => a.reserve(), AllowanceExhausted);
  await a.release(first.id);
  assert.equal((await a.status()).remaining, 1, 'a released reservation is spendable again');
  await a.reserve();
  // a second process sees the same counter
  const b = createFileAllowance({ path, limitPerDay: 2, now: () => Date.parse('2026-12-05T11:00:00Z') });
  await assert.rejects(() => b.reserve(), AllowanceExhausted);
});

test('the allowance resets on a new day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allow2-'));
  const path = join(dir, 'allowance.json');
  const a = createFileAllowance({ path, limitPerDay: 1, now: () => Date.parse('2026-12-05T23:00:00Z') });
  await a.reserve();
  const next = createFileAllowance({ path, limitPerDay: 1, now: () => Date.parse('2026-12-06T00:30:00Z') });
  const r = await next.reserve();
  assert.ok(r.id);
});

test('the provider adapter validates model output and never returns a key', async () => {
  const good = { status: 200, ok: true, json: async () => ({ model: 't', choices: [{ message: { content: JSON.stringify({ market: 'HBAR', asset: 'HBAR', parameter: 'liquidationThresholdBps', oldValue: 6800, newValue: 6690, effectiveTime: null, sourcePassage: 'from 68% to 66.9%' }) } }] }) };
  const extract = createModelAdapter({ apiKey: 'sk-secret', model: 'bankr-model', fetchImpl: async () => good });
  const out = await extract(notice);
  assert.equal(out.ok, true);
  assert.equal(out.modelLabel, 'bankr-model');
  assert.ok(!JSON.stringify(out).includes('sk-secret'));

  const notJson = { status: 200, ok: true, json: async () => ({ model: 't', choices: [{ message: { content: 'nope' } }] }) };
  const bad = await createModelAdapter({ apiKey: 'sk-secret', model: 'bankr-model', fetchImpl: async () => notJson })(notice);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'MODEL_OUTPUT_NOT_JSON');
});

test('an upstream error is returned as a classification, not invented fields', async () => {
  const extract = createModelAdapter({ apiKey: 'sk-secret', model: 'bankr-model', fetchImpl: async () => ({ ok: false, status: 429, text: async () => '{"error":{"code":"rate_limited"}}' }) });
  const out = await extract(notice);
  assert.equal(out.ok, false);
  assert.equal(out.diagnostic.status, 429);
  assert.equal(out.diagnostic.code, 'rate_limited');
});

test('a corrupt ledger fails closed instead of starting from zero', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allow3-'));
  const path = join(dir, 'allowance.json');
  writeFileSync(path, '{"nonsense":true}');
  const a = createFileAllowance({ path, limitPerDay: 5 });
  await assert.rejects(() => a.reserve(), /unreadable|refusing/);
});

test('a total cap refuses even when the daily allowance is free', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allow4-'));
  const path = join(dir, 'allowance.json');
  const a = createFileAllowance({ path, limitPerDay: 10, maxTotal: 2 });
  await a.reserve();
  await a.reserve();
  await assert.rejects(() => a.reserve(), AllowanceExhausted);
});

test('the Bankr adapter pins its endpoint and refuses without key or model', async () => {
  const { createModelAdapter, BANKR_ENDPOINT, ProviderConfigError } = await import('../src/api/provider.mjs');
  assert.equal(BANKR_ENDPOINT, 'https://llm.bankr.bot/v1/chat/completions');
  assert.throws(() => createModelAdapter({ model: 'x' }), ProviderConfigError);
  assert.throws(() => createModelAdapter({ apiKey: 'k' }), ProviderConfigError);
  let called = null;
  const adapter = createModelAdapter({ apiKey: 'k', model: 'bankr-model', fetchImpl: async (url) => {
    called = url;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ parameter: 'liquidationThresholdBps', oldValue: 1, newValue: 2, sourcePassage: 'x' }) } }] }) };
  } });
  await adapter('x').catch(() => {});
  assert.equal(called, BANKR_ENDPOINT, 'no OpenAI fallback is possible');
});

test('an ISO effective time is parsed before it is compared with the queue ETA', async () => {
  const { parseEffectiveTime } = await import('../src/api/chain.mjs');
  assert.equal(parseEffectiveTime('2026-12-06T12:00:00Z'), 1796558400);
  assert.equal(parseEffectiveTime('1796558400'), 1796558400);
  assert.equal(parseEffectiveTime('not a date'), null);
});

test('the Bankr request uses X-API-Key and max_tokens, never a bearer', async () => {
  const { createModelAdapter } = await import('../src/api/provider.mjs');
  let seen = null;
  const adapter = createModelAdapter({ apiKey: 'bk_live_secret', model: 'm', fetchImpl: async (url, init) => {
    seen = { url, headers: init.headers, body: JSON.parse(init.body) };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ parameter: 'liquidationThresholdBps', oldValue: 1, newValue: 2, sourcePassage: 'x' }) }, finish_reason: 'stop' }] }) };
  } });
  await adapter('x').catch(() => {});
  assert.equal(seen.headers['X-API-Key'], 'bk_live_secret');
  assert.equal(seen.headers.authorization, undefined, 'no bearer header');
  assert.equal(seen.body.max_tokens, 400);
  assert.equal(seen.body.max_completion_tokens, undefined);
  assert.equal(seen.body.response_format, undefined);
});

test('an upstream rejection is classified with status and code, sanitized', async () => {
  const { createModelAdapter } = await import('../src/api/provider.mjs');
  const adapter = createModelAdapter({ apiKey: 'bk_secret', model: 'm', fetchImpl: async () => ({
    ok: false, status: 401, headers: { 'x-request-id': 'req-1' },
    text: async () => JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key bk_secret' } }),
  }) });
  const out = await adapter('x');
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'MODEL_UPSTREAM_STATUS');
  assert.equal(out.diagnostic.kind, 'UPSTREAM_STATUS');
  assert.equal(out.diagnostic.status, 401);
  assert.equal(out.diagnostic.code, 'invalid_api_key');
  assert.equal(out.diagnostic.requestId, 'req-1');
  assert.ok(!JSON.stringify(out).includes('bk_secret'), 'key is redacted');
  assert.match(out.diagnostic.snippet, /\[redacted\]/);
});

test('a transport failure is distinguished from an upstream status', async () => {
  const { createModelAdapter } = await import('../src/api/provider.mjs');
  const adapter = createModelAdapter({ apiKey: 'bk_secret', model: 'm', fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), {}); } });
  const out = await adapter('x');
  assert.equal(out.reason, 'MODEL_TRANSPORT');
  assert.equal(out.diagnostic.kind, 'TRANSPORT');
  assert.equal(out.diagnostic.name, 'TypeError');
});

test('non-JSON upstream and empty model output each get their own code', async () => {
  const { createModelAdapter } = await import('../src/api/provider.mjs');
  const badBody = createModelAdapter({ apiKey: 'bk', model: 'm', fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('not json'); } }) });
  assert.equal((await badBody('x')).reason, 'MODEL_UPSTREAM_BODY');
  const empty = createModelAdapter({ apiKey: 'bk', model: 'm', fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }) }) });
  const out = await empty('x');
  assert.equal(out.reason, 'MODEL_EMPTY_OUTPUT');
  assert.equal(out.diagnostic.finishReason, 'length');
});
