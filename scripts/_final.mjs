import { readFileSync, writeFileSync } from 'node:fs';
import { verifyFullOrder } from '../src/proof.mjs';
const ev = JSON.parse(readFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), 'utf8'));
const order = verifyFullOrder({
  proposalAt: '1796466910.769445104',
  intentAt: '1796466970.078828104',
  repayAt: '1796466977.087045629',
  outcomeAt: '1796466998.608913191',
  activationAt: '1796467272.042047104',
});
ev.intentSeq = 2; ev.intentAt = '1796466970.078828104';
ev.order = order;
writeFileSync(new URL('../evidence/live-hcs-run2.json', import.meta.url), JSON.stringify(ev, null, 2));
console.log(JSON.stringify(order));
