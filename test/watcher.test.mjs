import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { observeOnce, classify, eventId, decodeRecord, STATE_VERSION } from '../src/watch.mjs';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const CONTRACT = '0.0.11729190';
const KEY = ethers.id('liquidationThresholdBps');

const proposedLog = (key, value, eta) => iface.encodeEventLog(iface.getEvent('Proposed'), [key, value, eta]);
const activatedLog = (key, value, at) => iface.encodeEventLog(iface.getEvent('Activated'), [key, value, at]);

const record = ({ hash, timestamp, logs }) => ({ hash, timestamp, logs });

const initial = () => ({ v: STATE_VERSION, startedAt: null, cursor: null, seen: {} });
const decodeRecordSafe = (raw) => decodeRecord(raw, iface, { contractId: CONTRACT });

const pager = (pages) => {
  let i = 0;
  return async () => {
    const page = pages[Math.min(i, pages.length - 1)];
    i += 1;
    if (typeof page === 'function') return page();
    return page;
  };
};

test('an event seen on two pages is reported once', async () => {
  const raw = record({ hash: '0xaa', timestamp: '100.1', logs: [proposedLog(KEY, 6690, 200)] });
  const fetchPage = pager([
    { records: [raw], next: true },
    { records: [raw], next: false },
  ]);
  const out = await observeOnce({
    state: initial(), contractId: CONTRACT, iface, fetchPage,
    readLive: async () => ({ queued: true, value: '6690', eta: '200' }),
    nowSeconds: () => 150,
  });
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].status, 'QUEUED_WAITING');
});

test('a restart does not re-emit events already recorded', async () => {
  const raw = record({ hash: '0xbb', timestamp: '100.2', logs: [proposedLog(KEY, 6690, 200)] });
  const fetchPage = pager([{ records: [raw], next: false }]);
  const readLive = async () => ({ queued: true, value: '6690', eta: '200' });
  const first = await observeOnce({ state: initial(), contractId: CONTRACT, iface, fetchPage, readLive, nowSeconds: () => 150 });
  assert.equal(first.events.length, 1);
  const second = await observeOnce({ state: first.state, contractId: CONTRACT, iface, fetchPage, readLive, nowSeconds: () => 150 });
  assert.equal(second.events.length, 0);
});

test('a mirror failure leaves the state untouched', async () => {
  const raw = record({ hash: '0xcc', timestamp: '100.3', logs: [proposedLog(KEY, 6690, 200)] });
  const fetchPage = pager([
    { records: [raw], next: true },
    () => { throw new Error('mirror 503'); },
  ]);
  const state = initial();
  await assert.rejects(() => observeOnce({
    state, contractId: CONTRACT, iface, fetchPage,
    readLive: async () => ({ queued: true, value: '6690', eta: '200' }),
    nowSeconds: () => 150,
  }), /mirror 503/);
  assert.deepEqual(state, initial(), 'the caller keeps the cursor it had');
});

test('an RPC failure leaves the state untouched', async () => {
  const raw = record({ hash: '0xdd', timestamp: '100.4', logs: [proposedLog(KEY, 6690, 200)] });
  const state = initial();
  await assert.rejects(() => observeOnce({
    state, contractId: CONTRACT, iface, fetchPage: pager([{ records: [raw], next: false }]),
    readLive: async () => { throw new Error('rpc unavailable'); },
    nowSeconds: () => 150,
  }), /rpc unavailable/);
  assert.deepEqual(state, initial());
});

test('a later proposal for the same key supersedes the earlier one', async () => {
  const first = record({ hash: '0xe1', timestamp: '100.5', logs: [proposedLog(KEY, 6690, 200)] });
  const second = record({ hash: '0xe2', timestamp: '101.5', logs: [proposedLog(KEY, 6900, 300)] });
  const out = await observeOnce({
    state: initial(), contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [first, second], next: false }]),
    readLive: async () => ({ queued: true, value: '6900', eta: '300' }),
    nowSeconds: () => 150,
  });
  assert.equal(out.events.length, 2);
  assert.equal(out.events[0].status, 'SUPERSEDED');
  assert.equal(out.events[0].detail.by, '0xe2');
  assert.equal(out.events[1].status, 'QUEUED_WAITING');
});

test('a queued rule past its ETA is PAST_ETA_UNACTIVATED, never expired', () => {
  const event = { kind: 'PROPOSED', key: KEY, value: '6690', eta: '200', id: eventId(CONTRACT, '0xf1', 0) };
  const verdict = classify(event, { live: { queued: true, value: '6690', eta: '200' }, nowSeconds: 500 });
  assert.equal(verdict.status, 'PAST_ETA_UNACTIVATED');
  assert.equal(classify(event, { live: { queued: true, value: '6690', eta: '200' }, nowSeconds: 150 }).status, 'QUEUED_WAITING');
});

