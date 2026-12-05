import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
const p = new ethers.JsonRpcProvider('https://testnet.hashio.io/api');
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const w = new ethers.Wallet(readFileSync('/workspace/.secrets/bound2.key', 'utf8').trim(), p);
const m = new ethers.Contract('0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d', art.abi, w);
const K = ethers.id('liquidationThresholdBps');
const ev = JSON.parse(readFileSync(new URL('../evidence/full-run.json', import.meta.url), 'utf8'));
const wait = Number(ev.proposal.eta) * 1000 - Date.now() + 20000;
if (wait > 0) { console.log('waiting', Math.round(wait / 1000)); await new Promise((r) => setTimeout(r, wait)); }
const tx = await m.activate(K, { gasLimit: 60000n, maxFeePerGas: 2000000000000n, maxPriorityFeePerGas: 0n });
await tx.wait();
const lt = await m.liquidationThresholdBps();
console.log('activated', tx.hash, 'lt', String(lt));
