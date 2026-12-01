# Hushbook threat model

Hushbook is a private order book sidechain. Traders seal orders with ML-KEM-1024 and post them to a based inbox
on QoreChain. An operator matches them with a deterministic engine and publishes ML-DSA-87 signed batches.
Watchtowers replay every batch. This document covers what that protects, against whom, how, and where it stops.

- Network: QoreChain testnet `qorechain-diana` only.
- Evidence: offline tests in `engine/tests/` and `app/test/`, and real transactions in
  [docs/TESTNET.md](docs/TESTNET.md).

## 1. Assets

| Asset | Property we want |
|---|---|
| Pending orders (side, price, size) | **Confidential** until they trade, including against a future quantum computer |
| The order in which orders arrive | **Integrity**: nobody reorders, inserts ahead of, or drops an order |
| Trader balances and positions in the venue | **Integrity**: they change only through valid deposits, fills, cancels, resolution and withdrawals |
| Batch history (state and fills roots) | **Authenticity**: only the operator can publish a batch, and anyone can check it |
| Withdrawals | **Integrity**: paid once, to the right address, for the right amount |
| Settlement receipts | **Unforgeable**: a receipt verifies only if the chain agrees with every field |

## 2. Actors and trust

| Actor | Trusted for | Not trusted for |
|---|---|---|
| QoreChain validators | ordering and committing inbox posts; running qledger-v1 withdrawals | reading orders (they hold no member key) |
| Operator | liveness: it must keep matching | **correct matching**; the watchtower checks every batch |
| Watchtower | being an envelope member (it can read orders) | anything else: its alerts are signed and replayable by any other member |
| Traders | their own orders | other traders' orders |
| Host rollup submitters (`setoff-1`: its creator, or any bonded account, the Hushbook operator included) | posting host batches | correct host state: `hushbook host` re-executes host batches and checks their roots, and a wrong one forfeits the submitter's bond |
| Host rollup creator | anchoring host batches (only the creator's ML-DSA-87 key can) | anything else: an anchor only commits a state root the replay already checks |
| A public REST or RPC node | availability | integrity: every inbox entry is checked against the chain's inbox accumulator; a failed broadcast is looked up by account sequence before it is resent |

## 3. Attacker capabilities considered

- **Network observer:** sees every transaction, every post's bytes, sizes, posters and timing.
- **Q-Day attacker:** has a quantum computer, so it breaks secp256k1 and ECDH, and can recover a classical
  private key from a public key.
- **Malicious operator:** controls matching and the venue key, and can publish any batch.
- **Malicious trader:** can post anything to the inbox, including copies of other people's posts.
- **Malicious or broken node:** can return wrong, missing or reordered data, slowly or not at all.

## 4. Threats and mitigations

| # | Threat | Mitigation | Where |
|---|---|---|---|
| T1 | An observer reads pending orders | Orders are ML-KEM-1024 + AES-256-GCM envelopes to the members' on-chain KEM keys. The public sees ciphertext. | `wire.ts` `seal`, test "an outsider derives none" |
| T2 | **Harvest now, decrypt later** | Key exchange is ML-KEM-1024 (FIPS 203), not ECDH. Recording ciphertext today gives a future quantum computer nothing. | `wire.ts`, RDK envelopes |
| T3 | Ciphertext length leaks the order (size, side, order versus cancel) | Every sealed plaintext is padded to a multiple of 256 bytes. Orders, cancels and withdrawals seal to identical lengths. | `wire.ts` `pad`, test "same length whatever their contents" |
| T4 | The operator reorders or front-runs | The inbox is **based**: QoreChain fixes the order of posts, and the engine applies events strictly in inbox sequence. A different order gives a different root. | `inbox.ts`, `engine` `apply` |
| T5 | The operator mis-matches, skims or invents fills | The watchtower re-runs the same engine on the same inbox range. A root mismatch produces an **ML-DSA-87 signed fraud alert on chain** naming the first differing fill. | `watchtower.ts`, test "a skimming operator is caught" |
| T6 | Someone trades with another trader's money | The trader is the **chain-authenticated poster** of the sealed post (a hybrid secp256k1 + ML-DSA-87 transaction). A copied ciphertext reposted by someone else acts on the copier's account, not the victim's. | `inbox.ts` `toEvents` |
| T7 | A **Q-Day attacker** recovers a trader's classical key | QoreChain requires an ML-DSA-87 signature next to secp256k1 on every native transaction, so the classical key alone can't post orders, deposits or withdrawals. | QoreChain hybrid signing |
| T8 | A forged batch header, alert or genesis | Signed with ML-DSA-87 using **domain-separated contexts** (`hushbook/v1/header`, `/alert`, `/genesis`). Verifiers use the key the chain registered for the poster, never one inside the post. A header signature is not valid as an alert. | `wire.ts`, test "signed headers verify only…" |
| T9 | A batch skips or repeats inbox entries | Each header names its range (`from`, `to`) and `prevStateRoot`. The watchtower requires `from` to equal the last verified `to`, consecutive `n`, and a matching previous root. The engine refuses any sequence at or below the last one applied. | `watchtower.ts`, engine test "rejects … replays" |
| T10 | A node hides, reorders or forges inbox entries | Entries are read through the RDK's `fetchQledgerEntries`, which checks them against the chain's inbox accumulator. Reads fail over between two independent nodes. | `inbox.ts`, `net.ts` |
| T11 | Money is created or destroyed by a bug | The engine conserves value: free + locked + pool always equals deposits minus withdrawals. A complete set always locks exactly 1 QOR. | engine tests "conserve money", `total_held` |
| T12 | Overflow or malformed input crashes or corrupts the engine | Checked arithmetic on balances; prices limited to 1–99 and sizes to 1–1,000,000; malformed intents are rejected, not applied. | `engine/src/lib.rs`, `inbox.ts` |
| T13 | **Non-determinism** makes honest parties disagree | Ordered maps only, integers only (no floats, time or randomness); roots are SHA-256 Merkle trees over a fixed leaf order. | engine test "roots are deterministic" |
| T14 | A withdrawal is paid twice | Venue withdrawals are qledger-v1 transactions with a strictly increasing nonce. QoreChain pays a withdrawal index once and refuses a repeat. | `operator.ts`, `host.ts` `claim` |
| T15 | A forged or replayed settlement receipt | Verification re-reads the chain: the host anchor and its ML-DSA-87 signature, inbox inclusion, the poster, the SHA-256 of the exact header bytes, the operator's registered key, and that no fraud alert exists. The chain id is bound, so a receipt can't move to another chain. One changed hex digit fails it. | `receipt.ts`, `hushbook verify` |
| T16 | A large post makes the host batch unprovable | Every Hushbook post is kept under the 6 KiB qledger-v1 fraud-proof limit. | `wire.ts` `MAX_POST`, test "under the post limit" |
| T17 | Key theft from the machine | Keys sit in `~/.config/hushbook` with mode 0600 and are never printed or committed. `.gitignore` blocks key and state file names, and the history is scanned with gitleaks. | `keys.ts`, `SECURITY.md` |
| T18 | A **wrong host batch** submitted by a bonded submitter (the Hushbook operator included) to steal from the venue or forge a withdrawal | qledger-v1 batches are fraud-provable: any account can challenge within the 1-hour window and the chain re-executes the batch. An upheld challenge rejects it and every later batch, and slashes the submitter's bond (min 1,000 QOR; half burned, half to the challenger). The watchtower's host replay recomputes every host root, so it sees the batch to challenge. The operator builds its batches from that same verified replay and refuses to build on a mismatch. | `host.ts` `replayHost`, `hostSubmit`; [TESTNET.md](docs/TESTNET.md) run 2 |
| T19 | A **flaky node** turns one order or withdrawal into two (resent after an error although it landed) | Before sending, note the account's sequence. On a network error, look the transaction up by that sequence (`tx.acc_seq`); resend through the other RPC node only while the sequence is still unused. Cosmos sequences let only one transaction take a slot, so the two can never both land. | `post.ts` `sendSafely`, tests in `robust.test.ts` |

## 5. Security Q&A

**Can the operator see my order?**
Yes. The operator and the watchtowers are envelope members, because they have to match and check. Privacy is
from the public, other traders and validators, the same model as a dark pool. Removing operator visibility
needs matching inside a zk circuit or MPC; see section 6.

**Can a validator or block builder front-run me?**
Not on content: they see only ciphertext of a fixed length. They do see that an account posted something, and
when.

**What exactly does the public learn?**
That an address posted a sealed message to market `hb-1`, at what height, and a fixed-size ciphertext.
Deposits and withdrawals on the host ledger are public (amounts and addresses), just as dark pool settlement is
reported. Fills and positions are not public.

**What if the operator cheats?**
Every batch commits to a state root and a fills root over a fixed inbox range. Any watchtower re-runs the same
deterministic engine; a different root triggers a signed fraud alert on chain that names the fill. In our test,
an operator that skims 0.02 QOR per share is caught in the first batch.

**Can the operator just censor my order?**
Not silently. The order is in the chain's inbox with a sequence number, and the next batch has to cover that
range. If the operator leaves it out, the replay root differs and the watchtower raises an alert. The operator
can stop producing batches altogether; that is a liveness failure, visible to everyone.

**What if the watchtower is malicious or offline?**
A false alert is harmless to verify: anyone holding a member key re-runs the engine and sees the operator's root
was right, and the alert itself is signed, so the false accuser is identifiable. An offline watchtower is a
liveness risk; running several watchtowers fixes it (up to 32 envelope members).

**What does a quantum attacker get on Q-Day?**
Recorded orders stay sealed (ML-KEM-1024). Headers, alerts and genesis stay unforgeable (ML-DSA-87). Venue
withdrawals are ML-DSA-44 qledger transactions. Recovering a trader's secp256k1 key isn't enough to act as them,
because QoreChain demands the ML-DSA-87 half of every hybrid transaction.

**What if a member's ML-KEM key leaks?**
Everything ever sealed to that member can be read; confidentiality depends on every member. Rotate by
registering a new KEM key and starting a new market with new members. Old ciphertext stays exposed.

**Can a receipt be faked?**
No. `verify` doesn't trust the file. It re-reads the chain and checks the host batch anchor, the ML-DSA-87
signature, inbox inclusion, the poster, the hash of the exact header bytes and the operator's registered key,
then scans for fraud alerts. One changed hex digit makes it invalid.

**What if the host batch that settled my withdrawal isn't anchored?**
Only the host's creator can anchor. A batch submitted by anyone else (the Hushbook operator's own, for
example) still finalizes and pays withdrawals, because finality comes from the challenge window, not the anchor.
A receipt for a header in such a batch names the first anchored host batch at or after it (`consumedBy` and
`hostBatch`). Based batches consume the inbox strictly in order and finalize in order, so that anchor commits to
the earlier batch too; `verify` checks both batches on chain.

