// One matched-loan sequence on the existing market: back to 72%, two identical
// loans, one paid repayment decided by the model, then the change to 68%.
import { readFileSync, writeFileSync } from 'node:fs';
import { createWalletClient, createPublicClient, http, keccak256, toHex, decodeEventLog } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const chain = { id: 296, name: 'h', nativeCurrency: { name: 'HBAR', symbol: 'HBAR', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC_URL ?? 'https://testnet.hashio.io/api'] } } };
const pub = createPublicClient({ chain, transport: http() });
const w = createWalletClient({ account: privateKeyToAccount(process.env.OWNER_KEY), chain, transport: http() });
const MARKET = process.env.MARKET;
const KEY = keccak256(toHex('liquidationThresholdBps'));
const GAS = 250000n;
const ev = {};
const save = () => writeFileSync(new URL('../evidence/matched-run.json', import.meta.url), JSON.stringify(ev, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));

const tx = async (fn, args) => {
  const h = await w.writeContract({ address: MARKET, abi: art.abi, functionName: fn, args, gas: GAS });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== 'success') throw new Error(`${fn} failed ${h}`);
  return h;
};
const waitUntil = async (eta) => {
  const ms = Number(eta) * 1000 - Date.now() + 12000;
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
};

// 1. Put the market back to 72% so the sequence starts where the story starts.
const eta72 = BigInt(Math.floor(Date.now() / 1000) + 45);
await tx('propose', [KEY, 7200n, eta72]); await waitUntil(eta72);
await tx('activate', [KEY]);
ev.restore72 = { at: Number(await pub.readContract({ address: MARKET, abi: art.abi, functionName: 'liquidationThresholdBps' })) };

// 2. Two identical loans, fresh addresses so no cap history is carried over.
const b1 = privateKeyToAccount(generatePrivateKey()).address;
const b2 = privateKeyToAccount(generatePrivateKey()).address;
const collateral = 144_930_000n, debt = 100_000_000n;
await tx('setPosition', [b1, collateral, debt]);
await tx('setPosition', [b2, collateral, debt]);
ev.loans = { protected: b1, control: b2, collateral: collateral.toString(), debt: debt.toString() };
ev.healthBefore = {
  protected: String(await pub.readContract({ address: MARKET, abi: art.abi, functionName: 'healthFactor', args: [b1] })),
  control: String(await pub.readContract({ address: MARKET, abi: art.abi, functionName: 'healthFactor', args: [b2] })),
};
save(); console.log('loans', JSON.stringify(ev.healthBefore), b1, b2);

// 3. Queue the cut, then let the agent decide and pay.
const eta68 = BigInt(Math.floor(Date.now() / 1000) + 150);
await tx('propose', [KEY, 6800n, eta68]);
ev.queued = { value: '6800', eta: eta68.toString(), at: new Date().toISOString() };
save();
writeFileSync(new URL('../evidence/matched-env.json', import.meta.url), JSON.stringify({ borrower: b1, eta: eta68.toString(), market: MARKET }, null, 2));
console.log('queued 6800, eta', eta68.toString());
