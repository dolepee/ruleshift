// Reproduces the gate: deploy the market, seed two identical loans, queue a
// 72% -> 68% liquidation-threshold change, repay only the protected loan, then
// activate the change and read both health factors.
//
// Needs three funded Hedera testnet accounts and a .env-style environment:
//   OWNER_KEY, AGENT_KEY      hex private keys (testnet only)
// Usage: node scripts/run-gate.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { createWalletClient, createPublicClient, http, parseEther, decodeEventLog, keccak256, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const chain = { id: 296, name: 'Hedera Testnet', nativeCurrency: { name: 'HBAR', symbol: 'HBAR', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.hashio.io/api'] } } };
const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));

const owner = privateKeyToAccount(process.env.OWNER_KEY);
const agent = privateKeyToAccount(process.env.AGENT_KEY);
const wallet = createWalletClient({ account: owner, chain, transport: http() });
const agentWallet = createWalletClient({ account: agent, chain, transport: http() });
const pub = createPublicClient({ chain, transport: http() });

const KEY = keccak256(toHex('liquidationThresholdBps'));
// Every hash is printed and written the moment it finalises, so a later report
// error can never force a redeploy. BigInts are stringified explicitly.
const evidenceFile = new URL('../evidence/live-gate.json', import.meta.url);
const evidence = {};
const record = (step, data) => {
  Object.assign(evidence, { [step]: data });
  writeFileSync(evidenceFile, JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  console.log(step, JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
};
record('started', { at: new Date().toISOString() });
const policyHash = keccak256(toHex(JSON.stringify({ version: 1, maxRepayCapHbar: '0.05', proposal: 'lt-7200-6800' })));

const deployHash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode,
  args: [owner.address, agent.address, parseEther('0.05'), policyHash] });
const { contractAddress: market } = await pub.waitForTransactionReceipt({ hash: deployHash });
record('deploy', { market, deployHash });

const collateral = parseEther('1.4493');
const debt = parseEther('1');
const borrower = owner.address;
const control = agent.address;
const eta = BigInt(Math.floor(Date.now() / 1000) + 70);

await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: market, abi: artifact.abi,
  functionName: 'setup', args: [borrower, collateral, debt, control, collateral, debt, KEY, 6800n, eta] }) });

const before = await pub.readContract({ address: market, abi: artifact.abi, functionName: 'healthFactor', args: [borrower] });
// The agent's HBAR arrives with the call. 0.0338 is the exact repayment that
// lands the loan on 1.02 after the threshold moves to 68%.
const repayHash = await agentWallet.writeContract({ address: market, abi: artifact.abi,
  functionName: 'repay', args: [borrower, KEY, debt, 6800n, eta], value: parseEther('0.0338') });
const rr = await pub.waitForTransactionReceipt({ hash: repayHash });
record('repay', { repayHash, status: rr.status });
let repaid = null;
for (const log of rr.logs) {
  try {
    const d = decodeEventLog({ abi: artifact.abi, data: log.data, topics: log.topics });
    if (d.eventName === 'Repaid') repaid = { amount: d.args.amount, before: d.args.healthFactorBefore, after: d.args.healthFactorAfter };
  } catch {}
}

const waitMs = Number(eta) * 1000 - Date.now() + 12000;
if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
const activateHash = await wallet.writeContract({ address: market, abi: artifact.abi, functionName: 'activate', args: [KEY] });
await pub.waitForTransactionReceipt({ hash: activateHash });
record('activate', { activateHash });

const protectedHf = await pub.readContract({ address: market, abi: artifact.abi, functionName: 'healthFactor', args: [borrower] });
const controlHf = await pub.readContract({ address: market, abi: artifact.abi, functionName: 'healthFactor', args: [control] });

const debtAfter = (await pub.readContract({ address: market, abi: artifact.abi, functionName: 'positions', args: [borrower] })).debt;
record('result', { market, deployHash, repayHash, activateHash, debtBefore: String(debt), debtAfter: String(debtAfter), repaid,
  healthFactor: { before: String(before), afterRepay: String(repaid?.after), protected: String(protectedHf), control: String(controlHf) } });
