# Hushbook architecture (short)

Hushbook is a **private sidechain** that rides the based inbox of a qledger-v1 host rollup (`setoff-1`) on
QoreChain testnet. It has no chain of its own. Posts start with the magic `HSHB` and are treated as no-ops by
the host while still being ordered and committed by QoreChain.

## Components

| Piece | Language | Responsibility |
|-------|----------|----------------|
| `engine/` | Rust | Deterministic YES/NO order book + SHA-256 Merkle roots. Same binary used by operator and every watchtower. |
| `app/` | TypeScript | Wire format, ML-KEM sealing, operator, watchtower, host replay, receipts, CLI. |
| `web/` | Vite + TS | Live viewer that re-reads the chain and verifies signatures / receipts in the browser. |

## Life of an order (condensed)

1. **Seal** — Trader encrypts an intent (order / cancel / withdraw) with ML-KEM-1024 to the on-chain KEM keys of the operator and watchtowers. Plaintext is padded to a multiple of 256 bytes, so an order, a cancel and a withdrawal all seal to the same length.
2. **Post** — Sealed blob is written to the host's based inbox. The chain fixes its sequence number.
3. **Match** — Operator decrypts the new range, feeds the events to the Rust engine in exact inbox order, and posts a public header (state root, fills root, range) signed with ML-DSA-87 plus a sealed body of the fills.
4. **Replay** — Each watchtower decrypts the same range, runs the same engine, and compares roots. A mismatch produces a signed fraud alert that names the first differing fill.
5. **Settle** — Withdrawals are qledger-v1 transactions from the venue account. Once the host batch that contains them finalises, anyone can execute them on QoreChain with a Merkle proof. A JSON receipt re-verifies the whole path from the chain.

## Why the design works

- **Privacy** comes from ML-KEM-1024 envelopes + 256-byte padding (public and validators see only ciphertext).
- **Ordering integrity** comes from the based inbox; the operator cannot reorder or front-run.
- **Matching integrity** comes from deterministic replay, not from the operator's signature. A valid ML-DSA-87 signature over a false state is still caught.
- **Settlement integrity** comes from qledger-v1 fraud proofs and the host's challenge window; Hushbook can even bond and submit host batches itself.

## Non-goals / known limits

- Matching is checked by watchtowers, not enforced by the chain (upgrade path: zk circuit).
- Operator and watchtowers *can* see orders (dark-pool model).
- Operator is custodial between deposit and withdrawal.
- Hackathon code; not audited. Testnet only.

See [THREAT_MODEL.md](../THREAT_MODEL.md) for the full asset / actor / threat table and [TESTNET.md](TESTNET.md) for real transaction hashes and a reproduction of the skim-and-alert path.
