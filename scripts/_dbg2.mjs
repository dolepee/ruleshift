import { readTopicMessages } from '../src/hcs-adapter.mjs';
const recs = await readTopicMessages('0.0.11743470');
const p = JSON.parse(recs.find((r) => r.sequence === '2').contents);
console.log(JSON.stringify({ debt: p.debt, amount: p.amount, proposal: p.proposal }, null, 1));
console.log('raw contains debt?', recs.find((r) => r.sequence === '2').contents.includes('"debt"'));