**Can the operator settle host batches itself, and is that safe?**
Yes: the host is based, so any account with a submitter bond may submit its next batch. It is no more trusted
than any other submitter. Its batch is re-executable by anyone, challengeable for an hour, and a wrong one costs
the bond (T18).

**Why not enforce the matching on chain?**
QoreChain re-executes only qledger-v1 transfers in a fraud proof, so the chain can't run an order book. Matching
is therefore watchtower-verified, not chain-enforced. That is stated plainly, and section 6 gives the upgrade.

**How do you know the engine is deterministic?**
It uses ordered maps, integer arithmetic and no time or randomness, and roots are Merkle trees over a fixed leaf
order. Tests check identical roots across runs and after a JSON round trip. On testnet the operator and the
watchtower, running as separate processes, reached the same root.

## 6. Known limits

- **Matching is checked by watchtowers, not enforced by the chain.** A fraud alert is public and signed but
  does not slash anyone. Upgrade path: a zk (Groth16) private rollup with `privacy: "encapsulated"` that
  proves the matching.
- **Members see every order.** Privacy holds against the public, other traders and validators, not against the
  operator and watchtowers.
- **Settlement metadata is public:** host deposits and withdrawals (addresses and amounts), and who posted when.
- **The operator is custodial** between deposit and withdrawal. It holds the venue key and could refuse to pay
  out. Fraud alerts and receipts make that provable, not impossible.
- **Host liveness no longer depends on the host's creator:** the operator can bond and submit host batches
  itself (`host-bond`, `host-submit`), as it did on testnet. Receipts still need the creator's anchor on some
  later host batch. If the host stops altogether, Hushbook can move to another based rollup with
  `HUSHBOOK_HOST`.
- **The submitter bond is the only stake.** A fraud alert on a Hushbook batch is still not slashable; only a
  wrong *host* batch is.
- **No audit.** This is hackathon code; see [SECURITY.md](SECURITY.md).
