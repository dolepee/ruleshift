// OpenAI-compatible extraction adapter. Returns already-validated fields, so the
// handler never has to trust raw model output. No key is ever logged or returned.

import { validateExtraction } from '../schema.mjs';

const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MODEL = process.env.MODEL_NAME ?? 'gpt-5.4-mini';

const PROMPT = (notice) => `Extract exactly one governance change from this notice as JSON with keys market, asset, parameter, oldValue, newValue, effectiveTime, sourcePassage. sourcePassage must be copied verbatim from the notice. Reply with JSON only.\n\nNOTICE:\n${notice}`;

export function createModelAdapter({ apiKey, endpoint = process.env.MODEL_ENDPOINT ?? DEFAULT_ENDPOINT, model = DEFAULT_MODEL, fetchImpl = fetch, market = 'HBAR', asset = 'HBAR' } = {}) {
  if (!apiKey) throw new Error('a model key is required to create the adapter');
  return async function extract(notice, signal) {
    const started = Date.now();
    const res = await fetchImpl(endpoint, {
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
    try { proposed = JSON.parse(text); } catch { return { ok: false, reason: 'MODEL_OUTPUT_NOT_JSON', modelLabel: body?.model ?? model, latencyMs: Date.now() - started }; }
    const checked = validateExtraction(proposed, notice, { market, asset });
    if (!checked.ok) return { ok: false, reason: checked.reason, modelLabel: body?.model ?? model, latencyMs: Date.now() - started };
    return { ok: true, fields: checked.fields, modelLabel: body?.model ?? model, latencyMs: Date.now() - started };
  };
}
