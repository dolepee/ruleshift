# Decision receipts

A receipt is a claim about what the agent saw and decided. It is not a permission:
nothing in this format can authorise a payment, and building or anchoring one never
sends a transfer.

## REPAY

Bound to the exact queue (proposal key, value, ETA at observation), the loan
(borrower, collateral, debt before), the amount, the decision reason, and the
successful Hedera transaction. Verification is read-only and checks:

- the digest, so any edited field is rejected;
- the notice hash against the notice text inside the receipt;
- the contract and network against the configured market;
- the transaction: success, sent to the market, with a `Repaid` event whose
  borrower and amount match;
- `consumed(borrower, proposal)` equal to the amount, so cross-run mixing fails;
- the debt after equalling the outcome, and no wording that claims authority.

When the market has cleared the proposal after execution, the live tuple is gone.
The receipt then says so in its notes and is bound through the payment instead.
That is exactly why a decision intent anchored before payment is stronger than a
receipt written afterwards.

## HOLD

Bound to the actual origination queue (key, value, ETA), the loan, and the reason
`ORIGINATION_ONLY_CHANGE`. It records no transaction.

What it proves: the notice and queue read at a stated block, the decision and its
reason, and that no payment hash is attached to this decision.

What it cannot prove: that no other actor sent a transaction, that the queue was
never executed later, or that the agent did not decide differently elsewhere. A
HOLD receipt is evidence of inaction at a moment, not proof of universal inaction.

## What the verifier actually checks (v2)

- digest integrity, explicitly labelled as integrity and not authentication;
- the notice hash;
- contract and network against the configured market;
- the governance record: for REPAY the queue tuple is certified by the contract's
  own guard, because `repay` reverts unless the stored proposal value and ETA match
  exactly, so a successful payment certifies the tuple it names; for HOLD the live
  unused tuple is read from the market;
- the payment transaction: success, sent to the exact market, calldata decoding to
  (borrower, proposal key, expected debt, expected value, expected ETA) all matching
  the receipt and the loan;
- value in the right unit: tinybars x 1e10 equals the transaction value;
- the `Repaid` event from the same transaction, matching borrower and amount;
- the `Activated` record, with consensus order payment before activation;
- recomputed arithmetic: required repayment equals amount paid, protected loan at
  or above 1.0, control loan below 1.0, and the protected counterfactual identical
  to the control, so the payment is the only difference;
- fail-closed on any missing evidence.

Not independently verifiable from public data today: the exact `Proposed` log for
the queue the payment consumed, because the public RPC caps `eth_getLogs` ranges
and the mirror node does not expose the call data. The guard argument above
covers it, and is labelled as such.

## Limits of any retrospective receipt

Anchoring yesterday's cases is retrospective. It shows the evidence has not been
altered since anchoring; it does not show the decision was logged before the
payment. Only a timestamped intent written before the repayment, followed by a
linked outcome, can make that claim.
