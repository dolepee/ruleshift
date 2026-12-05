// The EVM side of a repayment: one chain, one market, one signer, one call.
//
// A signer is not a contract. The previous runner called `signer.repay(...)`,
// which cannot work: a Wallet has no contract methods. Here the market is an
// ethers.Contract connected to the signer, so the call that runs is exactly
// `repay` on the declared market address.
//
// The chain id is read from the RPC endpoint BEFORE a signer is constructed or
// used. Hedera testnet is 296; anything else is refused, with no mainnet branch.

import { ethers } from 'ethers';

export const HEDERA_TESTNET_EVM_CHAIN_ID = 296n;
export const WEI_PER_TINYBAR = 10n ** 10n;

/** Refuse any RPC endpoint that is not the expected chain. */
export async function assertEvmChain(provider, expectedChainId = HEDERA_TESTNET_EVM_CHAIN_ID) {
  if (!provider || typeof provider.getNetwork !== 'function') {
    throw new Error('an explicit EVM provider is required before signing');
  }
  const network = await provider.getNetwork();
  if (network?.chainId === undefined || network?.chainId === null) {
    throw new Error('the RPC endpoint did not report a chain id');
  }
  const chainId = BigInt(network.chainId);
  if (chainId !== BigInt(expectedChainId)) {
    throw new Error(`refusing EVM chain ${chainId}; this runner is Hedera testnet (${expectedChainId}) only`);
  }
  return chainId;
}

const normaliseKey = (key) => (String(key).startsWith('0x') ? String(key) : `0x${key}`);

/**
 * Connect a testnet signer to the exact market contract.
 *
 * Everything the call will spend is bounded here: the value comes from the
 * anchored amount and the cap, and gas is capped by the caller's explicit
 * limits. A rejected pre-condition throws before any transaction is built.
 */
export async function connectRepay({
  provider, privateKey, contractEvm, abi,
  expectedChainId = HEDERA_TESTNET_EVM_CHAIN_ID,
}) {
  if (!privateKey) throw new Error('a signer key is required');
  if (!ethers.isAddress(contractEvm)) throw new Error(`invalid market address ${contractEvm}`);
  if (!Array.isArray(abi) || abi.length === 0) throw new Error('the market ABI is required');

  // Chain first: no signer exists until the endpoint is proven to be testnet.
  const chainId = await assertEvmChain(provider, expectedChainId);

  const wallet = new ethers.Wallet(normaliseKey(privateKey), provider);
  const market = new ethers.Contract(contractEvm, abi, wallet);
  const address = await wallet.getAddress();
  const marketAddress = ethers.getAddress(contractEvm);

  return {
    address,
    chainId,
    contractEvm: marketAddress,

    /**
     * Exactly one `repay` call on this market. Returns the transaction hash as
     * soon as the node accepts it; a throw after broadcast is an uncertain send
     * and the caller must reconcile, never retry.
     */
    async repay({
      borrower, key, expectedDebt, expectedValue, expectedEta,
      amountTinybars, capTinybars, gasLimit = 400_000n, maxFeePerGas,
    }) {
      if (!ethers.isAddress(borrower)) throw new Error(`invalid borrower ${borrower}`);
      if (!/^0x[0-9a-fA-F]{64}$/.test(normaliseKey(key))) throw new Error(`invalid proposal key ${key}`);
      if (expectedDebt === undefined || expectedDebt === null) throw new Error('expected debt is required');
      if (expectedValue === undefined || expectedValue === null) throw new Error('expected queue value is required');
      if (expectedEta === undefined || expectedEta === null) throw new Error('expected ETA is required');

      const amount = BigInt(amountTinybars);
      if (amount <= 0n) throw new Error('the repayment must be a positive number of tinybars');
      if (capTinybars !== undefined && capTinybars !== null && amount > BigInt(capTinybars)) {
        throw new Error('refusing to pay above the anchored cap');
      }

      const value = amount * WEI_PER_TINYBAR;
      const overrides = { value, gasLimit: BigInt(gasLimit) };
      if (maxFeePerGas !== undefined && maxFeePerGas !== null) overrides.maxFeePerGas = BigInt(maxFeePerGas);

      const tx = await market.repay(
        borrower, normaliseKey(key), BigInt(expectedDebt), BigInt(expectedValue), BigInt(expectedEta), overrides,
      );
      if (!tx?.hash) throw new Error('the node accepted no transaction hash; treat this as an uncertain send');
      return { hash: tx.hash, to: marketAddress, value, amountTinybars: amount };
    },
  };
}
