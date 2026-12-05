// Standalone Cloudflare Worker entry for the read-only analyzer.
//
// Two bindings are required in production:
//   ALLOWANCE  -> Durable Object namespace (hard, shared counter)
//   OPENAI_API_KEY (secret)  only read when ENABLE_PROVIDER === "1"
//
// The provider is disabled unless explicitly switched on, so a preview deploy
// cannot spend anything by accident. No secret is bundled: everything comes from
// env at request time.

import { createAnalyzeHandler } from './analyze.mjs';
import { createModelAdapter } from './provider.mjs';
import { createChainReader } from './chain.mjs';

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/api/analyze') return json(404, { ok: false, code: 'NOT_FOUND', message: 'only POST /api/analyze exists' });

    const providerEnabled = env.ENABLE_PROVIDER === '1' && Boolean(env.OPENAI_API_KEY);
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
        ? createModelAdapter({ apiKey: env.OPENAI_API_KEY, market: env.MARKET_NAME ?? 'HBAR', asset: env.ASSET_NAME ?? 'HBAR' })
        : async () => ({ ok: false, reason: 'PROVIDER_DISABLED' }),
      chain: createChainReader({
        provider: new (await import('ethers')).JsonRpcProvider(env.RPC_URL ?? 'https://testnet.hashio.io/api'),
        market: env.MARKET_ADDRESS ?? '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d',
        abi: JSON.parse(env.MARKET_ABI ?? '[]'),
        mirror: env.MIRROR_URL ?? 'https://testnet.mirrornode.hedera.com',
      }),
      limits: { maxNoticeChars: Number(env.MAX_NOTICE_CHARS ?? 1600) },
    });

    const body = await request.text();
    const res = await handler({ method: request.method, headers: { 'content-type': request.headers.get('content-type') ?? '' }, body });
    return new Response(res.body, { status: res.status, headers: res.headers });
  },
};

/** Shared, transactional counter. SQLite-backed so two requests cannot race. */
export class AllowanceDurableObject {
  constructor(state, env) {
    this.state = state;
    this.limitPerDay = Number(env.LIMIT_PER_DAY ?? 200);
    this.maxTotal = Number(env.MAX_TOTAL_RESERVATIONS ?? 2000);
    this.state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS quota (day TEXT PRIMARY KEY, used INTEGER NOT NULL)`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const day = new Date().toISOString().slice(0, 10);
    const sql = this.state.storage.sql;

    if (url.pathname === '/reserve') {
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

function env_total(sql) {
  const table = sql.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name='reservations'`).toArray()[0];
  if (!table) return 0;
  return sql.exec(`SELECT COUNT(*) AS n FROM reservations`).toArray()[0]?.n ?? 0;
}
