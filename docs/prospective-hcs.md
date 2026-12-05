# Prospective HCS intent and linked outcome

Status: offline implementation, deterministic tests, no testnet writes yet.

## Flow

1. **Intent** — canonical, versioned, sealed. Binds network, topic id, submitter,
   market, contract id and its EVM address, borrower, the queued rule (key, value,
   ETA), the expected debt, the exact amount in tinybars, the cap, the decision
   reason and target health, the notice hash, the creation time and a nonce.
   Written to the topic before any payment. Every expectation used after the send
   is read back out of this anchored message, never from the caller's object.
2. **Guard re-read** — after the intent's consensus timestamp is known, every guard
   is read again: exact proposal key, queue value and ETA, queued and unused flags,
   position debt, a finite non-negative debt-snapshot age of at most 900 seconds,
   and a remaining cap that covers the exact repayment. Each is a positive
   statement: a missing field, an `undefined` unused flag or an absent cap refuses
   the run. Any change aborts the flow and no payment follows.
3. **Payment** — exactly one call, for the amount the intent names. A failure here
   stops everything; there is no compensating transfer.
4. **Outcome** — sealed, referring to the intent digest and to the real successful
   transaction. Verified link: intent digest, transaction hash, amount equals the
   intent amount, repaid borrower and amount equal the intent, debt after follows
   from the amount.
5. **Order** — strict decimal consensus timestamps: queued change < intent <
   repayment < activation, and repayment < outcome. Outcome after activation is not
   required. Missing or out-of-order stamps are rejected. `VERIFIED` is impossible
   unless the activation record itself passes every check.

## Failure rules

- HCS intent failure: no payment. Tested.
- A submitted intent that cannot be read back, or whose payer, topic or bytes do
  not match: no payment. Tested.
- Stale or changed state after the intent: no payment. Tested, including a missing
  remaining cap, an undefined unused flag, a non-finite or negative age, and a cap
  below the exact repayment.
- Outcome anchor failure: the payment stands, the outcome is marked unanchored and
  the note says it must be re-anchored, never re-paid. Tested — the pay adapter is
  called exactly once.
- A storage failure after the send returns `PAID_BUT_UNPROVEN` with the known hash
  and instructions to reconcile from the mirror, never resend. Tested.
- An unreadable repayment or activation after the send keeps the hash and never
  resends. Tested.
- An activation earlier than the repayment, or an activation whose key, value or
  emitter differs from the anchored rule: order violation or unproven, never
  `VERIFIED`. Tested.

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

## Strict record parsing

Both the runner and the read-only check decode the mirror result itself, through
`src/records.mjs`. A record is accepted only when the mirror supplies its exact
hash, `SUCCESS` result, target and contract id, a decodable `repay` call, the
exact decoded arguments, a positive amount, exactly one `Repaid` log with its own
emitter and matching amount, and the debt arithmetic that follows from those
fields. Nothing is defaulted and nothing is derived from the claim it checks: an
earlier version computed `value` from `amount` and checked it against itself, and
that check is gone.

`node scripts/proof-check.mjs [txHash]` proves the recorded repayment from the
mirror with no key and no write. It prints `PROVEN` only when every check passes
and exits non-zero for a missing, unindexed or rejected record. This proves the
repayment only; it does not prove an intent, an outcome, an activation or their
order. Current output: `PROVEN`, at 1796392958.744448897, amount 3,380,000.

## One runner

`node scripts/prospective-run.mjs` is the only path that wires the adapters:
notice (or a `--decision` fixture) → deterministic decision → intent → topic read
→ guard re-read → at most one payment → mirror proof → activation.

- It is read-only by default. `--send` is the only way to write.
- `--send` builds `Client.forTestnet()` explicitly, refuses any other ledger id,
  requires the operator account to be exactly the declared `--payer`, requires the
  signer to be the market's `agent`, and applies explicit `Hbar` transaction and
  query fee ceilings from `--max-fee-hbar`.
- Read-only calls retry with bounded backoff; a send is never retried.
- The payment returns its hash before the receipt is awaited, and the hash is
  fsynced to `evidence/prospective-store.jsonl` before any further read.

Dry run against the recorded market (testnet, read-only):

```
node scripts/prospective-run.mjs --decision tmp/decision.json \
  --topic 0.0.999001 --payer 0.0.11726386
```

It prints the intent it would write and every guard that blocks the run. On the
current chain state it reports `DRY_RUN_BLOCKED`: the recorded proposal is already
activated, the debt snapshot is far past 900 seconds, and the remaining cap is
1,620,000 tinybars, below the 3,380,000 repayment. That is the honest state, not a
bug.

## Live run blockers

1. An HCS topic in the payer's account, and its topic id.
2. Operator key for the payer, used only to submit messages and to pay; the owner
   holds it, and it never enters the repository or a browser.
3. An agreed HBAR cap (1 HBAR suggested) before any write.
4. A fresh queued proposal and a funded borrower: the recorded market's cumulative
   cap for that borrower is already spent, so the run needs a new proposal and a
   borrower with an unspent cap.
