// Offline runner smoke: the real CLI, the real argument parsing, the real
// mirror/record decoding and the real intent builder, with local HTTP servers
// standing in for the mirror node and the EVM RPC endpoint.
//
// Nothing here touches Hedera: no key is read, no message is submitted and no
// transaction is signed. It proves the wiring that the unit suite cannot.
//
//   node scripts/offline-smoke.mjs

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { ethers } from 'ethers';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);

const contractId = '0.0.11729190';
const contractEvm = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const borrower = '0x834E9a0935c9C097bC2702596FfbCf0c15600f41';
const topicId = '0.0.999001';
const payer = '0.0.11726386';
const queueHash = '0x' + 'ab'.repeat(32);
const key = '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc';
const queueValue = 6800n;
const queueEta = 1796393084n;
const queueAt = '1796392934.828881153';

const proposeCall = iface.encodeFunctionData('propose', [key, queueValue, queueEta]);
const proposedLog = iface.encodeEventLog(iface.getEvent('Proposed'), [key, queueValue, queueEta]);
const proposalRecord = {
  hash: queueHash, result: 'SUCCESS', to: contractEvm, contract_id: contractId,
  timestamp: queueAt, function_parameters: proposeCall,
  logs: [{ contract_id: contractId, topics: proposedLog.topics, data: proposedLog.data }],
};

const mirror = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === `/api/v1/contracts/results/${queueHash}`) return json(proposalRecord);
  if (url.pathname.startsWith('/api/v1/contracts/') && url.pathname.endsWith('/results')) return json({ results: [] });
  if (url.pathname === `/api/v1/accounts/${payer}`) return json({ balance: { balance: 5_000_000_000 } });
  res.writeHead(404); res.end('{}');
});

const now = Math.floor(Date.now() / 1000) - 60;
const ethCallResult = (data) => {
  const selector = String(data).slice(0, 10);
  const bySelector = {
    [iface.getFunction('proposals').selector]: iface.encodeFunctionResult('proposals', [queueValue, queueEta, true, false]),
    [iface.getFunction('positions').selector]: iface.encodeFunctionResult('positions', [10n ** 9n, 96620000n]),
    [iface.getFunction('lastDebtRead').selector]: iface.encodeFunctionResult('lastDebtRead', [BigInt(now)]),
    [iface.getFunction('maxRepayCap').selector]: iface.encodeFunctionResult('maxRepayCap', [5000000n]),
    [iface.getFunction('consumed').selector]: iface.encodeFunctionResult('consumed', [0n]),
    [iface.getFunction('liquidationThresholdBps').selector]: iface.encodeFunctionResult('liquidationThresholdBps', [7200]),
    [iface.getFunction('agent').selector]: iface.encodeFunctionResult('agent', [ethers.ZeroAddress]),
  };
  return bySelector[selector] ?? null;
};

const answer = ({ id, method, params }) => {
  const result = (() => {
    switch (method) {
      case 'eth_chainId': return '0x128';
      case 'net_version': return '296';
      case 'eth_blockNumber': return '0x10';
      case 'eth_gasPrice': return '0x1';
      case 'eth_call': return ethCallResult(params?.[0]?.data);
      case 'eth_getBlockByNumber':
        return {
          number: '0x10', hash: '0x' + '11'.repeat(32), parentHash: '0x' + '00'.repeat(32),
          timestamp: '0x1', transactions: [], gasLimit: '0x1', gasUsed: '0x0',
          miner: '0x' + '00'.repeat(20), difficulty: '0x0', extraData: '0x', baseFeePerGas: '0x1',
        };
      default: return null;
    }
  })();
  return { jsonrpc: '2.0', id, result };
};

const rpc = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch { /* ignore */ }
    const out = Array.isArray(payload) ? payload.map(answer) : answer(payload);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

