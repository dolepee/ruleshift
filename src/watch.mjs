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
export function decodeRecord(raw, iface, { contractId, strict = false }) {
  const out = [];
  if (raw?.result !== 'SUCCESS' && (strict || raw?.result)) return out;
  if (String(raw?.contract_id ?? '') !== String(contractId) && (strict || raw?.contract_id)) return out;
  const logs = Array.isArray(raw?.logs) ? raw.logs : [];
  logs.forEach((log, position) => {
    if (String(log?.contract_id ?? '') !== String(contractId) && (strict || log?.contract_id)) return;
    if (strict && !Number.isInteger(log?.index)) return;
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
    const cmp = compareConsensus(a.timestamp, b.timestamp);
    if (cmp === null) return 0;
    if (cmp !== 0) return cmp;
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
  strict = false,
}) {
  const startedAt = state.startedAt ?? new Date(nowSeconds() * 1000).toISOString();
  const startedAtSeconds = state.startedAtSeconds ?? Math.floor(Date.parse(startedAt) / 1000);
  const seen = { ...(state.seen ?? {}) };
  const collected = [];
  const pendingSeen = new Set();
  let fetchedCursor = state.cursor ?? null;
  let pages = 0;

  // Read everything first; nothing is applied until the pass is complete.
  for (;;) {
    const page = await fetchPage({ cursor: fetchedCursor, limit });
    pages += 1;
    const records = Array.isArray(page?.records) ? page.records : [];
    for (const raw of records) {
      for (const event of decodeRecord(raw, iface, { contractId, strict })) {
        if (seen[event.id] || pendingSeen.has(event.id)) continue;
        pendingSeen.add(event.id);
        collected.push(event);
      }
      if (raw?.timestamp) fetchedCursor = raw.timestamp;
    }
    if (!page?.next || records.length === 0 || pages > 50) break;
  }

  const ordered = orderEvents(collected);
  const readable = (event) => {
    if (!pinnedAt) return true;
    const cmp = compareConsensus(event.timestamp, pinnedAt);
    return cmp === null ? true : cmp <= 0;
  };

  // Only readable proposals can supersede anything: a proposal mined after the
  // pin is not evidence that an older one was replaced.
  const newestByKey = new Map();
  for (const event of ordered) {
    if (event.kind !== 'PROPOSED' || !readable(event)) continue;
    newestByKey.set(event.key, event);
  }

  const events = [];
  let firstDeferred = -1;
  for (let i = 0; i < ordered.length; i += 1) {
    const event = ordered[i];
    const observed = compareConsensus(event.timestamp, `${startedAtSeconds}.0`);
    const label = observed === null ? 'LABEL_UNKNOWN' : (observed >= 0 ? 'OBSERVED_NEW' : 'HISTORICAL_CATCHUP');
    if (!readable(event)) {
      if (firstDeferred === -1) firstDeferred = i;
      events.push({ ...event, label, status: 'AWAITING_READBACK', detail: { pinnedAt } });
      continue;
    }
    const live = await readLive(event.key);
    const newest = newestByKey.get(event.key);
    const supersededBy = event.kind === 'PROPOSED' && newest && newest.id !== event.id ? newest.txHash : null;
    const verdict = classify(event, { live, nowSeconds: nowSeconds(), supersededBy });
    seen[event.id] = true;
    events.push({ ...event, label, ...verdict });
  }

  // The cursor may not move past an event that was deferred: otherwise the next
  // pass would never see it again.
  const cursor = firstDeferred === -1
    ? fetchedCursor
    : (ordered[firstDeferred - 1]?.timestamp ?? state.cursor ?? null);

  return { state: { v: STATE_VERSION, startedAt, startedAtSeconds, cursor, seen }, events, pages };
}
