// Read-only resume: from saved identifiers to a verdict, with no send path.
// The checked-in rehearsal fixture supplies mirror-shaped records, so these
// tests are deterministic and touch no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { toTopicRecord } from '../src/hcs-adapter.mjs';
import { decodeActivation, decodeRepayment } from '../src/records.mjs';
import { resumeProof } from '../src/resume.mjs';

const base = new URL('../fixtures/runs/rehearsal/', import.meta.url);
const read = (name) => JSON.parse(readFileSync(new URL(name, base), 'utf8'));

const run = read('run.json');
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const activation = decodeActivation(read('activation.json'), iface, {
  contractId: run.contractId, contractEvm: run.contractEvm,
}).record;

const readers = (overrides = {}) => ({
  readIntent: async () => toTopicRecord(run.topicId, read('intent.json')),
  readOutcome: async () => toTopicRecord(run.topicId, read('outcome.json')),
  readRepay: async () => ({
    ...decodeRepayment(read('repay.json'), iface, { hash: run.repayHash, contractId: run.contractId, contractEvm: run.contractEvm }).record,
    ...(overrides.repay ?? {}),
  }),
  findActivation: async () => (overrides.activation === undefined ? activation : overrides.activation),
});

test('the rehearsal fixture resolves to VERIFIED', async () => {
  const out = await resumeProof({ run, readers: readers() });
  assert.equal(out.status, 'VERIFIED');
  assert.equal(out.amount, '3380000');
  assert.equal(out.repayAt, '1796400120.500000000');
  assert.equal(out.activationAt, '1796400300.750000000');
});

test('a missing activation is pending, not proof either way', async () => {
  const out = await resumeProof({ run, readers: readers({ activation: null }) });
  assert.equal(out.status, 'PENDING_ACTIVATION');
  assert.equal(out.activation, null);
});

test('an activation for a different value is refused', async () => {
  const wrong = { ...activation, log: { ...activation.log, value: '6900' } };
  const out = await resumeProof({ run, readers: readers({ activation: wrong }) });
  assert.equal(out.status, 'UNPROVEN');
  assert.ok(out.failures.some((f) => f.code === 'ACTIVATION_VALUE_MISMATCH'));
});

test('altered intent bytes are refused even at the right sequence', async () => {
  const intent = toTopicRecord(run.topicId, read('intent.json'));
  const parsed = JSON.parse(intent.contents);
  parsed.amount = '4000000'; // digest no longer describes the bytes
  const out = await resumeProof({
    run,
    readers: { ...readers(), readIntent: async () => ({ ...intent, contents: JSON.stringify(parsed) }) },
  });
  assert.equal(out.status, 'UNPROVEN');
  assert.ok(out.failures.some((f) => f.code === 'INTENT_BYTES_ALTERED'));
});

test('a repayment that does not match the anchored amount is refused', async () => {
  const out = await resumeProof({ run, readers: readers({ repay: { amount: '4000000' } }) });
  assert.equal(out.status, 'UNPROVEN');
  assert.equal(out.code, 'REPAY_UNPROVEN');
});

test('the resume module has no submit path at all', () => {
  const source = readFileSync(new URL('../src/resume.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /submitMessage|Client\.forTestnet|PrivateKey|Transaction\(/);
  assert.doesNotMatch(source, /hcs\.submit/);
});
