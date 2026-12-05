// Read-only observation of a RuleShift market.
//
// There is no wallet, no key, no client and no submit path in this module: it
// reads mirror records and the market's own view functions and reports what it
// saw. Observing an event is not a decision to pay, and a historical catch-up is
// not evidence that anything was watched live.

export const STATE_VERSION = 2;

/** Hedera consensus times are "seconds.nanos"; ISO strings are not comparable to them. */
export function consensusSeconds(value) {
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(String(value ?? ''));
  if (!m) return null;
  return { sec: Number(m[1]), nano: Number((m[2] ?? '0').padEnd(9, '0')) };
}

export const compareConsensus = (a, b) => {
  const x = consensusSeconds(a);
  const y = consensusSeconds(b);
  if (!x || !y) return null;
  return x.sec === y.sec ? x.nano - y.nano : x.sec - y.sec;
};

export const eventId = (contractId, txHash, logIndex) => `${contractId}:${String(txHash).toLowerCase()}:${logIndex}`;

const decimal = (v) => (v === undefined || v === null ? null : String(v));

/** Decode the Proposed/Activated logs in one mirror record. Never throws on shape. */
export function decodeRecord(raw, iface, { contractId }) {
  const out = [];
  if (raw?.result && raw.result !== 'SUCCESS') return out;
  if (raw?.contract_id && String(raw.contract_id) !== String(contractId)) return out;
  const logs = Array.isArray(raw?.logs) ? raw.logs : [];
  logs.forEach((log, position) => {
    if (log?.contract_id && String(log.contract_id) !== String(contractId)) return;
    const index = Number.isInteger(log?.index) ? log.index : position;
    let parsed = null;
    try {
      const data = String(log.data ?? '0x');
      parsed = iface.parseLog({ topics: log.topics ?? [], data: data.startsWith('0x') ? data : `0x${data}` });
    } catch {
      return;
    }
    if (parsed?.name !== 'Proposed' && parsed?.name !== 'Activated') return;
    out.push({
      kind: parsed.name === 'Proposed' ? 'PROPOSED' : 'ACTIVATED',
      id: eventId(contractId, raw.hash, index),
      txHash: raw.hash,
      logIndex: index,
      timestamp: raw.timestamp,
      key: decimal(parsed.args.key),
      value: decimal(parsed.args.value),
      eta: parsed.name === 'Proposed' ? decimal(parsed.args.eta) : null,
      // `args.at` is Array.prototype.at, not the event field; take it positionally.
      at: parsed.name === 'Activated' ? decimal(parsed.args[2]) : null,
    });
  });
  return out;
}

export function orderEvents(events) {
  return [...events].sort((a, b) => {
    const at = Number.parseFloat(String(a.timestamp));
    const bt = Number.parseFloat(String(b.timestamp));
    if (at !== bt) return at - bt;
    return a.logIndex - b.logIndex;
  });
}

/**
 * Classify one event against the market's own view at observation time.
 * The ETA is the earliest activation time, never a deadline.
 */
export function classify(event, { live, nowSeconds, supersededBy = null }) {
  if (supersededBy) return { status: 'SUPERSEDED', detail: { by: supersededBy } };
  if (event.kind === 'ACTIVATED') {
    // The activation log is evidence in itself. A queue present now is a later
    // proposal, not a failure of this activation.
    return { status: 'ACTIVATED', detail: { queuedNow: Boolean(live?.queued) } };
  }
  if (!live) return { status: 'READBACK_UNAVAILABLE' };
  if (live.queued !== true) return { status: 'NOT_QUEUED_NOW' };
  if (String(live.value) !== String(event.value) || String(live.eta) !== String(event.eta)) {
    return { status: 'READBACK_MISMATCH', detail: { liveValue: String(live.value), liveEta: String(live.eta) } };
  }
  if (nowSeconds === null || nowSeconds === undefined) return { status: 'QUEUED_WAITING' };
  return { status: nowSeconds >= Number(event.eta) ? 'PAST_ETA_UNACTIVATED' : 'QUEUED_WAITING' };
}

/**
 * One observation pass over injected dependencies. State is mutated only by the
 * caller, using the returned copy, and only after every page and readback
 * succeeded: a failure cannot advance the cursor past unprocessed records.
 */
export async function observeOnce({
  state,
  contractId,
  iface,
  fetchPage,
  readLive,
  pinnedAt = null,   // consensus time of the pinned block, when the caller has one
  nowSeconds = () => Math.floor(Date.now() / 1000),
  limit = 100,
}) {
  const startedAt = state.startedAt ?? new Date(nowSeconds() * 1000).toISOString();
  const startedAtSeconds = state.startedAtSeconds ?? Math.floor(Date.parse(startedAt) / 1000);
  const seen = { ...(state.seen ?? {}) };
  const collected = [];
  let nextCursor = state.cursor ?? null;
  let pages = 0;

  for (;;) {
    const page = await fetchPage({ cursor: nextCursor, limit });
    pages += 1;
    const records = Array.isArray(page?.records) ? page.records : [];
    for (const raw of records) {
      for (const event of decodeRecord(raw, iface, { contractId })) {
        if (seen[event.id]) continue;
        seen[event.id] = true;
        collected.push(event);
      }
      if (raw?.timestamp) nextCursor = raw.timestamp;
    }
    if (!page?.next || records.length === 0 || pages > 50) break;
  }

  const ordered = orderEvents(collected);
  const newestByKey = new Map();
  for (const event of ordered) {
    if (event.kind === 'PROPOSED') newestByKey.set(event.key, event);
  }

  const events = [];
  for (const event of ordered) {
    const observed = compareConsensus(event.timestamp, `${startedAtSeconds}.0`);
    const label = observed === null
      ? 'LABEL_UNKNOWN'
      : (observed >= 0 ? 'OBSERVED_NEW' : 'HISTORICAL_CATCHUP');
    const newerThanPin = pinnedAt ? compareConsensus(event.timestamp, pinnedAt) : null;
    if (newerThanPin !== null && newerThanPin > 0) {
      events.push({ ...event, label, status: 'AWAITING_READBACK', detail: { pinnedAt } });
      continue;
    }
    const live = await readLive(event.key);
    const newest = newestByKey.get(event.key);
    const supersededBy = event.kind === 'PROPOSED' && newest && newest.id !== event.id ? newest.txHash : null;
    const verdict = classify(event, { live, nowSeconds: nowSeconds(), supersededBy });
    events.push({ ...event, label, ...verdict });
  }

  return { state: { v: STATE_VERSION, startedAt, startedAtSeconds, cursor: nextCursor, seen }, events, pages };
}
