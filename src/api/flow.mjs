// Standalone Cloudflare Worker entry for the read-only analyzer.
//
// Two bindings are required in production:
//   ALLOWANCE  -> Durable Object namespace (hard, shared counter)
//   BANKR_LLM_KEY (secret) and BANKR_MODEL  only read when ENABLE_PROVIDER === "1"
//
// The endpoint is pinned in provider.mjs. There is no OpenAI fallback and no
// default model. The provider is disabled unless explicitly switched on, so a
// preview deploy cannot spend anything by accident.

import { createAnalyzeHandler } from './analyze.mjs';
import { createModelAdapter } from './provider.mjs';
import { readChain } from './chain-lite.mjs';
import { RELEASE_HOST, canonicalRedirect } from './release-host.mjs';

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.CANONICAL_RELEASE === '1' && url.hostname !== RELEASE_HOST) return canonicalRedirect(request);
    if (url.pathname !== '/api/analyze') return json(404, { ok: false, code: 'NOT_FOUND', message: 'only POST /api/analyze exists' });

    if (env.ENABLE_PROVIDER !== '1') return json(503, { ok: false, code: 'PROVIDER_DISABLED', message: 'Live AI is not enabled in this preview. Use the recorded evidence or the browser rules checker.' });
    const configErrors = [];
    if (env.ENABLE_PROVIDER === '1') {
      if (!env.BANKR_LLM_KEY) configErrors.push('BANKR_LLM_KEY');
      if (env.BANKR_MODEL !== 'gpt-6-luna') configErrors.push('BANKR_MODEL');
    }
    const providerEnabled = env.ENABLE_PROVIDER === '1' && configErrors.length === 0;
    if (!providerEnabled) return json(503, {ok:false,code:'PROVIDER_DISABLED'});
    if (request.method !== 'POST') return json(405,{ok:false,code:'METHOD_NOT_ALLOWED'});
    const doId = env.ALLOWANCE.idFromName('global');
    const allowanceStub = env.ALLOWANCE.get(doId);

    const allowance = {
      async reserve() {
        const res = await allowanceStub.fetch('https://allowance/reserve', { method: 'POST' });
        const body = await res.json();
        if (!res.ok) {
          const { AllowanceExhausted } = await import('./analyze.mjs');
          if (body?.code === 'ALLOWANCE_EXHAUSTED') throw new AllowanceExhausted(body.resetAt ?? null);
          throw new Error(body?.message ?? 'ledger unavailable');
        }
        return { id: body.id };
      },
    };

    const handler = createAnalyzeHandler({
      providerEnabled,
      allowance,
      extract: providerEnabled
        ? createModelAdapter({ apiKey: env.BANKR_LLM_KEY, model: env.BANKR_MODEL, market: env.MARKET_NAME ?? 'HBAR', asset: env.ASSET_NAME ?? 'HBAR' })
        : async () => ({ ok: false, reason: 'PROVIDER_DISABLED' }),
      chain: readChain({rpcUrl:env.RPC_URL,mirror:env.MIRROR_URL,market:env.MARKET_ADDRESS}),
      limits: { maxNoticeChars: Number(env.MAX_NOTICE_CHARS ?? 1600) },
    });

    // Cap the body while it is being read, not after it is in memory.
    const maxBytes = 4096;
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared && declared > maxBytes) return json(413, { ok: false, code: 'PAYLOAD_TOO_LARGE', message: `body exceeds ${maxBytes} bytes` });
    const body = await readLimitedBody(request, maxBytes);
    if (body === null) return json(413, { ok: false, code: 'PAYLOAD_TOO_LARGE', message: `body exceeds ${maxBytes} bytes` });
    const res = await handler({ method: request.method, headers: { 'content-type': request.headers.get('content-type') ?? '' }, body });
    return new Response(res.body, { status: res.status, headers: res.headers });
  },
};

/** Shared, transactional counter. SQLite-backed so two requests cannot race. */
export class AllowanceDurableObject {
  constructor(state, env) {
    this.state = state;
    this.limitPerDay = capped(env.LIMIT_PER_DAY, 10);
    this.maxTotal = capped(env.MAX_TOTAL_RESERVATIONS, 30);
    this.state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS quota (day TEXT PRIMARY KEY, used INTEGER NOT NULL)`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const day = new Date().toISOString().slice(0, 10);
    const sql = this.state.storage.sql;

    if (url.pathname === '/reserve') {
      if (request.method !== 'POST' || this.limitPerDay === 0 || this.maxTotal === 0) return json(503, { ok:false, code:'ALLOWANCE_UNAVAILABLE' });
      const total = Number(env_total(sql));
      if (total >= this.maxTotal) return json(429, { ok: false, code: 'ALLOWANCE_EXHAUSTED', resetAt: null });
      const row = sql.exec(`SELECT used FROM quota WHERE day = ?`, day).toArray()[0];
      if (Number(row?.used ?? 0) >= this.limitPerDay) {
        const resetAt = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString();
        return json(429, { ok: false, code: 'ALLOWANCE_EXHAUSTED', resetAt });
      }
      sql.exec(`INSERT INTO quota (day, used) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET used = used + 1`, day);
      const id = crypto.randomUUID();
      sql.exec(`CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, day TEXT NOT NULL)`);
      sql.exec(`INSERT INTO reservations (id, day) VALUES (?, ?)`, id, day);
      return json(200, { ok: true, id });
    }

    if (url.pathname === '/status') {
      const used = Number(sql.exec(`SELECT used FROM quota WHERE day = ?`, day).toArray()[0]?.used ?? 0);
      return json(200, { ok: true, day, used, limit: this.limitPerDay, total: Number(env_total(sql)), maxTotal: this.maxTotal });
    }

    return json(404, { ok: false, code: 'NOT_FOUND' });
  }
}

/** Read at most maxBytes from the stream; null means the cap was exceeded. */
export async function readLimitedBody(request, maxBytes) {
  if (!request.body?.getReader) return request.text();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return new TextDecoder().decode(new Uint8Array(chunks.flatMap((c) => [...c])));
}

function capped(raw, maximum) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 && n <= maximum ? n : 0;
}

function env_total(sql) {
  const table = sql.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name='reservations'`).toArray()[0];
  if (!table) return 0;
  return sql.exec(`SELECT COUNT(*) AS n FROM reservations`).toArray()[0]?.n ?? 0;
}
