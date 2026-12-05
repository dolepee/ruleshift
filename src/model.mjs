// Real model adapter. Any OpenAI-compatible chat endpoint works; the defaults
// point at the key already provisioned for this project's own use.
const ENDPOINT = process.env.MODEL_ENDPOINT ?? 'https://api.openai.com/v1/chat/completions';
const MODEL = process.env.MODEL_NAME ?? 'gpt-5.4-mini';
const KEY = process.env.OPENAI_API_KEY ?? process.env.MODEL_API_KEY;

const SYSTEM = `You extract a single protocol parameter change from a governance notice.
Return JSON only, with exactly these seven fields:
  "market": the market the notice names, for example "HBAR"; a protocol or app
              name such as "Bonzo" is not a market. Use "unknown" if none is named
  "asset": the asset or pair the notice names, or "unknown" if it names none
  "parameter": "liquidationThresholdBps" ONLY when the notice explicitly says
               liquidation threshold, liquidation ratio or liquidation LTV;
               "originationLtv" for an origination, initial or maximum LTV that
               governs new loans only; "borrowCap" for a borrowing limit or debt
               ceiling change; otherwise "other". A bare "LTV" with no context is
               "other", never a liquidation threshold.
  "oldValue": the value being replaced, or null if the notice does not say
  "newValue": the value the parameter changes TO. For a threshold, basis points
              as an integer (68% -> 6800). For other parameters, the plain number
  "effectiveTime": ISO 8601 UTC timestamp when the change takes effect, or null
  "sourcePassage": the exact sentence from the notice, copied character for
              character, that states the change. Never paraphrase and never
              return the whole notice, unless the notice is a single sentence.
Do not explain. If the notice names no change, use {"parameter":"other","newValue":0}.`;

/** Is a model credential present? A keyless preflight must not call a model. */
export function modelConfigured() {
  return Boolean(KEY);
}

export function modelAdapter(opts = {}) {
  const endpoint = opts.endpoint ?? ENDPOINT;
  const model = opts.model ?? MODEL;
  const key = opts.apiKey ?? KEY;
  return async function propose(text) {
    if (!key) throw new Error('no model key configured');
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: text }],
        response_format: { type: 'json_object' },
        max_completion_tokens: 400,
      }),
    });
    if (!res.ok) throw new Error(`model ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const body = await res.json();
    const content = body.choices?.[0]?.message?.content ?? '{}';
    const parsed = JSON.parse(content);
    return {
      market: String(parsed.market ?? 'unknown'),
      asset: String(parsed.asset ?? 'unknown'),
      parameter: String(parsed.parameter ?? 'other'),
      oldValue: parsed.oldValue ?? null,
      newValue: Number(parsed.newValue),
      effectiveTime: parsed.effectiveTime ?? null,
      sourcePassage: String(parsed.sourcePassage ?? ''),
    };
  };
}
