import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
const RPC = 'https://testnet.hashio.io/api';
const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MARKET = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const p = new ethers.JsonRpcProvider(RPC);
const k = (f) => new ethers.Wallet(readFileSync(`/workspace/.secrets/${f}.key`, 'utf8').trim(), p);
const owner = k('bound2'), agent = k('bound-agent'), b3 = k('bound3'), b4 = k('bound4'), tn = k('bound-testnet');
const GP = 2000000000000n; // the network floor; the client doubles it into maxFee
const K = ethers.id('liquidationThresholdBps');
const m = new ethers.Contract(MARKET, art.abi, owner);
const bal = async (w) => ethers.formatEther(await p.getBalance(w.address));
console.log('before', await bal(owner), await bal(agent), await bal(b3), await bal(b4));

const send = async (from, to, v) => {
  if (Number(await bal(to)) > 0.3) return;
  const tx = await from.sendTransaction({ to: to.address, value: ethers.parseEther(v), gasLimit: 21000n, gasPrice: GP });
  await tx.wait();
};

console.log('after top-up', await bal(owner), await bal(agent));

const pr = await m.proposals(K);
if (!pr[2]) {
  const eta = Math.floor(Date.now() / 1000) + 300;
  const gas = await m.propose.estimateGas(K, 6900, eta);
  const tx = await m.propose(K, 6900, eta, { gasLimit: gas + 15000n, gasPrice: GP });
  console.log('propose sent', tx.hash);
  await tx.wait();
  const pr2 = await m.proposals(K);
  console.log('queued', pr2[2], String(pr2[0]), String(pr2[1]), 'eta', eta);
  const res = await (await fetch(`${MIRROR}/api/v1/contracts/results/${tx.hash}`)).json();
  const fresh = ethers.Wallet.createRandom().connect(p);
  const seed = await owner.sendTransaction({ to: fresh.address, value: ethers.parseEther('0.0001'), gasLimit: 21000n, gasPrice: GP });
  await seed.wait();
  await new Promise((r) => setTimeout(r, 4000));
  const sgas = await m.setPosition.estimateGas(fresh.address, 100000000n, 144930000n);
  const sp = await m.setPosition(fresh.address, 100000000n, 144930000n, { gasLimit: sgas + 8000n, gasPrice: GP });
  await sp.wait();
  console.log('setPosition', sp.hash, 'borrower', fresh.address);
  writeFileSync(new URL('../evidence/live-full-run.json', import.meta.url), JSON.stringify({ proposal: { key: K, value: '6900', eta: String(eta), txHash: tx.hash, at: res.timestamp }, borrower: fresh.address, position: { debt: '100000000', collateral: '144930000' }, setPositionHash: sp.hash }, null, 2));
  console.log('final', await bal(owner), await bal(agent));
}
