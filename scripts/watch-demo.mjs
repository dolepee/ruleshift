// Offline demonstration of the two-poll contract: no network, no key.
// The first pass catches up on history; the second reports a genuinely new
// event as OBSERVED_NEW, with a mirror-shaped consensus timestamp.
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { observeOnce, STATE_VERSION } from '../src/watch.mjs';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const CONTRACT = '0.0.11729190';
const KEY = ethers.id('liquidationThresholdBps');

const rec = (hash, timestamp, logs) => ({ hash, timestamp, logs, result: 'SUCCESS', contract_id: CONTRACT });
const proposed = (value, eta) => iface.encodeEventLog(iface.getEvent('Proposed'), [KEY, value, eta]);

const historical = rec('0xa1', '1796478000.100000000', [proposed(6690, 1796480000)]);
const fresh = rec('0xa2', '1796479100.200000000', [proposed(6900, 1796481000)]);

let pass = 0;
const fetchPage = async () => {
  pass += 1;
  return { records: pass === 1 ? [historical] : [fresh], next: false };
};
const readLive = async () => (pass === 1
  ? { queued: true, value: '6690', eta: '1796480000' }
  : { queued: true, value: '6900', eta: '1796481000' });

let state = { v: STATE_VERSION, startedAt: '2026-12-05T13:50:37.000Z', startedAtSeconds: 1796478637, cursor: null, seen: {} };
for (let i = 1; i <= 2; i += 1) {
  const out = await observeOnce({
    state, contractId: CONTRACT, iface, fetchPage, readLive,
    pinnedAt: '1796479500.000000000', nowSeconds: () => 1796479501,
  });
  state = out.state;
  console.log(JSON.stringify({ pass: i, events: out.events.map((e) => ({ hash: e.txHash, label: e.label, status: e.status })) }));
}
