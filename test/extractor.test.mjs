import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNotice, validateFields } from '../src/extractor.mjs';

const cases = [
  ['Governance lowers the liquidation threshold to 68% from 72%, effective Friday.', 'liquidationThresholdBps', 6800],
  ['Proposal 14 reduces the liquidation ratio for all markets to 68.00 per cent.', 'liquidationThresholdBps', 6800],
  ['The liquidation threshold moves to 68 percent at the next epoch.', 'liquidationThresholdBps', 6800],
  ['Borrowing limit for the pool rises to 500,000 HBAR.', 'borrowCap', 500000],
  ['The debt ceiling is now 750000.', 'borrowCap', 750000],
  ['Governance moves the liquidation threshold from 72% to 68% next Friday.', 'liquidationThresholdBps', 6800],
  // unseen, reworded
  ['Risk committee cuts liquidatn LTV down to 66.5% next Monday.', 'liquidationThresholdBps', 6650],
  ['Borrow cap update: 1,200,000 units from 1st January.', 'borrowCap', 1200000],
];

for (const [text, parameter, newValue] of cases) {
  test(`extracts ${parameter}=${newValue}: ${text.slice(0, 42)}...`, () => {
    const r = parseNotice(text);
    assert.equal(r.ok, true);
    assert.equal(r.notice.parameter, parameter);
    assert.equal(r.notice.newValue, newValue);
    assert.ok(r.sourceQuote.length > 0);
  });
}

const bonzo = [
  ['Bonzo lowers the origination LTV for new HBAR loans to 60%.', 'originationLtv', 6000],
  ['Maximum loan-to-value changes to 65% from Monday.', 'originationLtv', 6500],
];

for (const [text, parameter, newValue] of bonzo) {
  test(`origination change is not a liquidation threat: ${text.slice(0, 38)}...`, () => {
    const r = parseNotice(text);
    assert.equal(r.ok, true);
    assert.equal(r.notice.parameter, parameter);
    assert.equal(r.notice.newValue, newValue);
  });
}

test('a bare LTV with no context is ambiguous and refused', () => {
  const r = parseNotice('The LTV is now 65%.');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'AMBIGUOUS_LTV');
});

test('price chatter is not a parameter change', () => {
  assert.equal(parseNotice('HBAR is up 7% today.').ok, false);
});

test('a model that invents a parameter is rejected', () => {
  const text = 'Governance lowers the liquidation threshold to 68%.';
  const r = validateFields({ parameter: 'borrowCap', newValue: 6800 }, text);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'PARAMETER_MISMATCH');
});

test('a model that agrees with the text is used and labelled as such', async () => {
  const { extractNotice } = await import('../src/extractor.mjs');
  const r = await extractNotice('The liquidation threshold moves to 68 percent.', {
    model: async () => ({ parameter: 'liquidationThresholdBps', newValue: 6800 }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'model+verify');
});

test('a model that disagrees is refused, not silently overruled', async () => {
  const { extractNotice } = await import('../src/extractor.mjs');
  const r = await extractNotice('The liquidation threshold moves to 68 percent.', {
    model: async () => ({ parameter: 'liquidationThresholdBps', newValue: 6000 }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'VALUE_MISMATCH');
});
