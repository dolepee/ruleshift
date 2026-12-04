// Prints the two preflight refusals that matter, against a real local chain:
// a stale debt snapshot and a debt that moved after the decision.
import { readFileSync } from 'node:fs';
import ganache from 'ganache';
import { ethers } from 'ethers';
import { preflight } from '../src/preflight.mjs';
import { decide } from '../src/decision.mjs';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const LT_KEY = ethers.keccak256(ethers.toUtf8Bytes('liquidationThresholdBps'));

const provider = new ethers.BrowserProvider(ganache.provider({
  logging: { quiet: true }, wallet: { totalAccounts: 4, defaultBalance: 1000 }, chain: { hardfork: 'shanghai' },
}));
const [owner, agent, borrower, control] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i)));
const market = await new ethers.ContractFactory(art.abi, art.bytecode, owner)
  .deploy(await owner.getAddress(), await agent.getAddress(), ethers.parseEther('0.05'), ethers.id('policy'));
await market.waitForDeployment();
const now = BigInt((await provider.getBlock('latest')).timestamp);
await (await market.setup(await borrower.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'),
  await control.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'), LT_KEY, 6800n, now + 600n)).wait();

const B = await borrower.getAddress();
const pos = await market.positions(B);
const prop = await market.proposals(LT_KEY);
const cap = await market.maxRepayCap();
const decision = decide({
  notice: { parameter: 'liquidationThresholdBps', newValue: 6800 },
  onchain: { queued: true, parameter: 'liquidationThresholdBps', value: prop.value.toString(), eta: Number(prop.eta) },
  position: { collateral: pos[0], debt: pos[1], liquidationThresholdBps: 7200 },
  policy: { maxRepayCap: cap, targetHfBps: 10_200n, nowSeconds: Number(now) },
});
console.log('decision', JSON.stringify({ verdict: decision.verdict, minRepay: decision.minRepay }));

const expected = { debt: pos[1].toString(), value: prop.value.toString(), eta: prop.eta.toString() };
const base = { debt: pos[1].toString(), value: prop.value.toString(), eta: prop.eta.toString(), used: false, queued: true };

const stale = preflight({
  decision, expected,
  reads: { ...base, lastDebtRead: Number(now) - 1200 },
  nowSeconds: Number(now), cap: { consumed: '0', cap: cap.toString() },
});
console.log('stale-debt', JSON.stringify(stale));

const changed = preflight({
  decision, expected,
  reads: { ...base, debt: (pos[1] + 1000n).toString(), lastDebtRead: Number(now) },
  nowSeconds: Number(now), cap: { consumed: '0', cap: cap.toString() },
});
console.log('debt-changed', JSON.stringify(changed));

const ok = preflight({
  decision, expected,
  reads: { ...base, lastDebtRead: Number(now) },
  nowSeconds: Number(now), cap: { consumed: '0', cap: cap.toString() },
});
console.log('control-pass', JSON.stringify(ok));
