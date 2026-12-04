// Local EVM proof for the payable repay path. No testnet HBAR required.
// Every refused payment must leave balance, debt and cap exactly unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ganache from 'ganache';
import { ethers } from 'ethers';

const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const LT_KEY = ethers.keccak256(ethers.toUtf8Bytes('liquidationThresholdBps'));
const CAP = ethers.parseEther('0.05');
const PAY = ethers.parseEther('0.0338');

async function world() {
  const provider = new ethers.BrowserProvider(ganache.provider({
    logging: { quiet: true },
    wallet: { totalAccounts: 4, defaultBalance: 1000 },
    chain: { hardfork: 'shanghai' },
  }));
  const [owner, agent, borrower, control] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i)));
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner);
  const market = await factory.deploy(await owner.getAddress(), await agent.getAddress(), CAP, ethers.id('policy'));
  await market.waitForDeployment();
  const now = BigInt((await provider.getBlock('latest')).timestamp);
  const eta = now + 300n;
  await (await market.setup(
    await borrower.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'),
    await control.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'),
    LT_KEY, 6800n, eta,
  )).wait();
  return { provider, market, owner, agent, borrower, control, eta, asAgent: market.connect(agent) };
}

const selector = (market, name) => market.interface.getError(name).selector;

async function revertSelector(promise) {
  try {
    await promise;
  } catch (e) {
    const data = e.data ?? e.info?.error?.data ?? null;
    return typeof data === 'string' ? data.slice(0, 10) : null;
  }
  return null;
}

const simulate = (w, args, value) => w.asAgent.repay.staticCall(...args, { value });

const snapshot = async (w) => ({
  // BrowserProvider's getBalance returns 0 against this in-process chain, so read
  // the raw RPC value.
  balance: BigInt(await w.provider.send('eth_getBalance', [await w.market.getAddress(), 'latest'])),
  debt: (await w.market.positions(await w.borrower.getAddress())).debt,
  consumed: await w.market.consumed(await w.borrower.getAddress(), LT_KEY),
});

test('a valid payment moves HBAR in and lowers debt atomically', async () => {
  const w = await world();
  const before = await snapshot(w);
  const tx = await w.asAgent.repay(await w.borrower.getAddress(), LT_KEY, ethers.parseEther('1'), 6800n, w.eta, { value: PAY });
  const receipt = await tx.wait();
  const logged = receipt.logs.map((l) => { try { return w.market.interface.parseLog(l); } catch { return null; } })
    .find((e) => e?.name === 'Repaid');
  assert.ok(logged, 'Repaid event must be emitted');
  assert.equal(logged.args.amount, PAY);
  const after = await snapshot(w);
  assert.equal(after.balance - before.balance, PAY, 'HBAR actually moved into the market');
  assert.equal(before.debt - after.debt, PAY, 'debt fell by exactly the payment');
  assert.equal(after.consumed, PAY, 'cap consumed by exactly the payment');
});

test('a refused payment for a changed position reverts and changes nothing', async () => {
  const w = await world();
  const before = await snapshot(w);
  const args = [await w.borrower.getAddress(), LT_KEY, ethers.parseEther('0.9'), 6800n, w.eta];
  assert.equal(await revertSelector(simulate(w, args, PAY)), selector(w.market, 'PositionChanged'));
  assert.deepEqual(await snapshot(w), before);
});

test('an overpayment reverts instead of clamping', async () => {
  const w = await world();
  const before = await snapshot(w);
  const args = [await w.borrower.getAddress(), LT_KEY, ethers.parseEther('1'), 6800n, w.eta];
  assert.equal(await revertSelector(simulate(w, args, ethers.parseEther('1.5'))), selector(w.market, 'Overpayment'));
  assert.deepEqual(await snapshot(w), before);
});

test('a payment above the cap reverts and changes nothing', async () => {
  const w = await world();
  const before = await snapshot(w);
  const args = [await w.borrower.getAddress(), LT_KEY, ethers.parseEther('1'), 6800n, w.eta];
  assert.equal(await revertSelector(simulate(w, args, ethers.parseEther('0.06'))), selector(w.market, 'AboveCap'));
  assert.deepEqual(await snapshot(w), before);
});

test('a wrong queued value or ETA reverts', async () => {
  const w = await world();
  const before = await snapshot(w);
  const base = [await w.borrower.getAddress(), LT_KEY, ethers.parseEther('1')];
  assert.equal(await revertSelector(simulate(w, [...base, 7000n, w.eta], PAY)), selector(w.market, 'WrongProposalValue'));
  assert.equal(await revertSelector(simulate(w, [...base, 6800n, w.eta + 1n], PAY)), selector(w.market, 'WrongEta'));
  assert.deepEqual(await snapshot(w), before);
});

test('a payment after the ETA reverts', async () => {
  const w = await world();
  await w.provider.send('evm_increaseTime', [400]);
  await w.provider.send('evm_mine', []);
  const before = await snapshot(w);
  const args = [await w.borrower.getAddress(), LT_KEY, ethers.parseEther('1'), 6800n, w.eta];
  assert.equal(await revertSelector(simulate(w, args, PAY)), selector(w.market, 'ProposalExpired'));
  assert.deepEqual(await snapshot(w), before);
});

test('the same proposal cannot be paid twice', async () => {
  const w = await world();
  await (await w.asAgent.repay(await w.borrower.getAddress(), LT_KEY, ethers.parseEther('1'), 6800n, w.eta, { value: PAY })).wait();
  const before = await snapshot(w);
  const args = [await w.borrower.getAddress(), LT_KEY, before.debt, 6800n, w.eta];
  assert.equal(await revertSelector(simulate(w, args, ethers.parseEther('0.001'))), selector(w.market, 'ProposalNotLive'));
  assert.deepEqual(await snapshot(w), before);
});
