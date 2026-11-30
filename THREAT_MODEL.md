# Hushbook threat model

Status: first version. It grows with the code during the fest.

## Assets

- Traders' **pending orders** (side, price, size): must stay private until they trade.
- Traders' **balances** in the venue: must only change through valid deposits, fills and withdrawals.
- The **order of orders**: nobody may reorder, insert ahead of or drop an order.

## Actors and trust

| Actor | Trusted for | Not trusted for |
|---|---|---|
| QoreChain validators | ordering and committing inbox posts, executing qledger-v1 withdrawals | reading sealed content (they never hold a KEM key) |
| Operator | liveness: it must keep matching | correct matching; it can lie, and the watchtower checks it |
| Watchtower | reading sealed orders (it is an envelope member) | nothing beyond that: anyone holding a member key can re-run the check |
| Host rollup submitter | posting host batches | correct host state: the host watchtower re-executes host batches |

## Threats and mitigations

| # | Threat | Mitigation |
|---|---|---|
| T1 | An observer reads pending orders | Orders are ML-KEM-1024 envelopes to the members' on-chain keys; the public sees ciphertext. |
| T2 | Harvest now, decrypt later (a future quantum computer) | ML-KEM-1024 and AES-256-GCM, not ECDH. Signatures are ML-DSA-87 / ML-DSA-44. |
| T3 | The operator reorders or front-runs | The inbox is based: QoreChain fixes the order; the engine applies posts strictly in inbox order. |
| T4 | The operator mis-matches or skims | The watchtower replays with the same deterministic engine; a root mismatch produces a signed on-chain fraud alert naming the fill. |
| T5 | Someone forges an order for a trader | The trader is the chain-authenticated poster (hybrid secp256k1 + ML-DSA-87 transaction). |
| T6 | A forged batch header | Headers are ML-DSA-87 signed; verifiers use the key the chain registered for the operator, not one in the header. |
| T7 | A node hides or reorders inbox entries from the watchtower | Every entry is checked against the chain's inbox accumulator; reads fail over between two independent nodes. |
| T8 | A forged settlement receipt | Verification re-reads the chain; the file is not trusted. Changing one hex digit fails it. |

## Known limits (honest)

- **Matching is checked by watchtowers, not enforced by the chain.** QoreChain's optimistic rollups re-execute
  only qledger-v1 transfers, so the chain cannot run the order book. A fraud alert is public and signed, but it
  does not slash anyone. Enforcing matching on chain needs a zk (Groth16) private rollup: the upgrade path.
- **Members can read every order.** Privacy is from the public, not from the operator and watchtowers.
- **Settlement is public.** Deposits and withdrawals on the host ledger (amounts and addresses) are visible;
  Hushbook hides the order flow, as a dark pool does.
- **The operator is custodial between deposit and withdrawal.** It holds the venue key; a malicious operator
  can refuse withdrawals. The fraud alert and the receipts make that provable, not impossible.
- **Hushbook runs on a host rollup it does not own** (any based qledger-v1 rollup). If the host's submitter
  stops, settlement waits; Hushbook can move to another host or its own rollup by configuration.
