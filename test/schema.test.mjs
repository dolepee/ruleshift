import assert from 'node:assert/strict';
import test from 'node:test';
import { validateExtraction, checkEffectiveTime } from '../src/schema.mjs';

const expected = { market: 'HBAR', asset: 'HBAR' };

const reworded = [
  {
    text: 'Memo 14: from Monday the borrow cap moves from 500,000 to 1,200,000 units.',
    passage: 'borrow cap moves from 500,000 to 1,200,000 units',
    proposed: { market: 'HBAR', asset: 'HBAR', parameter: 'borrowCap', oldValue: 500000, newValue: 1200000, effectiveTime: '2026-12-07T00:00:00Z' },
  },
  {
    text: 'Risk committee cuts liquidatn LTV down to 66.5% from Monday.',
    passage: 'cuts liquidatn LTV down to 66.5%',
    proposed: { market: 'HBAR', asset: 'HBAR', parameter: 'liquidationThresholdBps', oldValue: null, newValue: 6650, effectiveTime: '2026-12-07T00:00:00Z' },
  },
];

for (const c of reworded) {
  test(`reworded notice accepted: ${c.text.slice(0, 40)}…`, () => {
    const r = validateExtraction({ ...c.proposed, sourcePassage: c.passage }, c.text, expected);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.fields.newValue, c.proposed.newValue);
    assert.equal(r.fields.sourcePassage, c.passage);
  });
}

test('a notice about another market is refused', () => {
  const text = 'The ETH market lowers its liquidation threshold to 68%.';
  const r = validateExtraction({ market: 'ETH', asset: 'ETH', parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800, effectiveTime: null, sourcePassage: 'lowers its liquidation threshold to 68%' }, text, expected);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'WRONG_MARKET');
});

test('a different asset is refused', () => {
  const text = 'The HBAR market lowers the liquidation threshold for USDC loans to 68%.';
  const r = validateExtraction({ market: 'HBAR', asset: 'USDC', parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800, effectiveTime: null, sourcePassage: 'liquidation threshold for USDC loans to 68%' }, text, expected);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'WRONG_ASSET');
});

test('a whole-notice paste is refused when the notice has more than one sentence', () => {
  const text = 'Governance moves the liquidation threshold from 72% to 68%. The change lands Friday.';
  const r = validateExtraction({ market: 'HBAR', asset: 'HBAR', parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800, effectiveTime: null, sourcePassage: text }, text, expected);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'SOURCE_TOO_BROAD');
});

test('a single-sentence notice may be its own passage, but it is labelled as such', () => {
  const text = 'Governance moves the liquidation threshold from 72% to 68%.';
  const r = validateExtraction({ market: 'HBAR', asset: 'HBAR', parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800, effectiveTime: null, sourcePassage: text }, text, expected);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.fields.sourcePassageIsWholeNotice, true);
});

test('a paraphrase that is not in the notice is refused', () => {
  const text = 'Governance moves the liquidation threshold from 72% to 68%.';
  const r = validateExtraction({ market: 'HBAR', asset: 'HBAR', parameter: 'liquidationThresholdBps', oldValue: 7200, newValue: 6800, effectiveTime: null, sourcePassage: 'the threshold is cut to sixty-eight' }, text, expected);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'SOURCE_NOT_VERBATIM');
});

test('an effective time far from the queued ETA is refused', () => {
  const fields = { effectiveTime: '2026-12-11T00:00:00Z' };
  const queuedEta = Math.floor(Date.parse('2026-12-04T14:00:00Z') / 1000);
  const r = checkEffectiveTime(fields, queuedEta);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'TIME_MISMATCH');
});

test('an effective time close to the queued ETA passes', () => {
  const fields = { effectiveTime: '2026-12-04T15:00:00Z' };
  const queuedEta = Math.floor(Date.parse('2026-12-04T14:00:00Z') / 1000);
  const r = checkEffectiveTime(fields, queuedEta);
  assert.equal(r.ok, true);
});
