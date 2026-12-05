// Read-only proof of the recorded repayment, straight from the mirror node.
// No key, no send. This proves the repayment and nothing else: it does not prove
// an intent, an outcome, an activation or the order between them.
//
//   node scripts/proof-check.mjs [txHash]
//
// Exit code 0 only for PROVEN. A missing, unindexed or rejected record exits 1.

import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { decodeRepayment, readContractResult } from '../src/records.mjs';
import { verifyRepayment } from '../src/proof.mjs';

const hash = process.argv[2] ?? '0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4';
const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const expected = {
  hash,
  contractId: '0.0.11729190',
  contractEvm: '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d',
  borrower: '0x834E9a0935c9C097bC2702596FfbCf0c15600f41',
  key: '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc',
  value: '6800',
  eta: '1796393084',
  debt: '100000000',
  amount: '3380000',
  cap: '5000000',
};

const read = await readContractResult(hash);
if (!read.ok) {
  console.log(JSON.stringify({ hash, status: 'REJECTED', reason: 'record missing or not indexed', error: read.error }, null, 1));
  process.exit(1);
}

const decoded = decodeRepayment(read.raw, iface, expected);
const verdict = decoded.ok
  ? verifyRepayment({ record: decoded.record, expected })
  : { ok: false, failures: decoded.failures, at: null };

console.log(JSON.stringify({
  hash,
  status: verdict.ok ? 'PROVEN' : 'REJECTED',
  at: decoded.record?.timestamp ?? null,
  amount: decoded.record?.amount ?? null,
  failures: verdict.failures,
}, null, 1));

process.exit(verdict.ok ? 0 : 1);
