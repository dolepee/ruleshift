// The one real runner for the prospective flow: notice -> decision -> verified
// queue transaction -> anchored intent -> guard re-read -> at most one payment
// -> proof from mirror records.
//
// Read-only by default. `--send` is the only way to write, and it needs an
// operator key whose account is exactly the declared payer. A dry run performs
// every read, binds the queue transaction, plans the whole spend, builds and
// prints the intent, and pays nothing.
//
//   node scripts/prospective-run.mjs --notice "..." --topic 0.0.x --payer 0.0.y \
//     --proposal-tx 0x... [--fixture-model fixtures/extractions/x.json]
//   node scripts/prospective-run.mjs ... --send
//
// Requires: MIRROR_URL (defaults to testnet), RPC_URL (defaults to hashio
// testnet), AGENT_KEY only with --send.
//
// The queue is authority only as its own successful `propose` record. A raw
// --proposal-at timestamp is refused; the intent binds the transaction hash and
// that record's consensus time instead.
//
// `--max-fee-hbar` is the aggregate ceiling for the whole run, all-in: the
// owner-side topic creation, queue/propose and activation bounds, both HCS
// messages, the repayment value, the EVM maximum fee and headroom. Each
// owner-side line has a published maximum, so the plan never assumes a free
// setup. Nothing here buys or converts HBAR.

import { readFileSync, writeFileSync, appendFileSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { ethers } from 'ethers';
import { Client, AccountId, PrivateKey } from '@hashgraph/sdk';
import { assertTestnetClient, setTestnetFeeLimits, submitMessage, readTopicMessage } from '../src/hcs-adapter.mjs';
import { readContractResult, decodeRepayment, decodeProposal, findActivationResult } from '../src/records.mjs';
import { runProspective, compareGuards, ABORT } from '../src/prospective.mjs';
import { validateExtraction, checkEffectiveTime } from '../src/schema.mjs';
import { modelAdapter, modelConfigured } from '../src/model.mjs';
import { decide, REPAY } from '../src/decision.mjs';
import { buildIntent } from '../src/hcs-intent.mjs';
import { planBudget, hbarToTinybars, OPERATOR_BOUNDS } from '../src/budget.mjs';
import { assertEvmChain, connectRepay } from '../src/evm-pay.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1]; };
const flag = (name) => process.argv.includes(`--${name}`);

const MIRROR = process.env.MIRROR_URL ?? 'https://testnet.mirrornode.hedera.com';
const RPC = process.env.RPC_URL ?? 'https://testnet.hashio.io/api';
const TARGET_HF_BPS = 10_200n;
const TINYBAR = 10n ** 10n;
const GAS_LIMIT = BigInt(arg('gas-limit', '400000'));

// Inputs may be repo-relative (../<path>) or absolute (a preflight fixture).
const inputPath = (p) => (p.startsWith('/') ? p : new URL(`../${p}`, import.meta.url));
const readJsonArg = (p) => JSON.parse(readFileSync(inputPath(p), 'utf8'));

const die = (message, code = 2, extra = {}) => {
  console.error(JSON.stringify({ status: 'REFUSED', reason: message, ...extra }));
  process.exit(code);
};

// --- Network validation, before any read or write --------------------------

if (arg('network', 'testnet') !== 'testnet') die('this runner is testnet only');

// The mirror must be testnet. The one exception is the offline smoke, which is
// loopback-only and can never send.
const offlineSmoke = flag('offline-smoke');
if (!/testnet/i.test(new URL(MIRROR).hostname)) {
  if (!offlineSmoke) die(`mirror is not testnet: ${MIRROR}`);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(MIRROR).hostname)) {
    die(`offline smoke refuses a non-loopback mirror: ${new URL(MIRROR).hostname}`);
  }
}
if (offlineSmoke && flag('send')) die('--offline-smoke cannot send');
if (process.argv.includes('--proposal-at')) {
  die('--proposal-at is not authority; pass --proposal-tx <queue transaction hash>');
}

const topicId = arg('topic');
const payer = arg('payer');
if (!topicId || !/^0\.0\.\d+$/.test(topicId)) die('--topic must be an explicit 0.0.x topic id');
if (!payer || !/^0\.0\.\d+$/.test(payer)) die('--payer must be an explicit 0.0.x account id');
if (arg('contract') && !/^0\.0\.\d+$/.test(arg('contract'))) die('--contract must be a 0.0.x contract id');

