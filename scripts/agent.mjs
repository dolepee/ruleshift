// One runnable path: notice text -> real model extraction -> live proposal read ->
// deterministic decision -> paid transaction, or no transaction at all.
//
//   node scripts/agent.mjs --notice "Governance moves the liquidation threshold to 68%." --target local
//   node scripts/agent.mjs --notice "..." --target testnet          (read-only, no keys)
//   node scripts/agent.mjs --notice "..." --target testnet --send   (needs AGENT_KEY)
//   add --fixture-model <file> to reuse a recorded extraction instead of calling a model
import { readFileSync } from 'node:fs';
import ganache from 'ganache';
import { ethers } from 'ethers';
import { validateExtraction, checkEffectiveTime } from '../src/schema.mjs';
import { modelAdapter } from '../src/model.mjs';
import { decide, REPAY, ESCALATE } from '../src/decision.mjs';
import { preflight, handoff } from '../src/preflight.mjs';
import { writeFileSync } from 'node:fs';

const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const LT_KEY = ethers.keccak256(ethers.toUtf8Bytes('liquidationThresholdBps'));
const BORROW_KEY = ethers.keccak256(ethers.toUtf8Bytes('borrowCap'));
const CAP = ethers.parseEther('0.05');
const TARGET_HF_BPS = 10_200n;

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const flag = (name) => process.argv.includes(`--${name}`);

function localWorld() {
  const provider = new ethers.BrowserProvider(ganache.provider({
    logging: { quiet: true }, wallet: { totalAccounts: 4, defaultBalance: 1000 }, chain: { hardfork: 'shanghai' },
  }));
  return provider;
}

async function deployLocal(provider, fixture) {
  const [owner, agent, borrower, control] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i)));
  const market = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner)
    .deploy(await owner.getAddress(), await agent.getAddress(), CAP, ethers.id('policy'));
  await market.waitForDeployment();
  const now = BigInt((await provider.getBlock('latest')).timestamp);
  // Governance is seeded once, from an independent fixture, before the model is
  // called. setup() writes the proposal for the fixture's own key, so a HOLD
  // scenario never leaves a stray liquidation proposal behind.
  await (await market.setup(
    await borrower.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'),
    await control.getAddress(), ethers.parseEther('1.4493'), ethers.parseEther('1'),
    ethers.keccak256(ethers.toUtf8Bytes(fixture.key)), BigInt(fixture.value), now + BigInt(fixture.etaInSeconds),
  )).wait();
  return { market, owner, agent, borrower, control, now, provider };
}