function runCli(script, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [new URL(script, import.meta.url).pathname, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };

try {
  await listen(mirror);
  await listen(rpc);
  const env = {
    MIRROR_URL: `http://127.0.0.1:${mirror.address().port}`,
    RPC_URL: `http://127.0.0.1:${rpc.address().port}`,
  };

  // The documented dry run starts from a checked-in input, not a file that
  // happens to exist on one machine.
  const decisionPath = 'fixtures/decision-sample.json';

  // 1. A keyless preflight with the queue transaction bound.
  const ok = await runCli('./prospective-run.mjs', [
    '--decision', decisionPath, '--no-model', '--offline-smoke', '--proposal-tx', queueHash,
    '--topic', topicId, '--payer', payer, '--max-fee-hbar', '1.5',
  ], env);
  const body = JSON.parse(ok.stdout || '{}');
  check(ok.code === 0, `expected exit 0 from the dry run, got ${ok.code}: ${ok.stderr.slice(0, 200)}`);
  check(body.status === 'DRY_RUN', `expected DRY_RUN, got ${body.status}: ${body.blockedBy ?? ''}`);
  check(body.queue?.txHash === queueHash, 'the queue transaction hash was not carried into the output');
  check(body.queue?.at === queueAt, 'the queue consensus time was not carried into the output');
  check(body.intent?.proposal?.txHash === queueHash, 'the intent does not bind the queue transaction');
  check(body.intent?.proposal?.at === queueAt, 'the intent does not bind the queue time');
  check(body.budget?.totalHbar === '1.4338', `unexpected all-in budget total ${body.budget?.totalHbar}`);
  check(body.budget?.payerTotalHbar === '0.7338', `unexpected payer-side budget ${body.budget?.payerTotalHbar}`);
  check(body.modelCalls === 'none (decision file)', `unexpected model call note ${body.modelCalls}`);

  // 2. Without the queue transaction there is no authority, only a blocked run.
  const blocked = await runCli('./prospective-run.mjs', [
    '--decision', decisionPath, '--no-model', '--offline-smoke', '--topic', topicId, '--payer', payer,
    '--max-fee-hbar', '1.5',
  ], env);
  const blockedBody = JSON.parse(blocked.stdout || '{}');
  check(blocked.code === 3, `expected exit 3 without a queue transaction, got ${blocked.code}`);
  check(blockedBody.status === 'DRY_RUN_BLOCKED', `expected DRY_RUN_BLOCKED, got ${blockedBody.status}`);
  check(/queue transaction hash/.test(blockedBody.blockedBy ?? ''), `unclear block reason: ${blockedBody.blockedBy}`);

  // 3. A caller-supplied timestamp is refused outright.
  const rawStamp = await runCli('./prospective-run.mjs', [
    '--decision', decisionPath, '--no-model', '--offline-smoke', '--proposal-at', queueAt,
    '--topic', topicId, '--payer', payer, '--max-fee-hbar', '1.5',
  ], env);
  check(rawStamp.code === 2, `expected exit 2 for --proposal-at, got ${rawStamp.code}`);
  check(/not authority/.test(rawStamp.stderr), 'the refusal does not explain that the timestamp is not authority');

  // 3b. A 1 HBAR ceiling no longer covers the honest plan; it refuses before any write.
  const underfunded = await runCli('./prospective-run.mjs', [
    '--decision', decisionPath, '--no-model', '--offline-smoke', '--proposal-tx', queueHash,
    '--topic', topicId, '--payer', payer, '--max-fee-hbar', '1',
  ], env);
  check(underfunded.code === 2, `expected exit 2 for a 1 HBAR ceiling, got ${underfunded.code}`);
  check(/1\.4338/.test(underfunded.stderr), 'the refusal does not name the plan total that exceeds the ceiling');

  // 4. The read-only resume command on the checked-in rehearsal fixture. It
  //    resolves the activation after the repayment and cannot send anything.
  const resume = await runCli('./resume-proof.mjs', [
    '--run', 'fixtures/runs/rehearsal/run.json', '--records', 'fixtures/runs/rehearsal',
  ], env);
  const resumeBody = JSON.parse(resume.stdout || '{}');
  check(resume.code === 0, `expected exit 0 from the resume demo, got ${resume.code}: ${resume.stderr.slice(0, 200)}`);
  check(resumeBody.status === 'VERIFIED', `expected VERIFIED from the resume demo, got ${resumeBody.status}`);
  check(resumeBody.repayAt === '1796400120.500000000', `unexpected repay time ${resumeBody.repayAt}`);
  check(resumeBody.activationAt === '1796400300.750000000', `unexpected activation time ${resumeBody.activationAt}`);

  const summary = {
    status: failures.length ? 'FAILED' : 'PASSED',
    ranAt: new Date().toISOString(),
    dryRun: { code: ok.code, status: body.status, budget: body.budget, queue: body.queue, intent: body.intent, guards: body.guards },
    withoutQueue: { code: blocked.code, status: blockedBody.status, blockedBy: blockedBody.blockedBy },
    rawTimestamp: { code: rawStamp.code, refused: rawStamp.stderr.trim() },
    resume: { code: resume.code, status: resumeBody.status, repayAt: resumeBody.repayAt, activationAt: resumeBody.activationAt, amount: resumeBody.amount },
    failures,
  };
  writeFileSync(new URL('../evidence/offline-smoke.json', import.meta.url), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = failures.length ? 1 : 0;
} finally {
  mirror.close();
  rpc.close();
}
