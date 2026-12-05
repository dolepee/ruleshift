// HCS adapter and read-only mirror access.
//
// Submitting needs an operator key and is only wired for testnet. Reading needs
// nothing but HTTP: the mirror node is the source of truth for topic, payer,
// sequence and consensus timestamp, so a submitter's own claim is never trusted.
//
// Every network call here is fail-closed: a client must prove it is testnet, a
// message must carry its topic and payer, and a read is retried a bounded number
// of times because a mirror that is a few seconds behind is normal. Reads are
// safe to retry; a send is not, and nothing in this module retries one.

const MIRROR = process.env.MIRROR_URL ?? 'https://testnet.mirrornode.hedera.com';

/** Refuse any client that is not explicitly Hedera testnet. */
export function assertTestnetClient(client) {
  const ledger = client?.ledgerId?.toString?.();
  if (ledger !== 'testnet') {
    throw new Error(`refusing a non-testnet client (ledger ${ledger ?? 'unknown'})`);
  }
  return client;
}

/** Explicit fee ceilings. Returns the client so a runner cannot skip it. */
export async function setTestnetFeeLimits(client, maxHbar) {
  const hbar = Number(maxHbar);
  if (!Number.isFinite(hbar) || hbar <= 0) throw new Error(`invalid max fee ${maxHbar}`);
  const sdk = await import('@hashgraph/sdk');
  const { Hbar } = sdk;
  client.setMaxTransactionFee(new Hbar(hbar));
  client.setMaxQueryPayment(new Hbar(Math.min(hbar, 1)));
  return client;
}

export async function submitMessage({ topicId, message, client, maxTransactionFeeHbar }) {
  assertTestnetClient(client);
  const sdk = await import('@hashgraph/sdk');
  const { TopicMessageSubmitTransaction, Hbar } = sdk;
  const fee = Number(maxTransactionFeeHbar);
  if (!Number.isFinite(fee) || fee <= 0) throw new Error('submitMessage requires an explicit max transaction fee');
  const tx = new TopicMessageSubmitTransaction()
    .setTopicId(topicId)
    .setMessage(message)
    .setMaxTransactionFee(new Hbar(fee));
  const sent = await tx.execute(client);
  // The hash is what a reconciler needs; it exists before the receipt does.
  const transactionId = String(sent.transactionId ?? '');
  const receipt = await sent.getReceipt(client);
  return {
    topicId: String(topicId),
    sequence: String(receipt.topicSequenceNumber ?? ''),
    transactionId,
    at: null, // filled by the mirror read, never from the client
  };
}

/** Sleep helper for read retries. Never used around a send. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry a read-only operation on transport failure or an empty-but-not-final
 * answer. `isFinal` lets a caller stop early on a definite answer (for example a
 * rejected transaction is final; an unindexed one is not).
 */
export async function retryRead(fn, { attempts = 6, delayMs = 1500, isFinal = () => true } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const value = await fn(attempt);
      if (isFinal(value)) return { ok: true, value, attempts: attempt };
      lastError = new Error('read not final yet');
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await sleep(delayMs * attempt);
  }
  return { ok: false, error: String(lastError?.message ?? lastError) };
}

export function toTopicRecord(topicId, body) {
  return {
    topicId: String(body.topic_id ?? topicId),
    sequence: String(body.sequence_number),
    consensusTimestamp: body.consensus_timestamp,
    payerAccountId: body.payer_account_id,
    contents: Buffer.from(body.message, 'base64').toString('utf8'),
  };
}

/**
 * Read one exact topic sequence. The submitter's receipt is the only thing that
 * says which sequence its message got, so proof starts from that number and
 * waits for those exact bytes, rather than scanning a topic that merely looks
 * healthy: a listing can be complete and still be missing the new message.
 *
 * Read-only. Retries the read, never a send.
 */
export async function readTopicMessage(topicId, sequence, { attempts = 10, delayMs = 1500 } = {}) {
  if (!/^\d+$/.test(String(sequence ?? ''))) throw new Error(`a numeric topic sequence is required, got ${sequence}`);
  const url = `${MIRROR}/api/v1/topics/${topicId}/messages/${sequence}`;
  const page = await retryRead(async () => {
    const res = await fetch(url);
    if (res.status === 404) throw new Error(`sequence ${sequence} not indexed yet`);
    if (!res.ok) throw new Error(`mirror ${res.status} for topic ${topicId} sequence ${sequence}`);
    const body = await res.json();
    if (!body?.message) throw new Error('an indexed message without contents');
    return body;
  }, { attempts, delayMs });
  if (!page.ok) return { ok: false, attempts, error: page.error };
  const m = page.value;
  return { ok: true, attempts: page.attempts, record: toTopicRecord(topicId, m) };
}

export async function readTopicMessages(topicId, { limit = 100, attempts = 6 } = {}) {
  const out = [];
  let url = `${MIRROR}/api/v1/topics/${topicId}/messages?limit=${limit}&order=asc`;
  while (url) {
    const page = await retryRead(async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`mirror ${res.status} for topic ${topicId}`);
      return res.json();
    }, { attempts });
    if (!page.ok) throw new Error(page.error);
    for (const m of page.value.messages ?? []) {
      out.push({
        topicId,
        sequence: String(m.sequence_number),
        consensusTimestamp: m.consensus_timestamp,
        payerAccountId: m.payer_account_id,
        contents: Buffer.from(m.message, 'base64').toString('utf8'),
      });
    }
    url = page.value.links?.next ? MIRROR + page.value.links.next : null;
  }
  return out;
}

/** Hedera consensus timestamps are seconds.nanos; compare exactly as integers. */
export function consensusTime(value) {
  const m = /^(\d+)\.(\d{1,9})$/.exec(String(value ?? ''));
  return m ? BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0')) : null;
}
