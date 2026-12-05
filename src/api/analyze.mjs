// Read-only public analyzer handler.
//
// POST /api/analyze  {"notice":"..."}
//
// The model only proposes fields. The queue check reads the market at a pinned
// block, and nothing is called verified unless that read matches. There is no
// signer, no key in the response, and no payable path in this module.

export const LIMITS = {
  maxNoticeChars: 1_600,
  maxBodyBytes: 8_000,
  maxResponseBytes: 16_000,
  modelTimeoutMs: 8_000,
  chainTimeoutMs: 4_000,
};

const json = (status, body, headers = {}) => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  body: JSON.stringify(body),
});

// The correlation id travels in the body and in a header, so a caller can quote
// one value when reporting a failure.
const fail = (status, code, message, extra = {}) => json(status, { ok: false, code, message, ...extra }, extra.requestId ? { 'x-correlation-id': extra.requestId } : {});

// Fixed public categories. A caller learns what class of failure occurred, its
// HTTP status and our correlation id — never an upstream message, response body
// or request metadata. The detail stays in the server log under the same id.
export const FAILURE_CATEGORY = {
  DEPENDENCY_UNREACHABLE: 'DEPENDENCY_UNREACHABLE',
  DEPENDENCY_TIMEOUT: 'DEPENDENCY_TIMEOUT',
  DEPENDENCY_REJECTED: 'DEPENDENCY_REJECTED',
  DEPENDENCY_BAD_RESPONSE: 'DEPENDENCY_BAD_RESPONSE',
  MODEL_OUTPUT_INVALID: 'MODEL_OUTPUT_INVALID',
};

export function categorize(diagnostic, { timedOut = false } = {}) {
  if (timedOut) return FAILURE_CATEGORY.DEPENDENCY_TIMEOUT;
  switch (diagnostic?.kind) {
    case 'TRANSPORT': return diagnostic.aborted ? FAILURE_CATEGORY.DEPENDENCY_TIMEOUT : FAILURE_CATEGORY.DEPENDENCY_UNREACHABLE;
    case 'UPSTREAM_STATUS': return FAILURE_CATEGORY.DEPENDENCY_REJECTED;
    case 'UPSTREAM_BODY':
    case 'MODEL_OUTPUT': return FAILURE_CATEGORY.DEPENDENCY_BAD_RESPONSE;
    case 'SCHEMA': return FAILURE_CATEGORY.MODEL_OUTPUT_INVALID;
    default: return FAILURE_CATEGORY.DEPENDENCY_UNREACHABLE;
  }
}

export class AllowanceExhausted extends Error {
  constructor(resetAt) { super('allowance exhausted'); this.resetAt = resetAt ?? null; }
}

/**
 * @param {{extract: (notice: string, signal: AbortSignal) => Promise<object>,
 *          chain: {read: (q: {parameter: string, value: string}, signal: AbortSignal) => Promise<object>},
 *          allowance: {reserve: () => Promise<{id: string} | void>, release?: (id: string) => Promise<void>},
 *          limits?: Partial<typeof LIMITS>, now?: () => number}} deps
 */
