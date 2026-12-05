// The exact-sequence read: proof starts from the receipt's sequence number, not
// from a topic listing that merely looks healthy. These tests use a local HTTP
// server so the retry behaviour is observed, not assumed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const record = {
  topic_id: '0.0.5',
  sequence_number: 7,
  consensus_timestamp: '1796400000.000000001',
  payer_account_id: '0.0.9',
  message: Buffer.from('{"kind":"INTENT","digest":"abc"}').toString('base64'),
};

let hits = 0;
let notIndexedCount = 2;

const server = http.createServer((req, res) => {
  hits += 1;
  if (req.url === '/api/v1/topics/0.0.5/messages/7') {
    if (hits <= notIndexedCount) { res.writeHead(404); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(record));
    return;
  }
  res.writeHead(404);
  res.end('{}');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.MIRROR_URL = `http://127.0.0.1:${server.address().port}`;

const { readTopicMessage, toTopicRecord } = await import('../src/hcs-adapter.mjs');

test.after(() => server.close());

test('retries only the read until the exact sequence is indexed', async () => {
  hits = 0;
  notIndexedCount = 2;
  const read = await readTopicMessage('0.0.5', 7, { attempts: 5, delayMs: 1 });
  assert.equal(read.ok, true);
  assert.equal(read.record.sequence, '7');
  assert.equal(read.record.contents, '{"kind":"INTENT","digest":"abc"}');
  assert.equal(read.record.payerAccountId, '0.0.9');
  assert.ok(hits >= 3, `expected at least three read attempts, got ${hits}`);
});

test('a sequence that never indexes fails closed after bounded reads', async () => {
  hits = 0;
  notIndexedCount = 1000;
  const read = await readTopicMessage('0.0.5', 7, { attempts: 3, delayMs: 1 });
  assert.equal(read.ok, false);
  assert.match(String(read.error), /not indexed yet/);
  assert.equal(hits, 3, `expected exactly three bounded reads, got ${hits}`);
});

test('a non-numeric sequence is refused rather than guessed', async () => {
  await assert.rejects(() => readTopicMessage('0.0.5', 'latest'), /numeric topic sequence/);
});

test('the record keeps only the exact bytes the mirror returned', () => {
  const out = toTopicRecord('0.0.5', record);
  assert.deepEqual(out, {
    topicId: '0.0.5',
    sequence: '7',
    consensusTimestamp: '1796400000.000000001',
    payerAccountId: '0.0.9',
    contents: '{"kind":"INTENT","digest":"abc"}',
  });
});
