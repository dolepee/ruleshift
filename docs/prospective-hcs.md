# Prospective HCS intent and linked outcome

Status: offline implementation, deterministic tests, no testnet writes yet.

## Flow

1. **Intent** — canonical, versioned, sealed. Binds network, topic id, submitter,
   market, contract id, borrower, the queued rule (key, value, ETA), the exact
   amount in tinybars, the cap, the decision reason and target health, the notice
   hash, the creation time and a nonce. Written to the topic before any payment.
2. **Guard re-read** — after the intent's consensus timestamp is known, every guard
   is read again: position debt, queue value and ETA, unused flag, debt snapshot
   age, cumulative cap. Any change aborts the flow. No payment follows.
3. **Payment** — exactly one call, for the amount the intent names. A failure here
   stops everything; there is no compensating transfer.
4. **Outcome** — sealed, referring to the intent digest and to the real successful
   transaction. Verified link: intent digest, transaction hash, amount equals the
   intent amount, repaid borrower and amount equal the intent, debt after follows
   from the amount.
5. **Order** — strict decimal consensus timestamps: queued change < intent <
   repayment < activation. Missing or out-of-order stamps are rejected.

## Failure rules

- HCS intent failure: no payment. Tested.
- Stale or changed state after the intent: no payment. Tested.
- Outcome anchor failure: the payment stands, the outcome is marked unanchored and
  the note says it must be re-anchored, never re-paid. Tested — the pay adapter is
  called exactly once.
- An activation earlier than the repayment: order violation. Tested.

## Cost estimate for one live run

- HCS topic creation: roughly 0.05–0.1 HBAR depending on the current fee schedule.
- Two consensus messages: fractions of a tinybar each, effectively negligible.
- One repayment on the existing market: 0.0338 HBAR plus about 0.15 HBAR of gas.
- Refresh the debt snapshot and queue a fresh proposal: about 0.1 HBAR of gas.

Expected total under 0.6 HBAR. Recommended ceiling for the authorisation: 1 HBAR.

## Execution and proof are separate

Execution (`src/prospective.mjs`) writes the intent, re-reads guards, pays once and
persists the hash before waiting. Proof (`src/proof.mjs`) is built from mirror
records only: the intent bytes on the trusted topic with the trusted payer, the
repayment record's own calldata and `Repaid` log, the outcome bytes linked to the
intent digest, and strict order across queue, intent, repayment, outcome and
activation.

Uncertain sends are `UNKNOWN_SEND` and are reconciled from the mirror, never
resent. A payment whose record cannot be proven is `PAID_BUT_UNPROVEN`, which says
the money moved.

## Read-only check that runs today

`node scripts/proof-check.mjs [txHash]` proves the recorded repayment from the
mirror with no key and no write. Current output: `PROVEN`, at
1796392958.744448897, amount 3,380,000.

## Live run blockers

1. An HCS topic in the payer's account, and its topic id.
2. Operator key for the payer, used only to submit messages and to pay; the owner
   holds it, and it never enters the repository or a browser.
3. An agreed HBAR cap (1 HBAR suggested) before any write.
4. A fresh queued proposal and a funded borrower: the recorded market's cumulative
   cap for that borrower is already spent, so the run needs a new proposal and a
   borrower with an unspent cap.
