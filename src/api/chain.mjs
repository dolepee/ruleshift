// Pinned-block queue read for the analyzer. Read-only: a provider, a contract
// and the mirror for the block's consensus time. No signer, no transaction.

import { ethers } from 'ethers';

/** Accepts seconds or an ISO timestamp; returns seconds or null. */
export function parseEffectiveTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (/^\d+$/.test(String(value))) return Number(value);
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export const PARAMETER_KEYS = {
  liquidationThresholdBps: 'liquidationThresholdBps',
  originationLtv: 'originationLtv',
  borrowCap: 'borrowCap',
};

export function createChainReader({ provider, market, abi, mirror = 'https://testnet.mirrornode.hedera.com', fetchImpl = fetch, maxBlockAgeSeconds = 300, chainId = 296 }) {
  const iface = new ethers.Interface(abi);
  const contract = new ethers.Contract(market, abi, provider);

  return {
    async read({ parameter, value, memoEffectiveTime = null }) {
      const name = PARAMETER_KEYS[parameter];
      if (!name) return { status: 'REFUSED', reason: 'UNSUPPORTED_PARAMETER' };
      const key = ethers.keccak256(ethers.toUtf8Bytes(name));

      // A wrong network is refused before any state is believed.
      const net = await provider.getNetwork();
      if (Number(net.chainId) !== Number(chainId)) return { status: 'REFUSED', reason: 'CHAIN_NOT_TESTNET', chainId: Number(net.chainId) };

      // Pin the newest block the mirror can describe, so number and time agree.
      const blockRes = await fetchImpl(`${mirror}/api/v1/blocks?limit=1&order=desc`);
      if (!blockRes.ok) throw new Error(`mirror blocks ${blockRes.status}`);
      const block = (await blockRes.json())?.blocks?.[0];
      if (!block?.number) throw new Error('mirror returned no block');

      // A stale pin cannot certify a live queue.
      const blockAt = Number(String(block.timestamp?.from ?? '0').split('.')[0]);
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (!blockAt || nowSeconds - blockAt > maxBlockAgeSeconds) {
        return { status: 'REFUSED', reason: 'BLOCK_STALE', block: block.number, blockTimestamp: block.timestamp?.from ?? null, ageSeconds: blockAt ? nowSeconds - blockAt : null };
      }

      const p = await contract.proposals(key, { blockTag: block.number });
      const queued = Boolean(p.queued);
      const used = Boolean(p.used);
      const eta = String(p.eta);

      if (used) return { status: 'REFUSED', reason: 'QUEUE_USED', block: block.number, blockTimestamp: block.timestamp?.from ?? null };
      const memoEta = parseEffectiveTime(memoEffectiveTime);
      if (memoEffectiveTime !== null && memoEffectiveTime !== undefined && memoEta === null) {
        return { status: 'REFUSED', reason: 'ETA_UNPARSEABLE', memoEffectiveTime: String(memoEffectiveTime), block: block.number };
      }
      if (memoEta !== null && memoEta !== Number(eta)) {
        return { status: 'REFUSED', reason: 'ETA_MISMATCH', memoEffectiveTime: String(memoEta), queueEta: eta, block: block.number };
      }

      return {
        status: 'OK',
        parameter: name,
        key,
        queued,
        used,
        value: String(p.value),
        eta,
        expectedValue: String(value),
        pastEta: queued && eta !== '0' && nowSeconds >= Number(eta),
        block: block.number,
        blockTimestamp: block.timestamp?.from ?? null,
      };
    },
  };
}