const contractId = arg('contract', '0.0.11729190');
const contractEvm = arg('market', '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d');
const borrower = ethers.getAddress(arg('borrower', '0x834E9a0935c9C097bC2702596FfbCf0c15600f41'));

const maxFeeHbar = arg('max-fee-hbar', '1');
const hcsFeeHbar = arg('hcs-fee-hbar', '0.05');
const evmMaxFeeHbar = arg('evm-max-fee-hbar', '0.5');
const headroomHbar = arg('headroom-hbar', '0.1');
const topicSetupHbar = arg('topic-setup-hbar', OPERATOR_BOUNDS.topicCreationHbar);
const queueSetupHbar = arg('queue-setup-hbar', OPERATOR_BOUNDS.queueSetupHbar);
const debtRefreshHbar = arg('debt-refresh-hbar', OPERATOR_BOUNDS.debtRefreshHbar);
const activationHbar = arg('activation-hbar', OPERATOR_BOUNDS.activationHbar);

const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(artifact.abi);
const provider = new ethers.JsonRpcProvider(RPC);
const readOnlyMarket = new ethers.Contract(contractEvm, artifact.abi, provider);

// The EVM endpoint must be Hedera testnet (296) before a signer exists at all.
try {
  await assertEvmChain(provider);
} catch (error) {
  die(String(error.message ?? error));
}

// --- Decision -------------------------------------------------------------

async function decisionFromNotice(text) {
  const fixture = arg('fixture-model');
  let proposed;
  if (fixture) {
    // Offline preflight: no model call, no credential needed.
    proposed = readJsonArg(fixture);
  } else if (flag('no-model')) {
    die('--no-model was given without --fixture-model: no model call is allowed, so a notice cannot be extracted');
  } else if (!modelConfigured()) {
    die('no model credential is configured: pass --fixture-model for an offline preflight, or use --decision with --no-model');
  } else {
    proposed = await modelAdapter()(text);
  }

  const checked = validateExtraction(proposed, text, {
    market: process.env.MARKET_NAME ?? 'HBAR',
    asset: process.env.ASSET_NAME ?? 'HBAR',
  });
  if (!checked.ok) die(`extraction refused: ${checked.reason}`, 3);
  const LT_KEY = ethers.keccak256(ethers.toUtf8Bytes('liquidationThresholdBps'));
  const probeKey = checked.fields.parameter === 'originationLtv'
    ? ethers.keccak256(ethers.toUtf8Bytes('originationLtv')) : LT_KEY;
  const proposal = await readOnlyMarket.proposals(probeKey);
  const position = await readOnlyMarket.positions(borrower);
  const eta = Number(proposal.eta);
  const timing = checkEffectiveTime(checked.fields, eta);
  if (!timing.ok && timing.reason !== 'NO_EFFECTIVE_TIME') die(`timing refused: ${timing.reason}`, 3);
  const d = decide({
    notice: { parameter: checked.fields.parameter, newValue: checked.fields.newValue },
    onchain: { queued: proposal.queued, parameter: checked.fields.parameter, value: proposal.value.toString(), eta },
    position: {
      collateral: position.collateral, debt: position.debt,
      liquidationThresholdBps: Number(await readOnlyMarket.liquidationThresholdBps()),
    },
    policy: { maxRepayCap: await readOnlyMarket.maxRepayCap(), targetHfBps: TARGET_HF_BPS, nowSeconds: Math.floor(Date.now() / 1000) },
  });
  const context = {
    network: 'hedera-testnet', topicId, payer, submitter: payer,
    market: process.env.MARKET_NAME ?? 'HBAR',
    contractId, contractEvm, borrower,
    proposal: { key: probeKey, value: proposal.value.toString(), eta: proposal.eta.toString() },
    noticeHash: createHash('sha256').update(text.trim()).digest('hex'),
    createdAt: new Date().toISOString(),
    nonce: randomUUID(),
  };
  const cap = (await readOnlyMarket.maxRepayCap()).toString();
  return { decision: { ...d, amount: d.minRepay, cap, expectedDebt: position.debt.toString(), targetHfBps: Number(TARGET_HF_BPS) }, context };
}

