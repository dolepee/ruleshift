// Schema v2: a notice is not just a number. The extractor must return the market,
// the asset, the old and new values, when it takes effect, and the exact sentence
// it read. Everything is then checked against the configured market and the live
// queue. A model that paraphrases its own source is refused.

import { parseNotice } from './extractor.mjs';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

const norm = (s) => String(s ?? '').trim().toLowerCase();

export const FIELDS = ['market', 'asset', 'parameter', 'oldValue', 'newValue', 'effectiveTime', 'sourcePassage'];

export function validateExtraction(proposed, text, expected) {
  const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });

  if (!proposed || typeof proposed !== 'object') return refuse('NOT_AN_OBJECT');
  for (const f of FIELDS) if (!(f in proposed)) return refuse('MISSING_FIELD', { field: f });

  // The passage must appear verbatim in the notice, and must not be the whole
  // notice pasted back: that is a copy, not an extraction.
  const passage = String(proposed.sourcePassage ?? '').trim();
  if (!passage) return refuse('EMPTY_PASSAGE');
  if (!text.includes(passage)) return refuse('SOURCE_NOT_VERBATIM');
  let wholeNotice = false;
  if (norm(passage) === norm(text)) {
    // A single-sentence notice has no smaller passage to quote. That is allowed,
    // but it is labelled as the whole notice rather than passed off as a quote.
    const sentences = text.split(/[.!?]\s+/).filter(Boolean).length;
    if (sentences > 1) return refuse('SOURCE_TOO_BROAD');
    wholeNotice = true;
  }

  // Market and asset must match what this agent is configured for. A notice that
  // names no market at all is accepted only because the agent is single-market,
  // and the inference is recorded rather than hidden.
  let marketInferred = false;
  const named = norm(proposed.market);
  if (!named || named === 'unknown' || named === 'none') {
    marketInferred = true;
  } else if (named !== norm(expected.market)) {
    return refuse('WRONG_MARKET', { expected: expected.market, got: proposed.market });
  }
  let assetInferred = false;
  const assetNamed = norm(proposed.asset);
  if (!assetNamed || assetNamed === 'unknown' || assetNamed === 'none') {
    assetInferred = true;
  } else if (expected.asset && assetNamed !== norm(expected.asset)) {
    return refuse('WRONG_ASSET', { expected: expected.asset, got: proposed.asset });
  }

  // The audited rules re-read the same text. A model that disagrees is refused.
  const rules = parseNotice(text);
  if (!rules.ok) return refuse(rules.reason, { sourceQuote: rules.sourceQuote });
  if (proposed.parameter !== rules.notice.parameter) {
    return refuse('PARAMETER_MISMATCH', { expected: rules.notice.parameter, got: proposed.parameter });
  }
  const value = Number(proposed.newValue);
  const valueOk = value === rules.notice.newValue || value * 100 === rules.notice.newValue;
  if (!valueOk) return refuse('VALUE_MISMATCH', { expected: rules.notice.newValue, got: proposed.newValue });

  if (proposed.oldValue !== null && proposed.oldValue !== undefined && rules.notice.oldValue !== undefined) {
    const old = Number(proposed.oldValue);
    const oldOk = old === rules.notice.oldValue || old * 100 === rules.notice.oldValue;
    if (!oldOk) return refuse('OLD_VALUE_MISMATCH', { expected: rules.notice.oldValue, got: proposed.oldValue });
  }

  const effective = proposed.effectiveTime;
  if (effective !== null && effective !== undefined && !ISO.test(String(effective))) {
    return refuse('BAD_EFFECTIVE_TIME', { got: effective });
  }

  return {
    ok: true,
    fields: {
      market: expected.market,
      marketInferred,
      assetInferred,
      asset: expected.asset ?? null,
      parameter: rules.notice.parameter,
      // If the notice does not state an old value, it stays null. A model must not
      // invent one by echoing the new value.
      oldValue: rules.notice.oldValue ?? null,
      newValue: rules.notice.newValue,
      effectiveTime: effective ?? null,
      sourcePassage: passage,
      sourcePassageIsWholeNotice: wholeNotice,
    },
    method: 'model+verified',
  };
}

/** Compare the notice's effective time with the queued ETA. They must agree
 * within a day; a memo that announces a different moment is a different change. */
export function checkEffectiveTime(fields, etaSeconds, toleranceSeconds = 86_400) {
  if (!fields.effectiveTime) return { ok: false, reason: 'NO_EFFECTIVE_TIME' };
  const claimed = Math.floor(Date.parse(fields.effectiveTime) / 1000);
  if (!Number.isFinite(claimed)) return { ok: false, reason: 'BAD_EFFECTIVE_TIME' };
  const delta = Math.abs(claimed - Number(etaSeconds));
  if (delta > toleranceSeconds) return { ok: false, reason: 'TIME_MISMATCH', delta };
  return { ok: true, delta };
}
