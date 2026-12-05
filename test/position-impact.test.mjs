import test from 'node:test';
import assert from 'node:assert/strict';
import { projectImpact } from '../site/lab/assets/impact.mjs';

test('a lower threshold can put a fixed position below 1.00', () => {
  const result = projectImpact(1.45, 1, 72, 6800);
  assert.equal(result.before.toFixed(4), '1.0440');
  assert.equal(result.after.toFixed(4), '0.9860');
});

test('example debt changes the projected result, not the verified threshold', () => {
  assert.equal(projectImpact(1.45, .9, 72, 6800).after.toFixed(4), '1.0956');
  assert.equal(projectImpact(1, 1, 99, 10000).after, 1);
});

test('rejects invalid example assumptions and malformed thresholds', () => {
  for (const args of [[1,0,72,6800],[1,1,72,10001],[1,1,72,NaN],[1,1,101,6800],[1,1,72,6800.25]]) {
    assert.equal(projectImpact(...args), null);
  }
});