const inputFile = arg('decision');
let seed;
if (inputFile) {
  seed = readJsonArg(inputFile);
  seed.context = { ...seed.context, topicId, payer, submitter: payer, contractId, contractEvm, borrower };
} else {
  const notice = arg('notice');
  if (!notice) die('pass --notice "..." or --decision <file>');
  seed = await decisionFromNotice(notice);
}
if (seed.decision?.verdict !== REPAY) die(`nothing to send: verdict ${seed.decision?.verdict}`, 3);
if (!seed.context?.proposal?.key) die('the decision has no queued proposal key');

// --- The queue transaction is the authority for the queued rule ------------

async function bindProposal() {
  const txHash = arg('proposal-tx') ?? seed.context.proposal?.txHash;
  if (!txHash) {
    return { ok: false, reason: 'the queue transaction hash is required (--proposal-tx)' };
  }
  const read = await readContractResult(txHash, { attempts: 8, delayMs: 2000 });
  if (!read.ok) return { ok: false, reason: `the queue transaction could not be read: ${read.error}` };

  const decoded = decodeProposal(read.raw, iface, {
    hash: txHash, contractId, contractEvm, key: seed.context.proposal.key,
  });
  if (!decoded.ok) {
    return { ok: false, reason: 'the queue transaction is not an exact propose record', failures: decoded.failures };
  }

  // The live market must still carry the same queued rule that transaction
  // wrote. A reusable market can hold a later proposal under the same key.
  const live = await readOnlyMarket.proposals(seed.context.proposal.key);
  const problems = [];
  if (live.queued !== true) problems.push('the proposal is not queued now');
  if (String(live.value) !== String(decoded.record.log.value)) problems.push('the live queue value differs from the proposing transaction');
  if (String(live.eta) !== String(decoded.record.log.eta)) problems.push('the live queue ETA differs from the proposing transaction');
  if (problems.length) return { ok: false, reason: problems.join('; ') };

  return {
    ok: true,
    proposal: {
      key: seed.context.proposal.key,
      value: String(decoded.record.log.value),
      eta: String(decoded.record.log.eta),
      txHash: decoded.record.hash,
      at: decoded.record.timestamp,
    },
  };
}

const bound = await bindProposal();
if (bound.ok) {
  seed.context.proposal = bound.proposal;
} else {
  // Never carry an unproven queue into a send, and never let a stale hash look bound.
  seed.context.proposal = { ...seed.context.proposal, txHash: undefined, at: undefined };
}

// --- Aggregate budget, planned before anything is written ------------------

const budget = (() => {
  try {
    return planBudget({
      maxFeeHbar, repayTinybars: seed.decision.amount, hcsMessages: 2,
      hcsFeeHbar, evmMaxFeeHbar, topicSetupHbar, queueSetupHbar, debtRefreshHbar, activationHbar, headroomHbar,
    });
  } catch (error) {
    die(`budget refused: ${error.message}`, 2, error.breakdown ? { budget: error.breakdown } : {});
  }
})();

// --- Guards, read from the market in one place -----------------------------

async function recheckGuards() {
  const proposal = await readOnlyMarket.proposals(seed.context.proposal.key);
  const position = await readOnlyMarket.positions(borrower);
  const lastDebtRead = Number(await readOnlyMarket.lastDebtRead());
  const cap = await readOnlyMarket.maxRepayCap();
  const consumed = await readOnlyMarket.consumed(borrower, seed.context.proposal.key);
  return {
    ok: true,
    debt: position.debt.toString(),
    proposal: {
      key: seed.context.proposal.key,
      value: proposal.value.toString(),
      eta: proposal.eta.toString(),
      queued: Boolean(proposal.queued),
      used: proposal.used === undefined ? proposal[3] : proposal.used,
    },
    lastDebtRead,
    ageSeconds: Math.floor(Date.now() / 1000) - lastDebtRead,
    remainingCap: (BigInt(cap) - BigInt(consumed)).toString(),
  };
}