test('an activation is ACTIVATED even when a later proposal is queued', () => {
  const event = { kind: 'ACTIVATED', key: KEY, value: '6690', eta: null, id: eventId(CONTRACT, '0xf2', 0) };
  const cleared = classify(event, { live: { queued: false, value: '6690', eta: '0' } });
  assert.equal(cleared.status, 'ACTIVATED');
  assert.equal(cleared.detail.queuedNow, false);
  const later = classify(event, { live: { queued: true, value: '6900', eta: '300' } });
  assert.equal(later.status, 'ACTIVATED');
  assert.equal(later.detail.queuedNow, true, 'a queue present now is a later proposal');
});

test('the activation timestamp is read positionally, not from args.at', () => {
  const log = activatedLog(KEY, 6690, 1796472935);
  const raw = record({ hash: '0xf4', timestamp: '1796472936.5', logs: [log] });
  const events = decodeRecordSafe(raw);
  assert.equal(events[0].at, '1796472935');
});

test('a readback that disagrees with the event is a mismatch, not a match', () => {
  const event = { kind: 'PROPOSED', key: KEY, value: '6690', eta: '200', id: eventId(CONTRACT, '0xf3', 0) };
  const verdict = classify(event, { live: { queued: true, value: '6900', eta: '300' }, nowSeconds: 150 });
  assert.equal(verdict.status, 'READBACK_MISMATCH');
});

test('an event before the first observation is a historical catch-up, after it is observed new', async () => {
  const old = record({ hash: '0x0a', timestamp: '100.6', logs: [proposedLog(KEY, 6690, 200)] });
  const fresh = record({ hash: '0x0b', timestamp: '400.6', logs: [proposedLog(KEY, 6900, 500)] });
  const out = await observeOnce({
    state: { ...initial(), startedAt: '1970-01-01T00:03:00.000Z' }, contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [old, fresh], next: false }]),
    readLive: async () => ({ queued: true, value: '6900', eta: '500' }),
    nowSeconds: () => 450,
  });
  assert.equal(out.events[0].label, 'HISTORICAL_CATCHUP');
  assert.equal(out.events[1].label, 'OBSERVED_NEW');
});

test('a real mirror-shaped timestamp after the start is OBSERVED_NEW, not catch-up', () => {
  // 2026-12-05T13:50:37Z is 1796478637 in consensus seconds.
  const event = { kind: 'PROPOSED', key: KEY, value: '6900', eta: '1796480000', id: eventId(CONTRACT, '0xaa01', 0), timestamp: '1796478700.500000000' };
  const started = { v: STATE_VERSION, startedAt: '2026-12-05T13:50:37.000Z', startedAtSeconds: 1796478637, cursor: null, seen: {} };
  return observeOnce({
    state: started, contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [record({ hash: '0xaa01', timestamp: event.timestamp, logs: [proposedLog(KEY, 6900, 1796480000)] })], next: false }]),
    readLive: async () => ({ queued: true, value: '6900', eta: '1796480000' }),
    nowSeconds: () => 1796478701,
  }).then((out) => {
    assert.equal(out.events[0].label, 'OBSERVED_NEW');
  });
});

test('the second pass labels a genuinely new event as OBSERVED_NEW', async () => {
  const first = record({ hash: '0xbb01', timestamp: '1796478700.500000000', logs: [proposedLog(KEY, 6690, 1796480000)] });
  const second = record({ hash: '0xbb02', timestamp: '1796478800.100000000', logs: [proposedLog(KEY, 6900, 1796481000)] });
  let pass = 0;
  const fetchPage = async () => { pass += 1; return { records: pass === 1 ? [first] : [second], next: false }; };
  const readLive = async () => ({ queued: true, value: '6900', eta: '1796481000' });
  const one = await observeOnce({ state: { v: STATE_VERSION, startedAt: '2026-12-05T13:50:37.000Z', startedAtSeconds: 1796478637, cursor: null, seen: {} }, contractId: CONTRACT, iface, fetchPage, readLive, nowSeconds: () => 1796478750 });
  assert.equal(one.events[0].label, 'OBSERVED_NEW');
  const two = await observeOnce({ state: one.state, contractId: CONTRACT, iface, fetchPage, readLive, nowSeconds: () => 1796478850 });
  assert.equal(two.events.length, 1);
  assert.equal(two.events[0].label, 'OBSERVED_NEW');
});

test('an event newer than the pinned block waits instead of reading stale state', async () => {
  const raw = record({ hash: '0xcc01', timestamp: '1796478900.000000000', logs: [proposedLog(KEY, 6900, 1796480000)] });
  const out = await observeOnce({
    state: { v: STATE_VERSION, startedAt: '2026-12-05T13:50:37.000Z', startedAtSeconds: 1796478637, cursor: null, seen: {} },
    contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [raw], next: false }]),
    readLive: async () => ({ queued: true, value: '6900', eta: '1796480000' }),
    pinnedAt: '1796478700.000000000',
    nowSeconds: () => 1796478901,
  });
  assert.equal(out.events[0].status, 'AWAITING_READBACK');
});