export function createAnalyzeHandler({ extract, chain, allowance, limits = {}, providerEnabled = false, now = () => Date.now(), log = () => {}, newId = () => globalThis.crypto?.randomUUID?.() ?? `${now()}-${Math.random().toString(16).slice(2)}` }) {
  const L = { ...LIMITS, ...limits };

  return async function handler(request) {
    const started = now();
    const requestId = newId();
    if (request.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED', 'use POST with a JSON body');

    const contentType = String(request.headers?.['content-type'] ?? '').toLowerCase();
    if (!contentType.includes('application/json')) return fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json');

    const raw = typeof request.body === 'string' ? request.body : '';
    if (raw.length > L.maxBodyBytes) return fail(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${L.maxBodyBytes} bytes`);

    let parsed;
    try { parsed = JSON.parse(raw || '{}'); } catch { return fail(400, 'INVALID_JSON', 'body is not valid JSON'); }
    const notice = typeof parsed?.notice === 'string' ? parsed.notice.trim() : '';
    if (!notice) return fail(400, 'NOTICE_REQUIRED', 'notice must be a non-empty string');
    if (notice.length > L.maxNoticeChars) return fail(413, 'NOTICE_TOO_LONG', `notice exceeds ${L.maxNoticeChars} characters`);

    if (!providerEnabled) return fail(503, 'PROVIDER_DISABLED', 'the model provider is disabled on this deployment');

    // A durable allowance is reserved BEFORE the provider is called, and it is
    // never returned afterwards: once a request is dispatched it may have been
    // charged, so releasing would inflate the quota we promised to enforce.
    let reservation = null;
    try {
      reservation = await allowance.reserve();
    } catch (error) {
      if (error instanceof AllowanceExhausted) {
        return fail(429, 'ALLOWANCE_EXHAUSTED', 'the analysis allowance is exhausted', { resetAt: error.resetAt });
      }
      return fail(503, 'ALLOWANCE_UNAVAILABLE', 'the quota ledger is unavailable or corrupt; refusing to spend');
    }
    if (!reservation?.id) return fail(503, 'ALLOWANCE_UNAVAILABLE', 'the quota ledger returned no reservation');

    const modelAbort = AbortSignal.timeout ? AbortSignal.timeout(L.modelTimeoutMs) : undefined;
    let extracted;
    try {
      extracted = await extract(notice, modelAbort);
    } catch (error) {
      // No release: the provider call was dispatched and may have been charged.
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      // The reservation is counted because a request was dispatched. Whether the
      // provider billed for it is unknown, so we say counted, not charged.
      const category = categorize(error?.diagnostic, { timedOut });
      log({ requestId, category, status: timedOut ? 504 : 502, diagnostic: error?.diagnostic ?? null, error: String(error?.message ?? '') });
      return fail(timedOut ? 504 : 502, category, 'the extraction step failed',
        { requestId, reservation: { counted: true }, billing: 'UNCONFIRMED', retryable: true });
    }
    if (!extracted?.ok) {
      // A named upstream failure is reported with its sanitized diagnostic and
      // its own status code, so an operator can tell 401 from a timeout.
      if (extracted?.reason === 'MODEL_TRANSPORT' || extracted?.reason === 'MODEL_UPSTREAM_STATUS' || extracted?.reason === 'MODEL_UPSTREAM_BODY' || extracted?.reason === 'MODEL_EMPTY_OUTPUT') {
        const category = categorize(extracted.diagnostic);
        log({ requestId, category, status: 502, diagnostic: extracted.diagnostic ?? null });
        return fail(502, category, 'the extraction step failed',
          { requestId, reservation: { counted: true }, billing: 'UNCONFIRMED', upstreamStatus: Number.isInteger(extracted.diagnostic?.status) && extracted.diagnostic.status >= 400 && extracted.diagnostic.status <= 599 ? extracted.diagnostic.status : undefined, retryable: false });
      }
      return json(200, {
        ok: true, model: { label: extracted?.modelLabel ?? 'unknown', latencyMs: now() - started },
        requestId,
        extraction: null, verification: { status: 'NOT_ATTEMPTED' },
        decision: { verdict: 'REFUSE', reason: extracted?.reason ?? 'EXTRACTION_REFUSED', category: categorize(extracted?.diagnostic) },
      });
    }

    const fields = extracted.fields ?? {};
    let chainRead;
    const chainAbort = AbortSignal.timeout ? AbortSignal.timeout(L.chainTimeoutMs) : undefined;
    try {
      chainRead = await chain.read({ parameter: fields.parameter, value: String(fields.newValue), memoEffectiveTime: fields.effectiveTime ?? null }, chainAbort);
    } catch {
      chainRead = { status: 'REFUSED', reason: 'CHAIN_UNAVAILABLE' };
    }

    // A refusal is not a verdict about the notice: it says this service cannot
    // certify the queue right now, and nothing is called verified.
    if (chainRead?.status !== 'OK') {
      const reason = chainRead?.reason ?? 'CHAIN_UNAVAILABLE';
      return json(200, {
        ok: true, model: { label: extracted.modelLabel ?? 'unknown', latencyMs: now() - started },
        extraction: pick(fields),
        verification: { status: 'NOT_VERIFIED', reason, block: chainRead?.block ?? null, blockTimestamp: chainRead?.blockTimestamp ?? null },
        decision: { verdict: 'HOLD', reason },
      });
    }

    const queued = chainRead.queued === true;
    const matches = queued && String(chainRead.value) === String(fields.newValue);
    const verification = {
      status: matches ? 'VERIFIED_QUEUE_MATCH' : (queued ? 'MISMATCH' : 'NOT_QUEUED'),
      block: chainRead.block ?? null,
      blockTimestamp: chainRead.blockTimestamp ?? null,
      pastEta: Boolean(chainRead.pastEta),
      queue: queued ? { key: chainRead.key, value: String(chainRead.value), eta: String(chainRead.eta), used: Boolean(chainRead.used) } : null,
    };

    return json(200, {
      ok: true,
      requestId,
      model: { label: extracted.modelLabel ?? 'unknown', latencyMs: now() - started },
      extraction: pick(fields),
      verification,
      decision: decideFrom(fields, verification, { nowSeconds: Math.floor(now() / 1000) }),
      limits: { maxNoticeChars: L.maxNoticeChars, maxBodyBytes: L.maxBodyBytes, modelTimeoutMs: L.modelTimeoutMs },
    });
  };
}

const pick = (f) => ({
  parameter: f.parameter ?? null, oldValue: f.oldValue ?? null, newValue: f.newValue ?? null,
  effectiveTime: f.effectiveTime ?? null, sourcePassage: f.sourcePassage ?? null,
  marketInferred: Boolean(f.marketInferred), assetInferred: Boolean(f.assetInferred),
});

function decideFrom(fields, verification, { nowSeconds = null } = {}) {
  if (verification.status !== 'VERIFIED_QUEUE_MATCH') {
    return { verdict: 'REFUSE', reason: verification.status === 'NOT_QUEUED' ? 'NO_QUEUED_CHANGE' : 'QUEUE_MISMATCH' };
  }
  if (fields.parameter === 'originationLtv') return { verdict: 'HOLD', reason: 'ORIGINATION_ONLY_CHANGE' };
  if (fields.parameter === 'borrowCap') return { verdict: 'HOLD', reason: 'PARAMETER_DOES_NOT_AFFECT_EXISTING_POSITIONS' };
  if (fields.parameter === 'liquidationThresholdBps') {
    const eta = verification.queue ? Number(verification.queue.eta) : null;
    if (eta && nowSeconds !== null && nowSeconds >= eta) {
      return { verdict: 'REPAY_CANDIDATE', reason: 'NO_PROACTIVE_REPAYMENT_POST_ETA', note: 'the queue is already activatable; a proactive repayment no longer precedes the change' };
    }
    return { verdict: 'REPAY_CANDIDATE', reason: 'QUEUED_THREAT_VERIFIED' };
  }
  return { verdict: 'REFUSE', reason: 'UNSUPPORTED_PARAMETER' };
}