const preGuards = await recheckGuards();
const guardFailure = compareGuards(preGuards, {
  proposal: seed.context.proposal,
  debt: String(seed.decision.expectedDebt),
  amount: String(seed.decision.amount),
});
// Report every blocker, not just the first: a dry run exists to show them all.
const preFailure = [bound.ok ? null : bound.reason, guardFailure].filter(Boolean).join('; ') || null;

if (!flag('send')) {
  const intent = buildIntent({ ...seed.context, expectedDebt: seed.decision.expectedDebt, amount: seed.decision.amount, cap: seed.decision.cap, decision: seed.decision });
  console.log(JSON.stringify({
    status: preFailure ? 'DRY_RUN_BLOCKED' : 'DRY_RUN', network: 'hedera-testnet', offlineSmoke, topicId, payer, contractId,
    blockedBy: preFailure ?? null,
    queue: bound.ok ? seed.context.proposal : { bound: false, reason: bound.reason, failures: bound.failures ?? null },
    budget,
    decision: seed.decision, guards: preGuards, intent,
    modelCalls: arg('fixture-model') ? 'none (fixture)' : (inputFile ? 'none (decision file)' : 'one extraction'),
    wouldPay: { amountTinybars: String(seed.decision.amount), amountHbar: ethers.formatUnits(BigInt(seed.decision.amount) * TINYBAR, 18) },
    note: 'no message submitted, no key read, no payment sent',
  }, null, 2));
  process.exit(preFailure ? 3 : 0);
}

// --- Real run -------------------------------------------------------------

if (!bound.ok) die(`queue pre-check failed: ${bound.reason}`, 3);
if (preFailure) die(`guard pre-check failed: ${preFailure}`, 3);

const storePath = arg('store', 'evidence/prospective-store.jsonl');
const store = {
  async persist(row) {
    const fd = openSync(new URL(`../${storePath}`, import.meta.url), 'a');
    try {
      appendFileSync(fd, `${JSON.stringify(row)}\n`);
      fsyncSync(fd); // the hash is durable before anything else happens
    } finally {
      closeSync(fd);
    }
  },
};

// The run file is the read-only resume handle: exact identifiers only, never
// authority. `npm run resume -- --run <this file>` reads the mirror and nothing
// else; it cannot send.
const runPath = arg('run-out', 'evidence/prospective-run.json');
const runFile = new URL(`../${runPath}`, import.meta.url);
const runState = {
  v: 1,
  network: 'hedera-testnet',
  topicId, payer, contractId, contractEvm, borrower,
  proposal: seed.context.proposal,
  startedAt: new Date().toISOString(),
};
const persistRun = (patch) => {
  Object.assign(runState, patch, { updatedAt: new Date().toISOString() });
  writeFileSync(runFile, `${JSON.stringify(runState, null, 2)}\n`);
};

const hcs = {
  async submit(message) {
    // The receipt names the exact topic sequence. Proof starts from that number.
    return submitMessage({
      topicId, message: JSON.stringify(message), client, maxTransactionFeeHbar: hcsFeeHbar,
    });
  },
  async readSequence(sequence) {
    const read = await readTopicMessage(topicId, sequence, { attempts: 10, delayMs: 1500 });
    if (!read.ok) throw new Error(read.error);
    return [read.record];
  },
};

async function pay(amount) {
  const value = BigInt(amount) * TINYBAR;
  if (value > BigInt(seed.decision.cap) * TINYBAR) throw new Error('refusing to pay above the anchored cap');
  const evmWei = hbarToTinybars(evmMaxFeeHbar, '--evm-max-fee-hbar') * TINYBAR;
  const maxFeePerGas = evmWei / GAS_LIMIT;
  if (maxFeePerGas <= 0n) throw new Error('the EVM fee ceiling leaves no room for a gas price');
  const sent = await writer.repay({
    borrower,
    key: seed.context.proposal.key,
    expectedDebt: seed.decision.expectedDebt,
    expectedValue: seed.context.proposal.value,
    expectedEta: seed.context.proposal.eta,
    amountTinybars: amount,
    capTinybars: seed.decision.cap,
    gasLimit: GAS_LIMIT,
    maxFeePerGas,
  });
  // The hash exists now. Nothing here waits for a receipt, so a later failure
  // is an uncertain send, not an unknown one.
  return sent.hash;
}