test('a failed or foreign record is not decoded', () => {
  const good = record({ hash: '0xdd01', timestamp: '1796478701.0', logs: [proposedLog(KEY, 6690, 1796480000)] });
  assert.equal(decodeRecordSafe({ ...good, result: 'FAILED' }).length, 0);
  assert.equal(decodeRecordSafe({ ...good, contract_id: '0.0.999' }).length, 0);
  assert.equal(decodeRecordSafe(good).length, 1);
});

test('the log index comes from the record, so a second log in one transaction is distinct', () => {
  const logs = [proposedLog(KEY, 6690, 1796480000), proposedLog(KEY, 6900, 1796481000)];
  const raw = record({ hash: '0xee01', timestamp: '1796478702.0', logs });
  const ids = decodeRecordSafe(raw).map((e) => e.id);
  assert.equal(new Set(ids).size, 2);
});

test('a deferred event is emitted once on the next pass and then deduped', async () => {
  const raw = record({ hash: '0xdefer1', timestamp: '1796478900.000000000', logs: [proposedLog(KEY, 6900, 1796480000)] });
  const start = { v: STATE_VERSION, startedAt: '2026-12-05T13:50:37.000Z', startedAtSeconds: 1796478637, cursor: null, seen: {} };
  const readLive = async () => ({ queued: true, value: '6900', eta: '1796480000' });
  const first = await observeOnce({
    state: start, contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [raw], next: false }]), readLive,
    pinnedAt: '1796478700.000000000', nowSeconds: () => 1796478901,
  });
  assert.equal(first.events[0].status, 'AWAITING_READBACK');
  assert.equal(Object.keys(first.state.seen).length, 0, 'a deferred event is not remembered as seen');
  assert.equal(first.state.cursor, null, 'the cursor does not move past a deferred event');

  const second = await observeOnce({
    state: first.state, contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [raw], next: false }]), readLive,
    pinnedAt: '1796478950.000000000', nowSeconds: () => 1796478951,
  });
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].status, 'QUEUED_WAITING');
  assert.equal(Object.keys(second.state.seen).length, 1);

  const third = await observeOnce({
    state: second.state, contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [raw], next: false }]), readLive,
    pinnedAt: '1796479000.000000000', nowSeconds: () => 1796479001,
  });
  assert.equal(third.events.length, 0, 'a restart does not re-emit it');
});

test('a deferred newer proposal does not supersede a readable older one', async () => {
  const old = record({ hash: '0xolder', timestamp: '1796478700.500000000', logs: [proposedLog(KEY, 6690, 1796480000)] });
  const newer = record({ hash: '0xnewer', timestamp: '1796478900.000000000', logs: [proposedLog(KEY, 6900, 1796481000)] });
  const out = await observeOnce({
    state: { v: STATE_VERSION, startedAt: '2026-12-05T13:50:37.000Z', startedAtSeconds: 1796478637, cursor: null, seen: {} },
    contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [old, newer], next: false }]),
    readLive: async () => ({ queued: true, value: '6690', eta: '1796480000' }),
    pinnedAt: '1796478800.000000000', nowSeconds: () => 1796478901,
  });
  assert.equal(out.events[0].status, 'QUEUED_WAITING', 'the readable proposal is not marked superseded');
  assert.equal(out.events[1].status, 'AWAITING_READBACK');
});

test('strict mode requires result, emitter and index on a live read', () => {
  const good = record({ hash: '0xstrict', timestamp: '1796478701.0', logs: [proposedLog(KEY, 6690, 1796480000)] });
  assert.equal(decodeRecord(good, iface, { contractId: CONTRACT, strict: true }).length, 0, 'fixture logs carry no mirror index');
  const withIndex = { ...good, result: 'SUCCESS', contract_id: CONTRACT, logs: good.logs.map((l, i) => ({ ...l, contract_id: CONTRACT, index: i })) };
  assert.equal(decodeRecord(withIndex, iface, { contractId: CONTRACT, strict: true }).length, 1);
});

test('ordering uses nanos, not floats', async () => {
  const a = record({ hash: '0xn1', timestamp: '1796478000.000000001', logs: [proposedLog(KEY, 6690, 1796480000)] });
  const b = record({ hash: '0xn2', timestamp: '1796478000.000000002', logs: [proposedLog(KEY, 6700, 1796480001)] });
  const out = await observeOnce({
    state: { v: STATE_VERSION, startedAt: '2026-12-05T13:50:37.000Z', startedAtSeconds: 1796478637, cursor: null, seen: {} },
    contractId: CONTRACT, iface,
    fetchPage: pager([{ records: [b, a], next: false }]),
    readLive: async () => ({ queued: true, value: '6700', eta: '1796480001' }),
    pinnedAt: '1796479000.000000000', nowSeconds: () => 1796479001,
  });
  assert.deepEqual(out.events.map((e) => e.txHash), ['0xn1', '0xn2']);
});
