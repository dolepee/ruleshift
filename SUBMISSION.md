# RuleShift | ETHGlobal Agentic Markets

**Track:** Hedera Smartest DeFi Agent

**One line:** Protect a DeFi loan before the rules change, even if the price never moves.

## What a borrower does

Open the [live borrower preview](https://ruleshift-analyze-preview.qdworld001.workers.dev/analyze/) and paste a public governance notice. RuleShift checks whether the proposed change is actually queued on its Hedera test market and explains the decision. The browser is read only. The separate execution agent compares an affected loan with the new threshold. In the verified repayment, the designated agent signed and paid from its funded testnet wallet, within the market spending cap. The borrower did not connect a wallet or sign the payment. An origination-only change leads to HOLD; an amount over cap calls for human review; mismatched or unqueued changes are refused.

**Model and chain evidence:** In the signed-out live preview, Luna quoted the notice and identified a proposed 68% liquidation threshold. Hedera showed 69% queued, so RuleShift returned REFUSE without sending a transaction. The live borrower preview offers model analysis within a shared allowance. The main site’s browser checker uses deterministic rules. The comparison preview shows hypothetical repayment or collateral top up, not execution.

## What happened to the loan

On our own Hedera test market, two identical loans started at health factor 1.043496. RuleShift repaid 3,380,000 tinybars (0.0338 test HBAR), 138.2 seconds before a liquidation threshold cut from 72% to 68% took effect. After activation the protected loan was healthy at 1.020000. The matched untouched loan was eligible for liquidation at 0.985524 but was not liquidated. A separate proposal for 60% origination LTV yielded a recorded HOLD with no linked repayment.

Open [Evidence](https://ruleshift.dolepee.com/evidence/) without signing in or connecting a wallet. It independently checks both runs. The matched-loan verifier checks the [queued change](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xeee90425b5061537b49896180c59847cab02ec22541d1786e3db4053d49cc959), [payment](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xbad4d17bb425905f6ad3a0eb16e792c54c2cba521019809731cf445060556df4), [activation](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x04c9e48d5931cb2a1d13c7593540f919c12639e5cc1c266ada9ca0faa46d5f26) and [separate origination proposal](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x119179b72a64797d8f2c87309326b2de1a6443d34cc98e59e12ab8ef3b7c6cec) against Hedera.

## Hedera Consensus Service

In a separate testnet run, [HCS sequence 6](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/6) recorded the intent to repay **4,942,971 tinybars (0.04942971 test HBAR)** 8.4 seconds before the [successful transfer](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0x0db1d88db5410874af680a446a94c24b7923c63d1c1447bdbad1343985a0956e). [HCS sequence 7](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11743470/messages/7) links that intent digest to the settlement. The intent names the [queue transaction](https://testnet.mirrornode.hedera.com/api/v1/contracts/results/0xd8a4dee2ae6579b455805bc945ca802e448598e97dc99c774a96f0a6136ad832), the 1.00000000 test HBAR starting debt, the market, the borrower and the cap. The outcome records the remaining debt of 0.95057029 test HBAR. The threshold change activated 926 seconds after the payment and 57 seconds after its ETA.

In two further live attempts, a setup proposal that raised the threshold led to HOLD, and an ambiguous "LTV" notice led to REFUSE. The agent sent neither an HCS message nor a repayment in either attempt. The setup proposal was a separate transaction.

## Governance watcher and spending cap

The read-only watcher polls Hedera for proposal and activation events. The live test read existing chain history; detecting a newly arriving event was tested separately offline. The watcher does not execute payments. When the agent cannot meet the target within the verified remaining cap, it reports the exact shortfall and projected health, requests human review, and sends nothing.

## Why the guard matters

The repayment and resulting debt decrease happen together. The operation is tied to the queued rule, the expected debt and the test market's cap. The market reverts rather than accepting a payment that fails its guards.

## Evidence limits

RuleShift uses a purpose-built Hedera test market, not a production lending integration. The matched control uses a recorded snapshot, not an independent archival read. The historical receipts prove repayment timing relative to activation, not when the agent formed its decision. HOLD reports no linked repayment, not absence of all transactions. The HCS receipt proves the amount, the queue it names, the debt snapshot and the ordering; it does not prove that the decision itself was correct.

**Stack:** Solidity on Hedera EVM, Node.js, ethers and viem. The application includes local fixture-backed tests and a read-only browser verifier.
