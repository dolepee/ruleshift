// Read-only proof of the recorded repayment, straight from the mirror node.
// No key, no send. Usage: node scripts/proof-check.mjs [txHash]
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { verifyRepayment } from '../src/proof.mjs';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const hash = process.argv[2] ?? '0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4';
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const res = await fetch(`${MIRROR}/api/v1/contracts/results/${hash}`);
if (!res.ok) throw new Error(`mirror ${res.status}`);
const raw = await res.json();

const fp = raw.function_parameters?.startsWith('0x') ? raw.function_parameters : '0x' + (raw.function_parameters ?? '');
const decoded = fp ? iface.parseTransaction({ data: fp }) : null;
const events = (raw.logs ?? []).map((l) => {
  try { return iface.parseLog({ topics: l.topics, data: l.data?.startsWith('0x') ? l.data : '0x' + (l.data ?? '') }); } catch { return null; }
}).filter(Boolean);
const repaid = events.find((e) => e.name === 'Repaid');

const record = {
  result: raw.result, to: raw.to, contract_id: raw.contract_id, timestamp: raw.timestamp, amount: raw.amount,
  value: (BigInt(raw.amount ?? 0) * 10n ** 10n).toString(),
  calldata: decoded ? { borrower: decoded.args[0], key: decoded.args[1], expectedDebt: String(decoded.args[2]), expectedValue: String(decoded.args[3]), expectedEta: String(decoded.args[4]) } : {},
  log: repaid ? { borrower: repaid.args.borrower, amount: String(repaid.args.amount) } : null,
};

const out = verifyRepayment({
  record,
  contractId: '0.0.11729190',
  contractEvm: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d',
  borrower: '0x834E9a0935c9C097bC2702596FfbCf0c15600f41',
  proposal: { key: '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc', value: '6800', eta: '1796393084', debt: '100000000' },
});

console.log(JSON.stringify({ hash, status: out.ok ? 'PROVEN' : 'REJECTED', at: record.timestamp, amount: record.amount, failures: out.failures }, null, 1));
