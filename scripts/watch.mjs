// Read-only watcher: mirror records plus the market's own view, nothing else.
//
//   node scripts/watch.mjs --once
//
// No key, no wallet, no submit path. It never pays, never anchors and never
// writes to Hedera. The state file records only what has already been reported.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import { observeOnce, STATE_VERSION } from '../src/watch.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1]; };
const MIRROR = arg('mirror', 'https://testnet.mirrornode.hedera.com');
const RPC = arg('rpc', 'https://testnet.hashio.io/api');
const contractId = arg('contract', '0.0.11729190');
const market = arg('market', '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d');
const statePath = arg('state', 'evidence/watch-state.json');
const limit = Number(arg('limit', '100'));
const since = arg('since');

if (!/testnet/i.test(new URL(MIRROR).hostname)) {
  console.error(JSON.stringify({ status: 'REFUSED', reason: `mirror is not testnet: ${MIRROR}` }));
  process.exit(2);
}

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const provider = new ethers.JsonRpcProvider(RPC);
const readOnlyMarket = new ethers.Contract(market, art.abi, provider);
const stateUrl = new URL(`../${statePath}`, import.meta.url);

const loadState = () => {
  if (!existsSync(stateUrl)) return { v: STATE_VERSION, startedAt: null, cursor: since ?? null, seen: {} };
  const saved = JSON.parse(readFileSync(stateUrl, 'utf8'));
  return { v: STATE_VERSION, startedAt: saved.startedAt ?? null, cursor: since ?? saved.cursor ?? null, seen: saved.seen ?? {} };
};

async function fetchPage({ cursor, limit: take }) {
  const url = new URL(`${MIRROR}/api/v1/contracts/${contractId}/results`);
  url.searchParams.set('limit', String(take));
  url.searchParams.set('order', 'asc');
  if (cursor) url.searchParams.set('timestamp', `gt:${cursor}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`mirror ${res.status} for ${contractId}`);
  const body = await res.json();
  // List summaries omit logs; the full record is the authoritative one.
  const records = [];
  for (const listed of body.results ?? []) {
    if (Array.isArray(listed?.logs)) { records.push(listed); continue; }
    const full = await fetch(`${MIRROR}/api/v1/contracts/results/${listed.hash}`);
    if (!full.ok) throw new Error(`mirror ${full.status} for ${listed.hash}`);
    records.push(await full.json());
  }
  return { records, next: Boolean(body.links?.next) };
}

// One pinned block for the whole pass: every readback sees the same state.
const pinned = await provider.getBlockNumber();
let readError = null;
const readLive = async (key) => {
  if (readError) throw readError;
  try {
    const p = await readOnlyMarket.proposals(key, { blockTag: pinned });
    return { queued: Boolean(p.queued), value: String(p.value), eta: String(p.eta) };
  } catch (error) {
    readError = error;
    throw error;
  }
};

const state = loadState();
try {
  const result = await observeOnce({ state, contractId, iface, fetchPage, readLive, limit });
  for (const event of result.events) console.log(JSON.stringify(event));
  writeFileSync(stateUrl, `${JSON.stringify(result.state, null, 2)}\n`);
  console.log(JSON.stringify({
    status: 'OK', contractId, pinnedBlock: pinned, pages: result.pages,
    reported: result.events.length,
    historical: result.events.filter((e) => e.label === 'HISTORICAL_CATCHUP').length,
    observedNew: result.events.filter((e) => e.label === 'OBSERVED_NEW').length,
    cursor: result.state.cursor,
  }));
} catch (error) {
  console.error(JSON.stringify({ status: 'READ_FAILED', reason: String(error.message ?? error), stateUnchanged: true }));
  process.exit(1);
}
