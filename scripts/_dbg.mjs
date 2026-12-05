import { readFileSync } from 'node:fs';
import { readTopicMessages } from '../src/hcs-adapter.mjs';
const recs = await readTopicMessages('0.0.11743470');
for (const r of recs) {
  const p = JSON.parse(r.contents);
  console.log(r.sequence, p.kind, 'keys:', Object.keys(p).join(','), 'debt:', p.debt, 'debtAfter:', p.debtAfter, 'amount:', p.amount);
}
