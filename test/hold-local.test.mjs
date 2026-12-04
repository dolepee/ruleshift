// The other half of the promise: a notice that does not threaten the loan must
// produce no payment at all. Local chain, no testnet spend.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ganache from 'ganache';
import { ethers } from 'ethers';
import { decide, HOLD, REFUSE } from '../src/decision.mjs';
import { parseNotice } from '../src/extractor.mjs';

const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const LT_KEY = ethers.keccak256(ethers.toUtf8Bytes('liquidationThresholdBps'));
const BORROW_KEY = ethers.keccak256(ethers.toUtf8Bytes('borrowCap'));

async function world() {
  const provider = new ethers.BrowserProvider(ganache.provider({
    logging: { quiet: true }, wallet: { totalAccounts: 4, defaultBalance: 1000 }, chain: { hardfork: 'shanghai' },
  }));
  const [owner, agent, borrower, control] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i)));
  const market = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner)
    .deploy(await owner.getAddress(), await agent.getAddress(), ethers.parseEther('0.05'), ethers.id('policy'));
  await market.waitForDeployment();
  const now = BigInt((await provider.getBlock('latest')).timestamp);
  await (await market.setup(
    await borrower.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'),
    await control.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'),
    LT_KEY, 6800n, now + 300n,
  )).wait();
  // A borrowing-limit change is queued under its own key, which never touches
  // the liquidation threshold.
  await (await market.propose(BORROW_KEY, 500000n, now + 300n)).wait();
  return { provider, market, borrower, agent, now };
}

const state = async (w) => ({
  debt: (await w.market.positions(await w.borrower.getAddress())).debt,
  consumed: await w.market.consumed(await w.borrower.getAddress(), LT_KEY),
  balance: BigInt(await w.provider.send('eth_getBalance', [await w.market.getAddress(), 'latest'])),
});

test('a borrowing-limit notice yields HOLD and no repayment', async () => {
  const w = await world();
  const before = await state(w);
  const text = 'The debt ceiling is now 500000.';
  const parsed = parseNotice(text);
  assert.equal(parsed.notice.parameter, 'borrowCap');

  // Read the proposal tuple the contract actually holds, rather than asserting
  // what we think was queued.
  const proposal = await w.market.proposals(BORROW_KEY);
  const d = decide({
    notice: parsed.notice,
    onchain: { queued: proposal.queued, parameter: 'borrowCap', value: proposal.value.toString(), eta: Number(proposal.eta) },
    position: { collateral: ethers.parseEther('1.4493'), debt: before.debt, liquidationThresholdBps: 7200 },
    policy: { maxRepayCap: ethers.parseEther('0.05'), nowSeconds: Number(w.now) },
  });

  assert.equal(d.verdict, HOLD);
  assert.deepEqual(await state(w), before, 'HOLD must not move money or debt');
});

test('an unqueued threshold memo is REFUSE, not HOLD, and spends nothing', async () => {
  const w = await world();
  const before = await state(w);
  const parsed = parseNotice('Governance lowers the liquidation threshold to 60%.');
  const d = decide({
    notice: parsed.notice,
    onchain: { queued: false },
    position: { collateral: ethers.parseEther('1.4493'), debt: before.debt, liquidationThresholdBps: 7200 },
    policy: { maxRepayCap: ethers.parseEther('0.05'), nowSeconds: Number(w.now) },
  });
  assert.equal(d.verdict, REFUSE);
  assert.deepEqual(await state(w), before);
});
