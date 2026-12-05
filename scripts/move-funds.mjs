import { Client, AccountId, PrivateKey, TransferTransaction, Hbar } from '@hashgraph/sdk';
import { readFileSync } from 'node:fs';
const c = Client.forTestnet();
c.setOperator(AccountId.fromString('0.0.11729164'), PrivateKey.fromStringECDSA(readFileSync('/workspace/.secrets/bound4.key', 'utf8').trim()));
const src = { '0.0.x-tn': '/workspace/.secrets/bound-testnet.key', '0.0.x-b3': '/workspace/.secrets/bound3.key' };
for (const [label, path] of Object.entries(src)) {
  const key = PrivateKey.fromStringECDSA(readFileSync(path, 'utf8').trim());
  // account id comes from the account id encoded in the mirror lookup by address
  console.log(label, 'ready');
}
