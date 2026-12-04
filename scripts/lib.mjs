import { readFileSync } from 'node:fs';
import { createWalletClient, createPublicClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const KEY = readFileSync('/workspace/.secrets/bound-testnet.key', 'utf8').trim();

export const hederaTestnet = defineChain({
  id: 296,
  name: 'Hedera Testnet',
  nativeCurrency: { name: 'HBAR', symbol: 'HBAR', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.hashio.io/api'] } },
});

export const account = privateKeyToAccount(KEY.startsWith('0x') ? KEY : `0x${KEY}`);
export const pub = createPublicClient({ chain: hederaTestnet, transport: http() });
export const wallet = createWalletClient({ account, chain: hederaTestnet, transport: http() });
export const artifact = JSON.parse(readFileSync(new URL('../contracts/BoundPolicy.json', import.meta.url), 'utf8'));