async function fetchRepay(hash) {
  const read = await readContractResult(hash, { attempts: 8, delayMs: 2000 });
  if (!read.ok) throw new Error(read.error);
  const decoded = decodeRepayment(read.raw, iface, { hash, contractId, contractEvm });
  return decoded.record;
}

async function fetchActivation({ key, value, after }) {
  const found = await findActivationResult({
    contractId, contractEvm, iface, key, value, after, attempts: 3,
  });
  return found.ok ? found.record : null;
}

// --- The send path is the only place a key exists --------------------------

const key = process.env.AGENT_KEY;
if (!key) die('--send needs AGENT_KEY in the environment');
const account = AccountId.fromString(process.env.AGENT_ACCOUNT_ID ?? payer);
if (account.toString() !== payer) die(`operator ${account.toString()} is not the declared payer ${payer}`);

// The payer must already cover its own side of the all-in plan: both messages,
// the repayment, the EVM maximum fee and headroom. The owner-side setup lines
// are counted in the aggregate ceiling but are not the payer's to hold.
// Nothing buys HBAR.
const balance = await readPayerBalance(payer);
if (balance === null) {
  die(`the balance of payer ${payer} could not be read; refusing to send without proving the plan is funded`, 2, { budget });
}
if (balance < hbarToTinybars(budget.payerTotalHbar, 'payer budget')) {
  die(`payer ${payer} holds ${balance} tinybar, less than the planned payer side of ${budget.payerTotalHbar} HBAR (all-in operator plan ${budget.totalHbar} HBAR); nothing will be sent`, 2, { budget });
}

let client = null;
let writer = null;
// Explicit testnet client. There is no fallback and no mainnet branch.
client = Client.forTestnet();
client.setOperator(account, PrivateKey.fromStringECDSA(key));
assertTestnetClient(client);
await setTestnetFeeLimits(client, hcsFeeHbar);

writer = await connectRepay({ provider, privateKey: key, contractEvm, abi: artifact.abi });
const signerAddress = writer.address;
const onchainAgent = await readOnlyMarket.agent();
if (signerAddress.toLowerCase() !== String(onchainAgent).toLowerCase()) die(`signer ${signerAddress} is not the market agent ${onchainAgent}`);

const result = await runProspective({
  decision: seed.decision,
  context: seed.context,
  hcs, guards: { recheck: recheckGuards }, pay, store, fetchRepay, fetchActivation,
  onProgress: (event) => {
    // Every identifier a read-only resume needs is on disk as soon as it exists,
    // so a crash after the send still leaves a reconciliation handle.
    const patch = {};
    if (event.stage === 'INTENT_ANCHORED') Object.assign(patch, { intentSequence: event.sequence, intentDigest: event.digest, intentRecordAt: event.at });
    if (event.stage === 'PAID') Object.assign(patch, { repayHash: event.txHash, amount: event.amount });
    if (event.stage === 'REPAY_PROVEN') Object.assign(patch, { repayAt: event.at });
    if (event.stage === 'OUTCOME_ANCHORED') Object.assign(patch, { outcomeSequence: event.sequence, outcomeDigest: event.digest, outcomeAt: event.at });
    persistRun({ ...patch, stage: event.stage });
  },
});

persistRun({
  status: result.status,
  intentSequence: result.intentSequence ?? runState.intentSequence,
  repayHash: result.txHash ?? runState.repayHash,
  repayAt: result.repayAt ?? runState.repayAt,
  outcomeSequence: result.outcomeSequence ?? runState.outcomeSequence,
});

console.log(JSON.stringify({ status: result.status, code: result.code ?? null, result }, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
process.exit(result.status === 'VERIFIED' || result.status === 'PENDING_ACTIVATION' ? 0 : 1);

/** Read-only account balance from the mirror. Missing is not fatal here. */
async function readPayerBalance(accountId) {
  try {
    const res = await fetch(`${MIRROR}/api/v1/accounts/${accountId}`);
    if (!res.ok) return null;
    const body = await res.json();
    const balance = body?.balance?.balance;
    return balance === undefined || balance === null ? null : BigInt(balance);
  } catch {
    return null;
  }
}
