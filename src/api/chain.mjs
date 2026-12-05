// Pinned-block queue read for the analyzer. Read-only: a provider, a contract
// and the mirror for the block's consensus time. No signer, no transaction.

import { ethers } from 'ethers';

export const PARAMETER_KEYS = {
  liquidationThresholdBps: 'liquidationThresholdBps',
  originationLtv: 'originationLtv',
  borrowCap: 'borrowCap',
};

export function createChainReader({ provider, market, abi, mirror = 'https://testnet.mirrornode.hedera.com', fetchImpl = fetch }) {
  const iface = new ethers.Interface(abi);
  const contract = new ethers.Contract(market, abi, provider);

  return {
    async read({ parameter, value }) {
      const name = PARAMETER_KEYS[parameter];
      if (!name) throw new Error(`unsupported parameter: ${parameter}`);
      const key = ethers.keccak256(ethers.toUtf8Bytes(name));

      // Pin the newest block the mirror can describe, so number and time agree.
      const blockRes = await fetchImpl(`${mirror}/api/v1/blocks?limit=1&order=desc`);
      if (!blockRes.ok) throw new Error(`mirror blocks ${blockRes.status}`);
      const block = (await blockRes.json())?.blocks?.[0];
      if (!block?.number) throw new Error('mirror returned no block');

      const p = await contract.proposals(key, { blockTag: block.number });
      const queued = Boolean(p.queued);
      return {
        parameter: name,
        key,
        queued,
        value: String(p.value),
        eta: String(p.eta),
        expectedValue: String(value),
        block: block.number,
        blockTimestamp: block.timestamp?.from ?? null,
      };
    },
  };
}
