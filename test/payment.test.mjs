import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { connectRepay, assertEvmChain } from '../src/evm-pay.mjs';

const art = JSON.parse(readFileSync(new URL('../contracts/RuleShiftMarket.json', import.meta.url), 'utf8'));
const iface = new ethers.Interface(art.abi);
const market = '0x48d5bdf04ee35c361a60f6a5735cc5a7b5f4058d';
const borrower = '0x834E9a0935c9C097bC2702596FfbCf0c15600f41';
const key = '0x0aaa3eabdcb1dd2fa2842ba987f9e74f6074865609d82a57a242d9610daddcfc';
const privateKey = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const expectedDebt = 100000000n;
const expectedValue = 6800n;
const expectedEta = 1796393084n;

// A local JSON-RPC transport: real signing, real contract encoding, no network.
let chainIdHex = '0x128'; // 296 = Hedera testnet
let calls = [];
let lastRaw = null;

const answer = ({ id, method, params }) => {
  calls.push({ method, params });
  const result = (() => {
    switch (method) {
      case 'eth_chainId': return chainIdHex;
      case 'net_version': return String(Number(chainIdHex));
      case 'eth_getTransactionCount': return '0x7';
      case 'eth_blockNumber': return '0x10';
      case 'eth_gasPrice': return '0x1';
      case 'eth_maxPriorityFeePerGas': return '0x1';
      case 'eth_estimateGas': return '0x61a80';
      case 'eth_getBalance': return '0xde0b6b3a7640000';
      case 'eth_sendRawTransaction':
        lastRaw = params[0];
        return ethers.keccak256(params[0]);
      case 'eth_getTransactionByHash': return null;
      case 'eth_getTransactionReceipt': return null;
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

const server = http.createServer((req, res) => {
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
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const rpcUrl = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  for (const p of providers) { try { p.destroy(); } catch { /* ignore */ } }
  server.close();
});

const providers = [];
const providerFor = () => {
  const p = new ethers.JsonRpcProvider(rpcUrl);
  providers.push(p);
  return p;
};

test('a chain id of 296 is accepted', async () => {
  chainIdHex = '0x128';
  assert.equal(await assertEvmChain(providerFor()), 296n);
});

test('a non-testnet chain is refused before any signer exists', async () => {
  chainIdHex = '0x127'; // 295
  calls = [];
  await assert.rejects(
    () => connectRepay({ provider: providerFor(), privateKey, contractEvm: market, abi: art.abi }),
    /refusing EVM chain 295/,
  );
  // No nonce read, no broadcast: the signer was never used.
  assert.equal(calls.some((c) => c.method === 'eth_getTransactionCount'), false);
  assert.equal(calls.some((c) => c.method === 'eth_sendRawTransaction'), false);
  chainIdHex = '0x128';
});

test('repay calls the market contract, not the wallet', async () => {
  calls = [];
  lastRaw = null;
  const sender = await connectRepay({ provider: providerFor(), privateKey, contractEvm: market, abi: art.abi });
  assert.equal(sender.chainId, 296n);

  const sent = await sender.repay({
    borrower, key, expectedDebt, expectedValue, expectedEta,
    amountTinybars: '3380000', capTinybars: '5000000', gasLimit: 400000n, maxFeePerGas: 1250000000n,
  });

  assert.match(sent.hash, /^0x[0-9a-f]{64}$/);
  assert.equal(sent.to, ethers.getAddress(market));
  assert.ok(lastRaw, 'a raw transaction was broadcast');

  const tx = ethers.Transaction.from(lastRaw);
  assert.equal(tx.to, ethers.getAddress(market), 'the transaction targets the market');
  assert.equal(tx.chainId, 296n);
  assert.equal(tx.value, 3380000n * 10n ** 10n, 'the value is the anchored amount in wei');
  assert.equal(tx.gasLimit, 400000n);
  assert.equal(tx.maxFeePerGas, 1250000000n);
  assert.equal(tx.from.toLowerCase(), sender.address.toLowerCase());
  assert.equal(tx.nonce, 7);

  const decoded = iface.parseTransaction({ data: tx.data });
  assert.equal(decoded.name, 'repay');
  assert.equal(decoded.args[0].toLowerCase(), borrower.toLowerCase());
  assert.equal(decoded.args[1], key);
  assert.equal(decoded.args[2], expectedDebt);
  assert.equal(decoded.args[3], expectedValue);
  assert.equal(decoded.args[4], expectedEta);
});

test('a repayment above the anchored cap throws before broadcasting', async () => {
  calls = [];
  const sender = await connectRepay({ provider: providerFor(), privateKey, contractEvm: market, abi: art.abi });
  await assert.rejects(
    () => sender.repay({
      borrower, key, expectedDebt, expectedValue, expectedEta,
      amountTinybars: '6000000', capTinybars: '5000000',
    }),
    /anchored cap/,
  );
  assert.equal(calls.some((c) => c.method === 'eth_sendRawTransaction'), false);
});

test('an invalid proposal key throws before broadcasting', async () => {
  calls = [];
  const sender = await connectRepay({ provider: providerFor(), privateKey, contractEvm: market, abi: art.abi });
  await assert.rejects(
    () => sender.repay({
      borrower, key: '0xnothex', expectedDebt, expectedValue, expectedEta, amountTinybars: '1',
    }),
    /invalid proposal key/,
  );
  assert.equal(calls.some((c) => c.method === 'eth_sendRawTransaction'), false);
});
