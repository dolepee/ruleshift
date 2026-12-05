// Bankr extraction adapter. The endpoint and the model are pinned here, not
// chosen by a caller or by a provider default. There is no OpenAI fallback: if
// the Bankr key or model is absent, the adapter refuses to be created.

import { validateExtraction } from '../schema.mjs';

export const BANKR_ENDPOINT = 'https://llm.bankr.bot/v1/chat/completions';

const PROMPT = (notice) => `Extract exactly one governance change from this notice as JSON with keys market, asset, parameter, oldValue, newValue, effectiveTime, sourcePassage. sourcePassage must be copied verbatim from the notice. Reply with JSON only.\n\nNOTICE:\n${notice}`;

export class ProviderConfigError extends Error {}

export function createModelAdapter({ apiKey, model, fetchImpl = fetch, market = 'HBAR', asset = 'HBAR' } = {}) {
  if (!apiKey) throw new ProviderConfigError('BANKR_LLM_KEY is required');
  if (!model) throw new ProviderConfigError('BANKR_MODEL is required; there is no default model');
  return async function extract(notice, signal) {
    const started = Date.now();
    const res = await fetchImpl(BANKR_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'You extract structured fields from governance notices and reply with JSON only.' },
          { role: 'user', content: PROMPT(notice) },
        ],
        temperature: 0,
        max_completion_tokens: 400,
        response_format: { type: 'json_object' },
      }),
      signal,
    });
    if (!res.ok) throw new Error(`provider ${res.status}`);
    const body = await res.json();
    const text = body?.choices?.[0]?.message?.content ?? '';
    let proposed;
    try { proposed = JSON.parse(text); } catch { return { ok: false, reason: 'MODEL_OUTPUT_NOT_JSON', modelLabel: model, latencyMs: Date.now() - started }; }
    const checked = validateExtraction(proposed, notice, { market, asset });
    if (!checked.ok) return { ok: false, reason: checked.reason, modelLabel: model, latencyMs: Date.now() - started };
    return { ok: true, fields: checked.fields, modelLabel: model, latencyMs: Date.now() - started };
  };
}
