// The funded gate on Hedera testnet. Prints and persists every receipt the moment
// it finalises, so a later error never means redeploying.
import { readFileSync, writeFileSync } from 'node:fs';
import { createWalletClient, createPublicClient, http, parseEther, decodeEventLog, keccak256, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const chain = { id: 296, name: 'Hedera Testnet', nativeCurrency: { name: 'HBAR', symbol: 'HBAR', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC_URL ?? 'https://testnet.hashio.io/api'] } } };
const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const KEY = keccak256(toHex('liquidationThresholdBps'));

const owner = privateKeyToAccount(process.env.OWNER_KEY);
const agent = privateKeyToAccount(process.env.AGENT_KEY);
const borrower = privateKeyToAccount(process.env.BORROWER_KEY).address;
const control = privateKeyToAccount(process.env.CONTROL_KEY).address;

const wallet = createWalletClient({ account: owner, chain, transport: http() });
const agentWallet = createWalletClient({ account: agent, chain, transport: http() });
const pub = createPublicClient({ chain, transport: http() });

const out = {};
const save = () => writeFileSync(new URL('../evidence/live-gate.json', import.meta.url),
  JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
const record = (step, data) => { out[step] = data; save(); console.log(step, JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))); };

const policyHash = keccak256(toHex(JSON.stringify({ version: 1, maxRepayCapHbar: '0.05', rule: 'pay only against a live queued proposal' })));
const GAS = { deploy: 1_400_000n, call: 400_000n };
const deployHash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode,
  args: [owner.address, agent.address, 5_000_000n, policyHash] });
const { contractAddress: market } = await pub.waitForTransactionReceipt({ hash: deployHash });
record('deploy', { market, deployHash });

// Hedera's native unit inside a contract is the tinybar, 8 decimals, not wei.
// Sending 0.0338 HBAR arrives as 3,380,000 units, so the whole position is
// denominated the same way rather than mixing scales.
const collateral = 144_930_000n; // 1.4493 HBAR
const debt = 100_000_000n;       // 1 HBAR
const payment = parseEther('0.0338'); // EVM value in wei; Hedera hands the contract 3,380,000 tinybar units
const eta = BigInt(Math.floor(Date.now() / 1000) + 150);
const setupHash = await wallet.writeContract({ address: market, abi: artifact.abi, functionName: 'setup',
  args: [borrower, collateral, debt, control, collateral, debt, KEY, 6800n, eta], gas: GAS.call });
await pub.waitForTransactionReceipt({ hash: setupHash });
record('setup', { setupHash, borrower, control, collateral: collateral.toString(), debt: debt.toString(), eta: eta.toString() });

const hfBefore = await pub.readContract({ address: market, abi: artifact.abi, functionName: 'healthFactor', args: [borrower] });
const repayHash = await agentWallet.writeContract({ address: market, abi: artifact.abi, functionName: 'repay',
  args: [borrower, KEY, debt, 6800n, eta], value: payment, gas: GAS.call });
const rr = await pub.waitForTransactionReceipt({ hash: repayHash });
let repaid = null;
for (const log of rr.logs) {
  try {
    const d = decodeEventLog({ abi: artifact.abi, data: log.data, topics: log.topics });
    if (d.eventName === 'Repaid') repaid = { amount: d.args.amount.toString(), hfBefore: d.args.healthFactorBefore.toString(), hfAfter: d.args.healthFactorAfter.toString() };
  } catch {}
}
const posAfterRepay = await pub.readContract({ address: market, abi: artifact.abi, functionName: 'positions', args: [borrower] });
record('repay', { repayHash, status: rr.status, repaid, hfBefore: hfBefore.toString(), debtAfter: posAfterRepay.debt.toString() });

const waitMs = Number(eta) * 1000 - Date.now() + 15000;
if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
const activateHash = await wallet.writeContract({ address: market, abi: artifact.abi, functionName: 'activate', args: [KEY], gas: 200_000n });
await pub.waitForTransactionReceipt({ hash: activateHash });
record('activate', { activateHash });

const [lt, hfProtected, hfControl, posP, posC] = await Promise.all([
  pub.readContract({ address: market, abi: artifact.abi, functionName: 'liquidationThresholdBps' }),
  pub.readContract({ address: market, abi: artifact.abi, functionName: 'healthFactor', args: [borrower] }),
  pub.readContract({ address: market, abi: artifact.abi, functionName: 'healthFactor', args: [control] }),
  pub.readContract({ address: market, abi: artifact.abi, functionName: 'positions', args: [borrower] }),
  pub.readContract({ address: market, abi: artifact.abi, functionName: 'positions', args: [control] }),
]);
record('readback', { thresholdBps: Number(lt), protected: { debt: posP.debt.toString(), hf: hfProtected.toString() }, control: { debt: posC.debt.toString(), hf: hfControl.toString() } });
