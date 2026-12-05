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

## What the verifier actually checks (v3)

Records are fetched from Hedera mirror contract results by exact hash, and gated
before anything is parsed into evidence:

- returned `hash` equals the requested hash, so the request is never copied into
  the evidence as if it were the answer;
- `result` is `SUCCESS`;
- `to` is the market's EVM address, and every log's `contract_id` and `address`
  are the market's;
- the decoded call is the expected function (`propose`, `repay`, `activate`) and
  the expected event (`Proposed`, `Repaid`, `Activated`) is present.

Then, per receipt:

- digest integrity, explicitly labelled as integrity and not authentication;
- the notice hash;
- contract id and network against the configured market;
- proposal record: calldata key, value and ETA, and the `Proposed` log's key,
  value and ETA, all equal to the receipt's queue;
- payment record: calldata decoding to borrower, proposal key, expected debt,
  expected value and expected ETA, all matching the receipt and the loan; the
  `Repaid` log matching borrower and amount; the record's `amount` equal to the
  receipt's outcome amount; and `debtBefore - amount` equal to the displayed
  `debtAfter`;
- activation record: calldata key, indexed log key and log value equal to the
  queue;
- order: strict decimal consensus timestamps, proposal < payment < activation,
  compared as integers; an absent or malformed stamp is a rejection;
- the receipt's `outcome.txHash` must be the checked payment record, not any
  other transaction;
- matched control recomputed from numbers, not asserted: identical loans before,
  required repayment equal to amount paid, control below 1.0, protected at or
  above 1.0.

Status is honest about provenance. `VERIFIED` requires the control's numbers to
come from a historical chain read. While they come from the published export the
result is `VERIFIED_PARTIAL`, with a note saying so. Archival reads are not
available on the public endpoints; the label carries that instead of pretending.

## HOLD

HOLD is checked against the fixed origination key, the reason
`ORIGINATION_ONLY_CHANGE` and an amount of zero; a HOLD naming anything else is
rejected. It verifies that a `Proposed` record exists from this market for that
key, value and ETA, and that the receipt carries no linked payment. It does not
verify when the decision was made, that the agent read that state, that no other
actor sent a transaction, or that the queue was never executed later.

## Limits of any retrospective receipt

Anchoring yesterday's cases is retrospective. It shows the evidence has not been
altered since anchoring; it does not show the decision was logged before the
payment. Only a timestamped intent written before the repayment, followed by a
linked outcome, can make that claim.
