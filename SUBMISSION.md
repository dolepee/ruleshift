# RuleShift | ETHGlobal Agentic Markets

**Track:** Hedera Smartest DeFi Agent

**One line:** Protect a DeFi loan before the rules change, even if the price never moves.

## What it does

RuleShift reads a governance notice, checks that the exact change is queued on Hedera, and calculates how much debt to repay to reach a target health factor. The model extracts the proposed change. Deterministic rules check the extraction and the live market provides the source of truth. An affected loan can produce REPAY within the test market's configured cap. An origination-only change produces HOLD. An amount above cap escalates to a human and an unqueued or mismatched notice is refused.

## What to verify

On our own Hedera test market, two identical loans started at health factor 1.043496. RuleShift repaid 3,380,000 tinybars (0.0338 test HBAR), 138.2 seconds before a liquidation threshold cut from 72% to 68% took effect. After activation the protected loan was healthy at 1.020000. The matched untouched loan was eligible for liquidation at 0.985524 but was not liquidated. A separate proposal for 60% origination LTV yielded a recorded HOLD with no linked repayment.

Open [Verify Hedera records](https://ruleshift.dolepee.com/#proof) without signing in or connecting a wallet. The historical verifier checks the [queued change](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xeee90425b5061537b49896180c59847cab02ec22541d1786e3db4053d49cc959), [payment](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4), [activation](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x04c9e48d5931cb2a1d13c7593540f919c12639e5cc1c266ada9ca0faa46d5f26) and [separate origination proposal](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x119179b72a64797d8f2c87309326b2de1a6443d34cc98e59e12ab8ef3b7c6cec) against Hedera.

## Hedera Consensus Service

In a separate testnet run, [HCS sequence 2](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/2) timestamped a planned 0.0338 test HBAR repayment 7.008 seconds before the [successful transfer](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x804199da15a1ba72d70287fe510fd339d53750c256ce52fa7914ed8340d5bd0b). [HCS sequence 5](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/5) links the intent digest to that settlement. This proves the amount was recorded before payment; the intent did not include a valid debt snapshot or the exact queue transaction hash, so it does not verify the full decision.

## Why the guard matters

The repayment and resulting debt decrease happen together. The operation is tied to the queued rule, the expected debt and the test market's cap. The market reverts rather than accepting a payment that fails its guards.

## Evidence limits

RuleShift uses a purpose-built Hedera test market, not a production lending integration. The matched control uses a recorded snapshot, not an independent archival read. The historical receipts prove repayment timing relative to activation, not when the agent formed its decision. HOLD reports no linked repayment, not absence of all transactions. The separate HCS receipt is evidence of timing and linkage only.

**Stack:** Solidity on Hedera EVM, Node.js, ethers and viem. The application includes local fixture-backed tests and a read-only browser verifier.
