// Real model adapter. Any OpenAI-compatible chat endpoint works; the defaults
// point at the key already provisioned for this project's own use.
const ENDPOINT = process.env.MODEL_ENDPOINT ?? 'https://api.openai.com/v1/chat/completions';
const MODEL = process.env.MODEL_NAME ?? 'gpt-5.4-mini';
const KEY = process.env.OPENAI_API_KEY ?? process.env.MODEL_API_KEY;

const SYSTEM = `You extract a single protocol parameter change from a governance notice.
Return JSON only, with exactly two fields:
  "parameter": "liquidationThresholdBps" ONLY when the notice explicitly says
               liquidation threshold, liquidation ratio or liquidation LTV;
               "originationLtv" for an origination, initial or maximum LTV that
               governs new loans only; "borrowCap" for a borrowing limit or debt
               ceiling change; otherwise "other". A bare "LTV" with no context is
               "other", never a liquidation threshold.
  "newValue": the value the parameter changes TO. For a threshold, basis points
              as an integer (68% -> 6800). For other parameters, the plain number
Do not explain. If the notice names no change, use {"parameter":"other","newValue":0}.`;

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
        max_completion_tokens: 100,
      }),
    });
    if (!res.ok) throw new Error(`model ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const body = await res.json();
    const content = body.choices?.[0]?.message?.content ?? '{}';
    const parsed = JSON.parse(content);
    return { parameter: String(parsed.parameter ?? 'other'), newValue: Number(parsed.newValue) };
  };
}
