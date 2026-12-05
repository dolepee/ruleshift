// Read-only resume for a prospective run.
//
//   node scripts/resume-proof.mjs --run evidence/prospective-run.json
//   node scripts/resume-proof.mjs --run fixtures/runs/rehearsal/run.json \
//     --records fixtures/runs/rehearsal
//
// Reads the intent at its exact sequence, the repayment by hash and the
// activation for that repayment, then reports VERIFIED, PENDING_ACTIVATION or
// UNPROVEN. There is no key, no client and no submit call in this path: it
// cannot send an HCS message or a payment, by construction.
//
// Exit 0 only for VERIFIED or PENDING_ACTIVATION. Refusals exit 2.

import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { readTopicMessage, toTopicRecord } from '../src/hcs-adapter.mjs';
import { readContractResult, decodeRepayment, findActivationResult } from '../src/records.mjs';
import { resumeProof } from '../src/resume.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1]; };
const flag = (name) => process.argv.includes(`--${name}`);

const die = (reason) => {
  console.error(JSON.stringify({ status: 'REFUSED', reason }, null, 1));
  process.exit(2);
};

if (flag('send')) die('resume is read-only; it has no send path');

const runPath = arg('run', 'evidence/prospective-run.json');
const fixtureDir = arg('records');

let run;
try {
  run = JSON.parse(readFileSync(new URL(`../${runPath}`, import.meta.url), 'utf8'));
} catch (error) {
  die(`the run file could not be read: ${String(error.message ?? error)}`);
}

const artifact = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(artifact.abi);

const fixture = (name) => JSON.parse(readFileSync(new URL(`../${fixtureDir}/${name}`, import.meta.url), 'utf8'));

const liveReaders = {
  async readIntent(sequence) {
    const read = await readTopicMessage(run.topicId, sequence, { attempts: 6, delayMs: 1500 });
    if (!read.ok) throw new Error(read.error);
    return read.record;
  },
  async readOutcome(sequence) {
    const read = await readTopicMessage(run.topicId, sequence, { attempts: 6, delayMs: 1500 });
    if (!read.ok) throw new Error(read.error);
    return read.record;
  },
  async readRepay(hash) {
    const read = await readContractResult(hash, { attempts: 8, delayMs: 2000 });
    if (!read.ok) throw new Error(`the repayment record is not indexed: ${read.error}`);
    const decoded = decodeRepayment(read.raw, iface, { hash, contractId: run.contractId, contractEvm: run.contractEvm });
    // A broken decode still returns the raw fields, so the failures are reported
    // rather than hidden behind "unreadable".
    return decoded.record ?? {
      hash: read.raw.hash, result: read.raw.result, to: read.raw.to,
      contract_id: read.raw.contract_id, timestamp: read.raw.timestamp, amount: read.raw.amount,
    };
  },
  async findActivation({ key, value, after }) {
    const found = await findActivationResult({
      contractId: run.contractId, contractEvm: run.contractEvm, iface, key, value, after, attempts: 3,
    });
    return found.ok ? found.record : null;
  },
};

const fixtureReaders = {
  async readIntent() { return toTopicRecord(run.topicId, fixture('intent.json')); },
  async readOutcome() { return toTopicRecord(run.topicId, fixture('outcome.json')); },
  async readRepay(hash) {
    const raw = fixture('repay.json');
    const decoded = decodeRepayment(raw, iface, { hash, contractId: run.contractId, contractEvm: run.contractEvm });
    return decoded.record ?? raw;
  },
  async findActivation() {
    try {
      const raw = fixture('activation.json');
      const { decodeActivation } = await import('../src/records.mjs');
      const decoded = decodeActivation(raw, iface, { contractId: run.contractId, contractEvm: run.contractEvm });
      return decoded.record ?? null;
    } catch {
      return null; // no activation fixture: pending
    }
  },
};

const verdict = await resumeProof({ run, readers: fixtureDir ? fixtureReaders : liveReaders });

console.log(JSON.stringify({ ...verdict, run: { topicId: run.topicId, payer: run.payer, intentSequence: run.intentSequence, repayHash: run.repayHash } }, null, 2));
// 0: VERIFIED or PENDING_ACTIVATION. 1: UNPROVEN. 2: REFUSED (a run file that
// cannot be resumed, or an attempt to use a send path).
process.exit(verdict.status === 'VERIFIED' || verdict.status === 'PENDING_ACTIVATION' ? 0 : verdict.status === 'UNPROVEN' ? 1 : 2);
