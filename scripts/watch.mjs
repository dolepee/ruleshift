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
const poll = process.argv.includes('--poll');
const intervalMs = Number(arg('interval', '10')) * 1000;
const maxPolls = Number(arg('max-polls', '6'));

if (!/testnet/i.test(new URL(MIRROR).hostname)) {
  console.error(JSON.stringify({ status: 'REFUSED', reason: `mirror is not testnet: ${MIRROR}` }));
  process.exit(2);
}

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const provider = new ethers.JsonRpcProvider(RPC);

// The RPC must be Hedera testnet and the address must be this contract.
const network = await provider.getNetwork();
if (Number(network.chainId) !== 296) {
  console.error(JSON.stringify({ status: 'REFUSED', reason: `RPC chain ${network.chainId} is not Hedera testnet (296)` }));
  process.exit(2);
}
const accountRes = await fetch(`${MIRROR}/api/v1/accounts/${market}`);
if (!accountRes.ok) {
  console.error(JSON.stringify({ status: 'REFUSED', reason: `market ${market} is not readable on the mirror` }));
  process.exit(2);
}
const mirrored = (await accountRes.json()).account;
if (String(mirrored) !== String(contractId)) {
  console.error(JSON.stringify({ status: 'REFUSED', reason: `market ${market} is ${mirrored}, not ${contractId}` }));
  process.exit(2);
}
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

// One pinned block for the whole pass: every readback sees the same state. The
// mirror gives that block's consensus time, so an event mined after the pin is
// never compared against older state.
const pinned = await provider.getBlockNumber();
const blockRes = await fetch(`${MIRROR}/api/v1/blocks/${pinned}`);
if (!blockRes.ok) {
  console.error(JSON.stringify({ status: 'READ_FAILED', reason: `block ${pinned} is not readable`, stateUnchanged: true }));
  process.exit(1);
}
const pinnedAt = (await blockRes.json())?.timestamp?.from ?? null;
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

let state = loadState();
let reported = 0;
let historical = 0;
let observedNew = 0;
const passes = poll ? maxPolls : 1;
for (let pass = 1; pass <= passes; pass += 1) {
  try {
    const result = await observeOnce({ state, contractId, iface, fetchPage, readLive, limit, pinnedAt });
    for (const event of result.events) console.log(JSON.stringify(event));
    state = result.state;
    writeFileSync(stateUrl, `${JSON.stringify(state, null, 2)}\n`);
    reported += result.events.length;
    historical += result.events.filter((e) => e.label === 'HISTORICAL_CATCHUP').length;
    observedNew += result.events.filter((e) => e.label === 'OBSERVED_NEW').length;
    if (pass < passes) await new Promise((r) => setTimeout(r, intervalMs));
  } catch (error) {
    console.error(JSON.stringify({ status: 'READ_FAILED', reason: String(error.message ?? error), stateUnchanged: true, pass }));
    process.exit(1);
  }
}
console.log(JSON.stringify({
  status: 'OK',
  mode: poll ? 'POLLING' : 'ONE_SHOT',
  passes,
  contractId,
  pinnedBlock: pinned,
  pinnedAt,
  reported,
  historical,
  observedNew,
  cursor: state.cursor,
  note: 'historical catch-up is not evidence of live monitoring',
}));
