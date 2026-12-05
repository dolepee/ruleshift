// The one real runner for the prospective flow: notice -> decision -> anchored
// intent -> guard re-read -> at most one payment -> proof from mirror records.
//
// Read-only by default. `--send` is the only way to write, and it needs an
// operator key whose account is exactly the declared payer. A dry run performs
// every read, builds and prints the intent, and pays nothing.
//
//   node scripts/prospective-run.mjs --notice "..." --topic 0.0.x --payer 0.0.y
//   node scripts/prospective-run.mjs --notice "..." --topic 0.0.x --payer 0.0.y --send
//
// Requires: MIRROR_URL (defaults to testnet), RPC_URL (defaults to hashio testnet),
// AGENT_KEY only with --send.

import { readFileSync, appendFileSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { ethers } from 'ethers';
import { Client, AccountId, PrivateKey } from '@hashgraph/sdk';
import { assertTestnetClient, setTestnetFeeLimits, submitMessage, readTopicMessages } from '../src/hcs-adapter.mjs';
import { readContractResult, decodeRepayment, findActivationResult } from '../src/records.mjs';
import { runProspective, compareGuards, ABORT } from '../src/prospective.mjs';
import { validateExtraction, checkEffectiveTime } from '../src/schema.mjs';
import { modelAdapter } from '../src/model.mjs';
import { decide, REPAY } from '../src/decision.mjs';
import { buildIntent } from '../src/hcs-intent.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1]; };
const flag = (name) => process.argv.includes(`--${name}`);

const MIRROR = process.env.MIRROR_URL ?? 'https://testnet.mirrornode.hedera.com';
const RPC = process.env.RPC_URL ?? 'https://testnet.hashio.io/api';
const TARGET_HF_BPS = 10_200n;
const TINYBAR = 10n ** 10n;

const die = (message, code = 2) => { console.error(JSON.stringify({ status: 'REFUSED', reason: message })); process.exit(code); };

// --- Network validation, before any read or write --------------------------

if (arg('network', 'testnet') !== 'testnet') die('this runner is testnet only');
if (!/testnet/i.test(new URL(MIRROR).hostname)) die(`mirror is not testnet: ${MIRROR}`);

const topicId = arg('topic');
const payer = arg('payer');
if (!topicId || !/^0\.0\.\d+$/.test(topicId)) die('--topic must be an explicit 0.0.x topic id');
if (!payer || !/^0\.0\.\d+$/.test(payer)) die('--payer must be an explicit 0.0.x account id');
if (arg('contract') && !/^0\.0\.\d+$/.test(arg('contract'))) die('--contract must be a 0.0.x contract id');

const contractId = arg('contract', '0.0.11729190');
const contractEvm = arg('market', '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d');
const borrower = ethers.getAddress(arg('borrower', '0x834E9a0935c9C097bC2702596FfbCf0c15600f41'));
const maxFeeHbar = Number(arg('max-fee-hbar', '1'));
if (!Number.isFinite(maxFeeHbar) || maxFeeHbar <= 0 || maxFeeHbar > 5) die('--max-fee-hbar must be between 0 and 5');

const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(artifact.abi);
const provider = new ethers.JsonRpcProvider(RPC);
const readOnlyMarket = new ethers.Contract(contractEvm, artifact.abi, provider);

// --- The send path is the only place a key exists --------------------------

let client = null;
let agentSigner = null;
if (flag('send')) {
  const key = process.env.AGENT_KEY;
  if (!key) die('--send needs AGENT_KEY in the environment');
  // Explicit testnet client. There is no fallback and no mainnet branch.
  client = Client.forTestnet();
  const account = AccountId.fromString(process.env.AGENT_ACCOUNT_ID ?? payer);
  if (account.toString() !== payer) die(`operator ${account.toString()} is not the declared payer ${payer}`);
  client.setOperator(account, PrivateKey.fromString(key));
  assertTestnetClient(client);
  await setTestnetFeeLimits(client, maxFeeHbar);
  agentSigner = new ethers.Wallet(key.startsWith('0x') ? key : `0x${key}`, provider);
  const signerAddress = await agentSigner.getAddress();
  const onchainAgent = await readOnlyMarket.agent();
  if (signerAddress.toLowerCase() !== String(onchainAgent).toLowerCase()) die(`signer ${signerAddress} is not the market agent ${onchainAgent}`);
}

// --- Decision -------------------------------------------------------------

async function decisionFromNotice(text) {
  const fixture = arg('fixture-model');
  const proposed = fixture
    ? JSON.parse(readFileSync(new URL(`../${fixture}`, import.meta.url), 'utf8'))
    : await modelAdapter()(text);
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
    proposalAt: arg('proposal-at'),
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
  seed = JSON.parse(readFileSync(new URL(`../${inputFile}`, import.meta.url), 'utf8'));
  seed.context = { ...seed.context, topicId, payer, submitter: payer, contractId, contractEvm, borrower };
} else {
  const notice = arg('notice');
  if (!notice) die('pass --notice "..." or --decision <file>');
  seed = await decisionFromNotice(notice);
}
if (seed.decision?.verdict !== REPAY) die(`nothing to send: verdict ${seed.decision?.verdict}`, 3);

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
const preFailure = compareGuards(preGuards, {
  proposal: seed.context.proposal,
  debt: String(seed.decision.expectedDebt),
  amount: String(seed.decision.amount),
});

if (flag('send') && !seed.context.proposalAt) die('the queued proposal timestamp is required for a send (--proposal-at or context)');
if (flag('send') && preFailure) die(`guard pre-check failed: ${preFailure}`, 3);

if (!flag('send')) {
  const intent = buildIntent({ ...seed.context, expectedDebt: seed.decision.expectedDebt, amount: seed.decision.amount, cap: seed.decision.cap, decision: seed.decision });
  console.log(JSON.stringify({
    status: preFailure ? 'DRY_RUN_BLOCKED' : 'DRY_RUN', network: 'hedera-testnet', topicId, payer, contractId,
    blockedBy: preFailure ?? null,
    decision: seed.decision, guards: preGuards, intent,
    wouldPay: { amountTinybars: String(seed.decision.amount), amountHbar: ethers.formatUnits(BigInt(seed.decision.amount) * TINYBAR, 18) },
    note: 'no message submitted, no key read, no payment sent',
  }, null, 2));
  process.exit(preFailure ? 3 : 0);
}

// --- Real run -------------------------------------------------------------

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

const hcs = {
  async submit(message) {
    await submitMessage({
      topicId, message: JSON.stringify(message), client, maxTransactionFeeHbar: maxFeeHbar,
    });
  },
  async readAll() { return readTopicMessages(topicId); },
};

async function pay(amount) {
  const value = BigInt(amount) * TINYBAR;
  if (value > BigInt(seed.decision.cap) * TINYBAR) throw new Error('refusing to pay above the anchored cap');
  const tx = await agentSigner.repay(
    borrower, seed.context.proposal.key, seed.decision.expectedDebt,
    seed.context.proposal.value, seed.context.proposal.eta,
    { value, gasLimit: 400000n },
  );
  // The hash exists now. Nothing here waits for a receipt, so a later failure
  // is an uncertain send, not an unknown one.
  return tx.hash;
}

async function fetchRepay(hash) {
  const read = await readContractResult(hash, { attempts: 8, delayMs: 2000 });
  if (!read.ok) throw new Error(read.error);
  const decoded = decodeRepayment(read.raw, iface, { hash, contractId, contractEvm });
  return decoded.record;
}

async function fetchActivation() {
  const found = await findActivationResult({
    contractId, contractEvm, iface, key: seed.context.proposal.key,
    after: null, attempts: 3,
  });
  return found.ok ? found.record : null;
}

const result = await runProspective({
  decision: seed.decision,
  context: seed.context,
  hcs, guards: { recheck: recheckGuards }, pay, store, fetchRepay, fetchActivation,
});

console.log(JSON.stringify({ status: result.status, code: result.code ?? null, result }, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
process.exit(result.status === 'VERIFIED' || result.status === 'PENDING_ACTIVATION' ? 0 : 1);
