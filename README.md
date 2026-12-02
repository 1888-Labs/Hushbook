<div align="center">
  <img src="docs/brand/logo.svg" width="160" alt="Hushbook logo">

  <h1>Hushbook</h1>

  <p><strong>A post-quantum private order book sidechain on QoreChain, with a watchtower that replays every batch.</strong></p>

  <p><a href="https://github.com/1888-Labs/Hushbook/actions/workflows/ci.yml"><img src="https://github.com/1888-Labs/Hushbook/actions/workflows/ci.yml/badge.svg" alt="CI"></a></p>

  <p><a href="https://1888-labs.github.io/Hushbook/"><strong>Live demo: read Hushbook straight from QoreChain testnet →</strong></a></p>

  <p><a href="https://youtu.be/pwMN19wWzLA"><img src="docs/brand/thumbnail.png" width="640" alt="Watch the Hushbook demo video: caught on chain"></a><br><a href="https://youtu.be/pwMN19wWzLA"><strong>▶ Watch the demo video</strong></a></p>

  <p>ML-KEM-1024 sealed orders · ML-DSA-87 signed batches · replay fraud alerts · RDK host settlement</p>
</div>

Built for the [QoreChain Developer Fest](https://build.qorechain.io) (Build Before Q-Day), category **Protocol Builders**.
Network: QoreChain testnet `qorechain-diana` only. Test QOR has no value.

> Status: submitted to the fest (built 30 Nov – 2 Dec 2026). Every feature runs on testnet; see [docs/TESTNET.md](docs/TESTNET.md) for the recorded run.

## The problem

On a public chain, everyone sees your order before it trades. That is what front-running and MEV feed on.
A rollup can hide order flow, but then nobody outside can check that the operator matched orders honestly.
On top of that, most chains sign and encrypt with ECDSA and classical key exchange, both of which a large
quantum computer breaks.

## What Hushbook does

Hushbook is a YES/NO outcome market (one question, shares that pay 1 QOR if their side wins) run as a
private sidechain:

1. **Sealed orders.** A trader encrypts each order with **ML-KEM-1024** to the operator and the watchtowers,
   using their keys from QoreChain's on-chain KEM registry, and posts it to a based rollup inbox on QoreChain.
   The public sees ciphertext only.
2. **Order fixed by the chain.** The inbox is based: QoreChain orders every post, so the operator cannot
   reorder, insert ahead of or drop an order.
3. **Deterministic matching.** A Rust engine matches orders in that exact order (price-time priority, every
   fill at the maker's price) and the operator posts a Hushbook batch: a public header with the state root and
   fills root, signed with **ML-DSA-87** using the operator's key registered on chain, plus a sealed body.
4. **Watchtower.** Each watchtower opens the same orders, runs the same engine and compares roots. A
   mismatch produces a signed **fraud alert** on chain naming the exact fill that differs.
5. **Withdrawals.** Funds sit in the venue's qledger-v1 account on the host rollup. A withdrawal is a
   qledger-v1 withdrawal signed with the venue's ML-DSA-44 key; once the host batch is final, anyone
   executes it on QoreChain with a Merkle proof. The host is based, so Hushbook never waits on its creator:
   with a submitter bond, the operator settles the host's next batch itself (`host-submit`), built from the
   same qledger-v1 replay the watchtower uses to check every host batch.
6. **Settlement receipt.** One JSON file proves a Hushbook batch is settled on QoreChain; verification
   re-reads everything from the chain and fails if one hex digit changes.

## Architecture

Hushbook has no chain of its own. It runs as a private sidechain whose posts ride the based inbox of a
qledger-v1 host rollup (`setoff-1`) on QoreChain. Its posts start with `HSHB`, and qledger-v1 treats them as
no-ops. QoreChain supplies the ordering, the key registries and final settlement. The operator and the
watchtowers each run the **same Rust engine**, so they must reach byte-identical roots.

```mermaid
flowchart TB
  subgraph Users["Traders"]
    T["Trader wallet<br/>ML-DSA-87 account"]
  end

  subgraph QC["QoreChain testnet (qorechain-diana)"]
    direction TB
    REG["PQC registries<br/>ML-DSA keys · ML-KEM-1024 keys"]
    subgraph HOST["Host rollup setoff-1 (based, qledger-v1)"]
      INBOX["Based inbox<br/>chain-ordered, accumulator-checked"]
      HB["Host batches<br/>state root · withdrawals root<br/>challenge window → finalized"]
      VENUE["Venue account<br/>ML-DSA-44"]
    end
    EXEC["executeWithdrawal<br/>Merkle proof → QOR paid"]
  end

  subgraph HB_SIDE["Hushbook sidechain"]
    direction LR
    subgraph OP["Operator"]
      OPE["Rust engine<br/>price-time matching"]
      OPS["Batch header<br/>state + fills roots<br/>ML-DSA-87 signed<br/>+ sealed body"]
    end
    subgraph WT["Watchtower(s)"]
      WTE["Same Rust engine<br/>replays every batch"]
      WTA["Fraud alert<br/>ML-DSA-87 signed"]
    end
    RCPT["Settlement receipt<br/>one JSON file, re-verified from chain"]
  end

  T -- "deposit (public)" --> VENUE
  T -- "sealed order / cancel / withdraw<br/>ML-KEM-1024" --> INBOX
  REG -. "KEM public keys" .-> T
  INBOX -- "ordered entries" --> OPE
  INBOX -- "ordered entries" --> WTE
  OPE --> OPS
  OPS -- "posted" --> INBOX
  OPS -- "venue withdrawals" --> VENUE
  WTE -- "roots differ" --> WTA
  WTA -- "posted" --> INBOX
  INBOX --> HB
  VENUE --> HB
  HB -- "finalized" --> EXEC
  EXEC -- "QOR" --> T
  REG -. "signing keys" .-> WTE
  HB -. "anchor + settlement" .-> RCPT
  WTA -. "no alert?" .-> RCPT
```

### Life of an order

```mermaid
sequenceDiagram
  autonumber
  actor Ana as Trader
  participant Q as QoreChain (setoff-1 inbox)
  participant O as Operator (engine)
  participant W as Watchtower (engine)
  participant H as Host batch
  Ana->>Q: deposit QOR to the venue account (public)
  Ana->>Q: sealed order, ML-KEM-1024 to operator + watchtowers
  Note over Q: The chain fixes the order.<br/>The public sees padded ciphertext only.
  Q->>O: entries in chain order
  O->>O: open, match, compute state + fills roots
  O->>Q: sealed body + ML-DSA-87 signed header
  Q->>W: same entries + header
  W->>W: open, replay, compare roots
  alt roots match
    W-->>W: ✓ batch verified
  else roots differ
    W->>Q: signed fraud alert naming the bad fill
  end
  O->>Q: venue withdrawal (qledger-v1, ML-DSA-44)
  Q->>H: based host batch settles the inbox
  Note over H: challenge window, then finalized
  H->>Ana: executeWithdrawal pays QOR (Merkle proof)
```

### Trust boundaries

| Layer | Who can cheat | What stops them |
|---|---|---|
| Order flow | Operator reorders, inserts ahead or drops orders | The based inbox: QoreChain fixes the order, not the operator |
| Privacy | Public reads orders before they trade | ML-KEM-1024 sealing, padded to hide sizes |
| Matching | Operator posts a false state under a valid signature | Watchtower replay with the same deterministic engine, then a signed fraud alert |
| Settlement | Host batch submitter lies about balances | qledger-v1 fraud proofs during the challenge window; Hushbook's own host replay |
| Keys | A quantum attacker forges ECDSA | ML-DSA-87 / ML-DSA-44 signatures, keys read from the chain's PQC registry |

See [THREAT_MODEL.md](THREAT_MODEL.md) for the full analysis.

## Repository layout

| Path | What |
|---|---|
| `engine/` | Rust crate `hushbook-engine`: the order book, matching and state/fills Merkle roots. Used by the operator and the watchtower. |
| `app/` | TypeScript (`@qorechain/rdk`): keys, sealing, posting, matcher, watchtower, host replay, withdrawals and receipts. |
| `web/` | The live viewer ([1888-labs.github.io/Hushbook](https://1888-labs.github.io/Hushbook/)): reads the chain from the browser, verifies signatures and receipts with the app's own wire format. |
| `THREAT_MODEL.md` | What Hushbook protects, against whom, and what it does not. |
| `docs/ARCHITECTURE.md` | Short component map and life-of-an-order. |
| `docs/TESTNET.md` | Real testnet runs and how to reproduce the skim-and-alert path. |

## Quick start

Requirements: Rust 1.80+, Node.js 20+.

```sh
# 1. the engine
cd engine && cargo test && cargo build --release && cd ..

# 2. the app
cd app && npm install
npx tsx src/cli.ts keys        # creates 4 testnet accounts in ~/.config/hushbook (never printed)
```

Settings are optional: copy `app/.env.example` to `app/.env` to change the host rollup, the nodes or the retry limits.

Fund the printed addresses with test QOR (faucet: https://dashboard.qorechain.io/faucet), then:

```sh
npx tsx src/cli.ts register                 # operator + watchtower publish ML-KEM-1024 keys
npx tsx src/cli.ts genesis                  # publish the market
npx tsx src/cli.ts deposit ana 2
npx tsx src/cli.ts deposit ben 2
npx tsx src/cli.ts order ana yes 0.60 2
npx tsx src/cli.ts order ben no 0.45 2
npx tsx src/cli.ts match --once             # operator: one batch
npx tsx src/cli.ts watch --once             # watchtower: verify it
npx tsx src/cli.ts withdraw ana 0.8          # sealed withdrawal; the next batch pays it on the host
npx tsx src/cli.ts host-bond 1000            # optional: bond, then settle the host batch yourself
npx tsx src/cli.ts host-submit
npx tsx src/cli.ts claim ana                 # after the host's challenge window: paid on QoreChain
npx tsx src/cli.ts receipt 1                 # build and verify a settlement receipt
npx tsx src/cli.ts verify ../docs/receipts/receipt-hb-1-1.json
```

Every step of a real run, with explorer links, is in [docs/TESTNET.md](docs/TESTNET.md).

Run `npx tsx src/cli.ts help` for every command.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
