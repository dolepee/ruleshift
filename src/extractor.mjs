// Notice extraction. The extractor is deliberately dumb and auditable: it pulls
// a parameter and a number out of prose and quotes the sentence it came from.
// A language model may propose fields, but everything it proposes goes through
// validateFields() before the deterministic engine sees it.

const PERCENT = /(\d+(?:\.\d+)?)\s*(?:%|per\s?cent|percent)/i;
const NUMBER = /(\d[\d,]*(?:\.\d+)?)/;

// A bare "LTV" is not a liquidation threshold. Lenders publish an origination
// LTV that governs new loans only, and changing it does not make an existing loan
// liquidatable. Only an explicit liquidation cue counts as a threat.
const LIQUIDATION_CUE = /\b(liquidation\s+(?:threshold|ratio|l\s?tv)|liquidat\w*[^.]{0,40}?\bltv\b)/i;
const ORIGINATION_CUE = /\b(origination|originating|initial\s+ltv|ltv\s+at\s+origination|max(?:imum)?\s+(?:loan[- ]to[- ]value|ltv))\b/i;
const BORROW_CAP = /\b(borrowing\s+(?:limit|cap)|borrow\s+(?:limit|cap)|debt\s+(?:ceiling|cap))\b/i;

export function parseNotice(text) {
  const sourceQuote = text.trim().replace(/\s+/g, ' ');
  if (LIQUIDATION_CUE.test(text)) {
    // "from 72% to 68%" must yield 68, the value the change lands on, not the
    // first percentage in the sentence.
    const to = text.match(/\bto\s+(\d+(?:\.\d+)?)\s*(?:%|per\s?cent|percent)/i);
    const m = to ?? text.match(PERCENT);
    if (!m) return { ok: false, reason: 'NO_VALUE', sourceQuote };
    return {
      ok: true,
      notice: { parameter: 'liquidationThresholdBps', newValue: Math.round(parseFloat(m[1]) * 100) },
      sourceQuote,
    };
  }
  if (ORIGINATION_CUE.test(text)) {
    const to = text.match(/\bto\s+(\d+(?:\.\d+)?)\s*(?:%|per\s?cent|percent)/i);
    const m = to ?? text.match(PERCENT);
    if (!m) return { ok: false, reason: 'NO_VALUE', sourceQuote };
    return {
      ok: true,
      notice: { parameter: 'originationLtv', newValue: Math.round(parseFloat(m[1]) * 100) },
      sourceQuote,
    };
  }
  if (BORROW_CAP.test(text)) {
    // A borrow-cap notice is full of decoys: memo numbers, dates. Prefer an
    // explicit "from A to B", otherwise take the largest number stated.
    const num = (s) => Number(s.replace(/,/g, ''));
    const pair = text.match(/from\s+([\d,]+(?:\.\d+)?)\s+to\s+([\d,]+(?:\.\d+)?)/i);
    const explicit = text.match(/\b(?:to|becomes|now)\s+([\d,]+(?:\.\d+)?)/i);
    const all = [...text.matchAll(/[\d,]+(?:\.\d+)?/g)].map((m) => num(m[0]));
    let value, old;
    if (pair) { old = num(pair[1]); value = num(pair[2]); }
    else if (explicit) { value = num(explicit[1]); }
    else if (all.length) { value = Math.max(...all); }
    if (value === undefined) return { ok: false, reason: 'NO_VALUE', sourceQuote };
    return {
      ok: true,
      notice: { parameter: 'borrowCap', newValue: value, oldValue: old },
      sourceQuote,
    };
  }
  if (/\bltv\b|loan[- ]to[- ]value/i.test(text)) {
    // LTV with no liquidation and no origination context: too ambiguous to act on.
    return { ok: false, reason: 'AMBIGUOUS_LTV', sourceQuote };
  }
  return { ok: false, reason: 'UNRECOGNISED_PARAMETER', sourceQuote };
}

/** Checks a model-proposed extraction against the same rules, so a hallucinated
 * parameter or a missing quote cannot reach the engine. */
export function validateFields(proposed, text) {
  const parsed = parseNotice(text);
  if (!parsed.ok) return parsed;
  if (!proposed || proposed.parameter !== parsed.notice.parameter) {
    return { ok: false, reason: 'PARAMETER_MISMATCH', expected: parsed.notice.parameter, sourceQuote: parsed.sourceQuote };
  }
  // A model may answer in percent where the rules answer in basis points; accept
  // the honest conversion, but nothing looser.
  const proposedValue = Number(proposed.newValue);
  const bpEquivalent = proposedValue * 100 === parsed.notice.newValue;
  if (proposedValue !== parsed.notice.newValue && !bpEquivalent) {
    return { ok: false, reason: 'VALUE_MISMATCH', expected: parsed.notice.newValue, sourceQuote: parsed.sourceQuote };
  }
  return { ok: true, notice: parsed.notice, sourceQuote: parsed.sourceQuote };
}

/**
 * Model first, rules second, and never trust the model alone.
 *
 * `model` is an async function that receives the notice text and returns
 * { parameter, newValue }. Its answer must agree with the audited rules; a
 * mismatch is a refusal, not a silent fallback. Without a model the rules run
 * alone and the result is labelled `rules` so the demo never implies otherwise.
 */
export async function extractNotice(text, { model } = {}) {
  const rules = parseNotice(text);
  if (!model) return { ...rules, method: 'rules' };
  let proposed;
  try {
    proposed = await model(text);
  } catch (error) {
    return { ok: false, reason: 'MODEL_FAILED', detail: String(error).slice(0, 120), method: 'rules' };
  }
  const checked = validateFields(proposed, text);
  if (!checked.ok) return { ...checked, method: 'model+verify', modelProposed: proposed };
  return { ...checked, method: 'model+verify' };
}