async function main() {
  const text = arg('notice');
  if (!text) throw new Error('pass --notice "..."');
  const target = arg('target', 'local');

  // 0. Independent governance, seeded before any model call.
  let world, market, agentSigner, borrower;
  const fixturePath = arg('fixture', 'fixtures/governance/threshold-68.json');
  if (target === 'local') {
    const fixture = JSON.parse(readFileSync(new URL(`../${fixturePath}`, import.meta.url), 'utf8'));
    const provider = localWorld();
    world = await deployLocal(provider, fixture);
    market = world.market; agentSigner = world.market.connect(world.agent); borrower = world.borrower;
    console.log('governance', JSON.stringify({ fixture: fixture.name, key: fixture.key, value: fixture.value }));
  }

  // 1. Real model extraction with the full schema, verified against the rules,
  // the configured market and (below) the queued ETA.
  // A recorded extraction may stand in for a live model call. It is labelled
  // `fixture` everywhere, so a keyless run is never mistaken for a model run.
  const extractionFile = arg('fixture-model');
  if (extractionFile) console.log('model', JSON.stringify({ method: 'fixture', file: extractionFile }));
  const proposed = extractionFile
    ? JSON.parse(readFileSync(new URL(`../${extractionFile}`, import.meta.url), 'utf8'))
    : await modelAdapter()(text);
  const checkMethod = extractionFile ? 'fixture+verified' : 'model+verified';
  const checked = validateExtraction(proposed, text, {
    market: process.env.MARKET_NAME ?? 'HBAR',
    asset: process.env.ASSET_NAME ?? 'HBAR',
  });
  if (!checked.ok) return console.log('no decision: extraction refused', checked.reason, JSON.stringify(checked));
  const extracted = { ok: true, notice: { parameter: checked.fields.parameter, newValue: checked.fields.newValue }, fields: checked.fields, method: checkMethod };
  console.log('extract', JSON.stringify({ ...extracted, sourcePassage: checked.fields.sourcePassage, marketInferred: checked.fields.marketInferred }));

  // 2. Live chain state.
  if (target !== 'local') {
    // Read-only by default: no key is read and no signer is constructed unless
    // --send is passed. The public site is the fully keyless path; this CLI needs
    // keys only when it is explicitly asked to pay.
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL ?? 'https://testnet.hashio.io/api');
    const marketAddress = process.env.MARKET ?? '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
    market = new ethers.Contract(marketAddress, artifact.abi, provider);
    borrower = process.env.BORROWER ?? '0x834E9a0935c9C097bC2702596FfbCf0c15600f41';
    if (flag('send')) {
      const agent = new ethers.Wallet(process.env.AGENT_KEY, provider);
      agentSigner = new ethers.Contract(marketAddress, artifact.abi, agent);
    }
  }

  const key = extracted.notice.parameter === 'liquidationThresholdBps' || extracted.notice.parameter === 'originationLtv' ? LT_KEY : BORROW_KEY;
  const probeKey = extracted.notice.parameter === 'originationLtv'
    ? ethers.keccak256(ethers.toUtf8Bytes('originationLtv'))
    : key;
  const proposal = await market.proposals(probeKey);
  const position = await market.positions(borrower);
  const onchain = {
    queued: proposal.queued,
    parameter: extracted.notice.parameter,
    value: proposal.value.toString(),
    eta: Number(proposal.eta),
  };
  console.log('onchain', JSON.stringify(onchain));
  const timing = checkEffectiveTime(extracted.fields, onchain.eta);
  if (!timing.ok && timing.reason !== 'NO_EFFECTIVE_TIME') {
    return console.log('no decision: refused', timing.reason, JSON.stringify(timing));
  }
  if (!extracted.fields.effectiveTime) {
    console.log('timing', JSON.stringify({ source: 'queue', eta: onchain.eta, iso: new Date(onchain.eta * 1000).toISOString(), note: 'the memo states no effective time, so the queue decides' }));
  } else {
    console.log('timing', JSON.stringify({ source: 'notice', effectiveTime: extracted.fields.effectiveTime, deltaSeconds: timing.delta }));
  }

  // 3. Deterministic decision.
  const decision = decide({
    notice: extracted.notice,
    onchain,
    position: { collateral: position.collateral, debt: position.debt, liquidationThresholdBps: Number(await market.liquidationThresholdBps()) },
    policy: {
      maxRepayCap: await market.maxRepayCap(),
      consumed: await market.consumed(borrower, LT_KEY),
      targetHfBps: TARGET_HF_BPS,
      nowSeconds: Math.floor(Date.now() / 1000),
    },
  });
  console.log('decision', JSON.stringify(decision));

  if (decision.verdict === ESCALATE) {
    const borrowerId = typeof borrower === 'string' ? borrower : (borrower?.address ?? String(borrower));
    const h = handoff(decision, { borrower: borrowerId, proposal: `${extracted.notice.parameter}=${onchain.value}`, market: process.env.MARKET ?? 'local', cap: (await market.maxRepayCap()).toString() });
    writeFileSync(new URL(`../evidence/handoff-${Date.now()}.json`, import.meta.url), JSON.stringify(h, null, 2));
    return console.log('no transaction: HUMAN_HANDOFF_REQUIRED', JSON.stringify(h));
  }
  if (decision.verdict !== REPAY) return console.log('no transaction: verdict', decision.verdict, decision.reason);

  // Preflight against fresh reads. A revert is not a preflight.
  const freshPos = await market.positions(borrower);
  const freshProp = await market.proposals(probeKey);
  const pre = preflight({
    decision,
    expected: { debt: position.debt.toString(), value: proposal.value.toString(), eta: proposal.eta.toString() },
    reads: {
      debt: freshPos[1].toString(),
      value: freshProp.value.toString(),
      eta: freshProp.eta.toString(),
      used: freshProp.used ?? freshProp[3],
      queued: freshProp.queued ?? freshProp[2],
      lastDebtRead: Number(await market.lastDebtRead()),
    },
    nowSeconds: Math.floor(Date.now() / 1000),
    cap: { consumed: (await market.consumed(borrower, LT_KEY)).toString(), cap: (await market.maxRepayCap()).toString() },
  });
  if (!pre.ok) return console.log('no transaction: preflight refused', pre.reason, JSON.stringify(pre));

  // 4. Pay, atomically, and only what the decision authorised.
  if (target === 'testnet' && !flag('send')) {
    return console.log('dry run: no key read, no signer built, would pay', decision.minRepay);
  }
  // The engine works in the contract's unit. Hedera hands a contract tinybars,
  // while the JSON-RPC value must be wei, so the testnet path scales by 1e10 and
  // the local chain, which is already 18-decimal, scales by 1.
  const scale = target === 'testnet' ? 10n ** 10n : 1n;
  const value = BigInt(decision.minRepay) * scale;
  console.log('paying', JSON.stringify({ contractUnits: decision.minRepay, scale: scale.toString(), wei: value.toString() }));
  const tx = await agentSigner.repay(borrower, LT_KEY, position.debt, proposal.value, proposal.eta, { value, gas: 400000n });
  const receipt = await tx.wait();
  const repaid = receipt.logs.map((l) => { try { return market.interface.parseLog(l); } catch { return null; } })
    .find((e) => e?.name === 'Repaid');
  const after = await market.positions(borrower);
  console.log('paid', JSON.stringify({
    hash: receipt.hash,
    amount: repaid.args.amount.toString(),
    debtBefore: position.debt.toString(),
    debtAfter: after.debt.toString(),
    hfBefore: repaid.args.healthFactorBefore.toString(),
    hfAfter: repaid.args.healthFactorAfter.toString(),
  }));

  // 5. The change lands. Immediate health under the old threshold, then both
  // loans under the new one.
  if (flag('activate') && target === 'local') {
    // The in-process chain only moves its clock when a block is mined, so time is
    // advanced explicitly rather than waited out.
    const latest = (await world.provider.getBlock('latest')).timestamp;
    await world.provider.send('evm_increaseTime', [Math.max(0, Number(proposal.eta) - latest + 5)]);
    await world.provider.send('evm_mine', []);
    await (await market.activate(ethers.keccak256(ethers.toUtf8Bytes('liquidationThresholdBps')))).wait();
    const control = await world.control.getAddress();
    console.log('after activation', JSON.stringify({
      thresholdBps: Number(await market.liquidationThresholdBps()),
      protected: (await market.healthFactor(borrower)).toString(),
      control: (await market.healthFactor(control)).toString(),
    }));
  }
}

main().catch((e) => { console.error('failed', e.shortMessage ?? e.message); process.exitCode = 1; });
