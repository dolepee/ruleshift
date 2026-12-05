// HCS adapter and read-only mirror access.
//
// Submitting needs an operator key and is only wired for testnet. Reading needs
// nothing but HTTP: the mirror node is the source of truth for topic, payer,
// sequence and consensus timestamp, so a submitter's own claim is never trusted.

const MIRROR = process.env.MIRROR_URL ?? 'https://testnet.mirrornode.hedera.com';

export async function submitMessage({ topicId, message, client }) {
  const sdk = await import('@hashgraph/sdk');
  const { TopicMessageSubmitTransaction } = sdk;
  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(topicId)
    .setMessage(message)
    .execute(client);
  const receipt = await tx.getReceipt(client);
  return {
    topicId: String(topicId),
    sequence: String(receipt.topicSequenceNumber ?? ''),
    transactionId: String(tx.transactionId ?? ''),
    at: null, // filled by the mirror read, never from the client
  };
}

export async function readTopicMessages(topicId, { limit = 100 } = {}) {
  const out = [];
  let url = `${MIRROR}/api/v1/topics/${topicId}/messages?limit=${limit}&order=asc`;
  while (url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`mirror ${res.status} for topic ${topicId}`);
    const body = await res.json();
    for (const m of body.messages ?? []) {
      out.push({
        topicId,
        sequence: String(m.sequence_number),
        consensusTimestamp: m.consensus_timestamp,
        payerAccountId: m.payer_account_id,
        contents: Buffer.from(m.message, 'base64').toString('utf8'),
      });
    }
    url = body.links?.next ? MIRROR + body.links.next : null;
  }
  return out;
}

/** Hedera consensus timestamps are seconds.nanos; compare exactly as integers. */
export function consensusTime(value) {
  const m = /^(\d+)\.(\d{1,9})$/.exec(String(value ?? ''));
  return m ? BigInt(m[1]) * 1_000_000_000n + BigInt(m[2].padEnd(9, '0')) : null;
}
