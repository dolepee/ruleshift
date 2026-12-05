# RuleShift

Protect a loan before the rules change, not after the price moves.

A lending market can make a healthy loan eligible for liquidation without a price move. RuleShift reads a governance notice, checks the corresponding queued change on Hedera, and repays only if the new threshold would put the loan at risk and the required amount fits the market's configured cap.

## Judge walkthrough

1. Open [Verify Hedera records](https://ruleshift.dolepee.com/#proof). No account, wallet, API key or test funds needed.
2. Click **Verify Hedera records**. The verifier checks the queue, the exact payment and activation on Hedera testnet.
3. Compare with the separate **HOLD** case: a proposal to change origination LTV, which applies to new loans. The recorded HOLD has no linked payment.
4. Try an independent notice in the [read-only checker](https://ruleshift.dolepee.com/analyze/). This is not a live repayment console.

| Recorded demonstration | Result |
| --- | --- |
| Both matched loans before the change | Health factor 1.043496 at a 72% threshold |
| Protected loan | 0.0338 test HBAR repaid 138.2 seconds before the 68% rule took effect; final health 1.020000 |
| Matched control | Untouched; final health 0.985524, eligible for liquidation but not liquidated |

[Queue](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xeee90425b5061537b49896180c59847cab02ec22541d1786e3db4053d49cc959) · [Payment](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4) · [Activation](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x04c9e48d5931cb2a1d13c7593540f919c12639e5cc1c266ada9ca0faa46d5f26) · [Origination proposal](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x119179b72a64797d8f2c87309326b2de1a6443d34cc98e59e12ab8ef3b7c6cec).

## HCS bonus: timestamped repayment intent

In a **separate, live Hedera testnet run**, Hedera Consensus Service timestamped RuleShift's stated intent to repay 0.0338 test HBAR **7.008 seconds before** the successful payment. The 68% threshold activated **294.955 seconds after** the payment. A later HCS message links the intent digest to the successful transaction. The original matched-loan demonstration above is a separate run.

[HCS intent · sequence 2](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/2) · [Successful repayment](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x804199da15a1ba72d70287fe510fd339d53750c256ce52fa7914ed8340d5bd0b) · [68% activation](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x37352feeabac9e9380e9ddebeb3fd55206f6c5d78f4b17888f625f7b072c3093) · [Linked HCS outcome · sequence 5](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/5).

The intent anchors the amount, borrower, rule key, threshold and ETA. It does not contain a valid debt snapshot or the exact queue transaction hash. This is **verified timestamping evidence, not a fully verified pre-payment decision**. The outcome was anchored after activation; its role is to link the settled payment, not to authorize it.

## Reproduce without keys

After installing dependencies on Node 24:

```sh
npm ci
npm test
node scripts/receipts.mjs
node scripts/agent.mjs --notice "Governance moves the liquidation threshold from 72% to 68% next Friday." --target local --fixture-model fixtures/extractions/threshold-68.json
node scripts/agent.mjs --notice "Bonzo lowers the origination LTV for new HBAR loans to 60%." --target local --fixture fixtures/governance/origination-60.json --fixture-model fixtures/extractions/origination-60.json
```

The first command installs dependencies. The tests and fixture-backed agent examples use a local in-process chain without model calls or network writes. The receipt command reads the public Hedera mirror and does not modify files unless given `--write`. Expect `VERIFIED_PARTIAL` for REPAY and `VERIFIED_PROPOSAL` for HOLD, as defined in [receipt verification](evidence/receipts/README.md).

## How the decision works

The model extracts the change from the notice. The rules check the extraction against the source text. Chain state, not the notice, determines which change is actually queued. The agent uses deterministic math and checks freshness, amount and the deployment cap. Affected loans can lead to **REPAY**, harmless changes to **HOLD**, a required amount over cap to **ESCALATE**, and a mismatch to **REFUSE**. The payable contract either records the repayment and reduces the debt together or reverts. See [the market](contracts/RuleShiftMarket.sol), [the agent](scripts/agent.mjs), and [the test matrix](evidence/matrix.md).

## Evidence limits

This is a purpose-built Hedera test market, not a production lending protocol. The recorded control uses an exported snapshot, not an independently verified archival read. The linked repayment is real and precedes activation; the historical receipt does not establish when the agent decided. HOLD verifies the distinct origination proposal and absence of a linked payment in the receipt, not the absence of all other transactions. The control was not liquidated. The cap is configured on the test market, not a separate allowance set by each borrower.
