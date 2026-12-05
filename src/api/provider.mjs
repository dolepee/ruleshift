// Bankr extraction adapter.
//
// Shape is pinned to Bankr's documented OpenAI-compatible endpoint:
//   POST https://llm.bankr.bot/v1/chat/completions
//   header X-API-Key: bk_...            (not an Authorization bearer)
//   body { model, messages, temperature, max_tokens }
// There is no OpenAI fallback and no default model. Failures return a sanitized
// diagnostic so an operator can tell an upstream rejection from a transport
// failure without seeing the key or the whole response body.

import { validateExtraction } from '../schema.mjs';

export const BANKR_ENDPOINT = 'https://llm.bankr.bot/v1/chat/completions';

const PROMPT = (notice) => `Extract exactly one governance change from this notice as JSON with keys market, asset, parameter, oldValue, newValue, effectiveTime, sourcePassage. Use parameter liquidationThresholdBps, originationLtv, or borrowCap. Percent thresholds are basis points. Use effectiveTime null if missing. sourcePassage must be copied verbatim from the notice. Reply with JSON only.\n\nNOTICE:\n${notice}`;

export class ProviderConfigError extends Error {}
// Only accept written aliases of the purpose-built RuleShift HBAR market.
// Other protocols and assets remain rejected by validateExtraction.
const ruleShiftHbarAliases = new Set(['ruleshift hbar', 'ruleshift hbar market', 'hbar market']);
function normalizeMarket(proposed, market, asset) {
  const hbar = (v) => String(v ?? '').trim().toLowerCase() === 'hbar';
  if (!proposed || typeof proposed !== 'object' || !hbar(market) || !hbar(asset)) return proposed;
  const label = String(proposed.market ?? '').trim().toLowerCase();
  return ruleShiftHbarAliases.has(label) ? { ...proposed, market } : proposed;
}


const SECRET_PATTERNS = [/bk_[A-Za-z0-9_-]{6,}/g, /Bearer\s+[A-Za-z0-9._-]+/gi];

export function sanitizeSnippet(text, limit = 200) {
  let out = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]');
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > limit ? `${out.slice(0, limit)}…` : out;
}

export function classifyUpstream({ status, body, headers } = {}) {
  const parsed = (() => { try { return JSON.parse(body); } catch { return null; } })();
  const err = parsed?.error ?? parsed;
  return {
    kind: 'UPSTREAM_STATUS',
    status,
    code: err?.code ?? err?.type ?? null,
    message: err?.message ? sanitizeSnippet(err.message, 120) : null,
    requestId: headers?.['x-request-id'] ?? parsed?.request_id ?? null,
    snippet: sanitizeSnippet(body),
  };
}

export function createModelAdapter({ apiKey, model, fetchImpl = fetch, market = 'HBAR', asset = 'HBAR', timeoutMs = 8_000 } = {}) {
  if (!apiKey) throw new ProviderConfigError('BANKR_LLM_KEY is required');
  if (!model) throw new ProviderConfigError('BANKR_MODEL is required; there is no default model');
  return async function extract(notice, signal) {
    const started = Date.now();
    let res;
    try {
      res = await fetchImpl(BANKR_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-API-Key': apiKey },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: 'You extract structured fields from governance notices and reply with JSON only.' },
            { role: 'user', content: PROMPT(notice) },
          ],
          max_completion_tokens: 400,
          response_format: { type: 'json_object' },
        }),
        // Workerd on our compatibility date rejects 'error' before networking.
        // Stop at a 3xx response so the Bankr credential is never redirected.
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      return {
        ok: false, reason: 'MODEL_TRANSPORT', modelLabel: model, latencyMs: Date.now() - started,
        diagnostic: { kind: 'TRANSPORT', name: error?.name ?? 'Error', aborted: error?.name === 'AbortError' || error?.name === 'TimeoutError', message: sanitizeSnippet(error?.message ?? '', 120) },
      };
    }

    if (res.status >= 300 && res.status < 400) {
      return { ok: false, reason: 'MODEL_UPSTREAM_STATUS', modelLabel: model, latencyMs: Date.now() - started, diagnostic: { kind: 'UPSTREAM_STATUS', status: res.status } };
    }
    if (!res.ok) {
      let body = '';
      try { body = await res.text(); } catch { body = ''; }
      return {
        ok: false, reason: 'MODEL_UPSTREAM_STATUS', modelLabel: model, latencyMs: Date.now() - started,
        diagnostic: classifyUpstream({ status: res.status, body, headers: res.headers ?? {} }),
      };
    }

    let body;
    try { body = await res.json(); } catch {
      return { ok: false, reason: 'MODEL_UPSTREAM_BODY', modelLabel: model, latencyMs: Date.now() - started, diagnostic: { kind: 'UPSTREAM_BODY', status: res.status } };
    }

    const text = body?.choices?.[0]?.message?.content ?? '';
    if (!text) {
      return { ok: false, reason: 'MODEL_EMPTY_OUTPUT', modelLabel: model, latencyMs: Date.now() - started, diagnostic: { kind: 'MODEL_OUTPUT', finishReason: body?.choices?.[0]?.finish_reason ?? null } };
    }
    let proposed;
    try { proposed = JSON.parse(text); } catch {
      return { ok: false, reason: 'MODEL_OUTPUT_NOT_JSON', modelLabel: model, latencyMs: Date.now() - started, diagnostic: { kind: 'MODEL_OUTPUT', contentLength: text.length, snippet: sanitizeSnippet(text, 120) } };
    }
    const checked = validateExtraction(normalizeMarket(proposed, market, asset), notice, { market, asset });
    if (!checked.ok) {
      return { ok: false, reason: checked.reason, modelLabel: model, latencyMs: Date.now() - started, diagnostic: { kind: 'SCHEMA', reason: checked.reason } };
    }
    return { ok: true, fields: checked.fields, modelLabel: model, latencyMs: Date.now() - started };
  };
}
