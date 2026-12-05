import { ethers } from 'ethers';
import { readFileSync } from 'node:fs';
const art = JSON.parse(readFileSync('/workspace/tmp/ruleshift/contracts/RuleShiftMarket.json', 'utf8'));
const iface = new ethers.Interface(art.abi);
const M = 'https://testnet.mirrornode.hedera.com';
const ev = JSON.parse(readFileSync('/workspace/tmp/ruleshift/evidence/live-hcs-run2.json', 'utf8'));
const hashes = [...new Set([...ev.steps.map((s) => s.txId).filter(Boolean),
  '0x3580b36a74ab1fd6c9d44801f073b4f51be090ebddd7772a363c587a3ff6309d',
  '0x4af4dd396a73b7c13e0e7a77c15e6829fa6435af3ed9cba4fecc009d8299d97e',
  '0xbf26d6ab333437912f3f0adfbff7fa7600184fb27e2cde2e25b3e531a73a02aa'])];
for (const h of hashes) {
  try {
    const r = await (await fetch(`${M}/api/v1/contracts/results/${h}`)).json();
    const fp = r.function_parameters?.startsWith('0x') ? r.function_parameters : '0x' + r.function_parameters;
    const d = iface.parseTransaction({ data: fp });
    console.log(h.slice(0, 10), d.name, String(d.args[1] ?? ''), String(d.args[2] ?? ''), r.timestamp);
  } catch (e) { console.log(h.slice(0, 10), 'err', e.message.slice(0, 40)); }
}
