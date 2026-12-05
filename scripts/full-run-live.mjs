// Prepare the pieces the prospective runner cannot create itself: top up gas,
// queue a real change, make a fresh borrower with an EVM alias, write the position.
import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';

const RPC = 'https://testnet.hashio.io/api';
const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const provider = new ethers.JsonRpcProvider(RPC);
const owner = new ethers.Wallet(readFileSync('/workspace/.secrets/bound2.key', 'utf8').trim(), provider);
const spare = new ethers.Wallet(readFileSync('/workspace/.secrets/bound4.key', 'utf8').trim(), provider).connect(provider);
const m = new ethers.Contract(MARKET, art.abi, owner);
const LT_KEY = ethers.id('liquidationThresholdBps');
const GP = 2000000000000n;

const bal = async (w) => Number(ethers.formatEther(await provider.getBalance(w.address)));
const step = async (name, fn) => { try { const r = await fn(); console.log('OK', name, r ?? ''); return r; } catch (e) { console.log('FAIL', name, e.shortMessage ?? e.message); throw e; } };
console.log('start owner', await bal(owner), 'spare', await bal(spare));

if ((await bal(owner)) < 0.30) {
  const tx = await spare.sendTransaction({ to: owner.address, value: ethers.parseEther('0.16'), gasLimit: 21000n, gasPrice: GP });
  await tx.wait();
  console.log('topped up owner', await bal(owner));
}

const v = 6900, eta = Math.floor(Date.now() / 1000) + 300;
const p = await step('propose', () => m.propose(LT_KEY, v, eta, { gasLimit: 120000n, gasPrice: GP }));
await p.wait();
console.log('propose', p.hash, 'eta', eta);

const fresh = ethers.Wallet.createRandom().connect(provider);
const seedTx = await step('seed-borrower', () => owner.sendTransaction({ to: fresh.address, value: ethers.parseEther('0.0001'), gasLimit: 21000n, gasPrice: GP }));
await seedTx.wait();
await new Promise((r) => setTimeout(r, 4000));
const sp = await step('set-position', () => m.setPosition(fresh.address, 100000000n, 144930000n, { gasLimit: 160000n, gasPrice: GP }));
await sp.wait();
console.log('setPosition', sp.hash, 'borrower', fresh.address);

const propRes = await (await fetch(`${MIRROR}/api/v1/contracts/results/${p.hash}`)).json();
const ev = { proposal: { key: LT_KEY, value: String(v), eta: String(eta), txHash: p.hash, at: propRes.timestamp }, borrower: fresh.address, position: { debt: '100000000', collateral: '144930000' } };
writeFileSync(new URL('../evidence/live-full-run.json', import.meta.url), JSON.stringify(ev, null, 2));
console.log('bonded', propRes.timestamp, 'owner now', await bal(owner), 'spare now', await bal(spare));
