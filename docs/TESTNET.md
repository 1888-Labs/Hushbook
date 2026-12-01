# Hushbook on the QoreChain testnet

Every step below is a real transaction on `qorechain-diana`, hybrid-signed (secp256k1 + ML-DSA-87). Each hash
links to the QoreChain explorer (https://dashboard.qorechain.io/explorer).

Host rollup: **`setoff-1`** (based, qledger-v1). Market **`hb-1`**: *"Will QoreChain testnet pass block
11,500,000 before 3 Dec 2026 00:00 UTC?"*

## Accounts

| Role | Address |
|---|---|
| operator | `qor1ep5ylc5vwljps0lzhhknd5t0y6svrzyxldv6c9` |
| watchtower | `qor108rzgm3g7fnjn5562dsqx8e7va8r3xz42l2dy5` |
| ana (trader) | `qor1xncp7arjjrqz48y5dvg6n6lsheyme0k9gw88s2` |
| ben (trader) | `qor14ftlrx4zpcav50zfa0xzuzl7n86cxnrlt0lr64` |

## Run 1: honest trading (30 Nov 2026)

| # | Step | Block | Transaction |
|---|---|---|---|
| 1 | Operator registers its ML-KEM-1024 key in the chain's KEM registry | 11039856 | [D860E873…3E3780](https://dashboard.qorechain.io/explorer/tx/D860E873BD776B4215100BA83EBF0AA5D0B7121FD13275BD9439C555423E3780) |
| 2 | Watchtower registers its ML-KEM-1024 key | 11039863 | [DA3B2B13…A635](https://dashboard.qorechain.io/explorer/tx/DA3B2B13DCF7983593C1464EED9432EA6ECF86F4A7184E50553A57785455A635) |
| 3 | Market genesis, ML-DSA-87 signed (5,024 B, inbox entry 2350) | 11039873 | [EFDBAF46…7CD2A](https://dashboard.qorechain.io/explorer/tx/EFDBAF46C73C0142B60ED9F0547102B421BA98EC4C13E8D336476D200957CD2A) |
| 4 | Ana deposits 2 QOR into Hushbook (host deposit to the venue account) | 11039883 | [BBAE5490…DF895](https://dashboard.qorechain.io/explorer/tx/BBAE5490CBEF1E1F59E16DD5BAF2E6D58450FD04DE1237C28898D319A4BDF895) |
| 5 | Ben deposits 2 QOR | 11039892 | [DF0AF619…2E8](https://dashboard.qorechain.io/explorer/tx/DF0AF61986BE40B4845DFE8085268C7996F25AD236BCCA36AE526FD5B96B62E8) |
| 6 | Ana's **sealed** order (3,517 B of ML-KEM ciphertext; the public can't see it is BUY YES 2 @ 0.60) | 11039941 | [7877C669…751C6](https://dashboard.qorechain.io/explorer/tx/7877C66912A0EC70559E43D9ECD34DCE3FA9299CD84D7A7BAFE8B9FF244751C6) |
| 7 | Ben's **sealed** order (BUY NO 2 @ 0.45, also unreadable to the public) | 11039946 | [523BF94B…CAAC](https://dashboard.qorechain.io/explorer/tx/523BF94B412958F2CEB8A58DC946BBC64A131B42CAB58CDADB663786E4CDCAAC) |
| 8 | Batch 1 sealed body (the fills, sealed to the watchtower) | 11039968 | [AE7CD73E…A12](https://dashboard.qorechain.io/explorer/tx/AE7CD73E16EAC54321DC447DFE33F652C698D875218D4B95B19F99E747495A12) |
| 9 | Batch 1 header: state root `0a9915c1…aaaa9c`, signed with ML-DSA-87 | 11039972 | [1E194F9B…CE4F](https://dashboard.qorechain.io/explorer/tx/1E194F9BF9929953B5F180F95601071AF57F2F7F2743BD8C742626871569CE4F) |

**Result:**
- Batch 1 covers inbox entries 2351..2354: 4 events and 1 fill. Ana bought 2 YES and Ben bought 2 NO at 0.60,
  the price of Ana's resting order. Ana paid 1.20 QOR and Ben paid 0.80 QOR; Ben got 0.10 back as price
  improvement on his 0.45 limit.
- The watchtower opened the same sealed orders, re-ran the engine and checked the header:
  `✓ batch 1 (inbox 2351..2354): 4 events replayed, roots match, signature valid`.

## Run 2: receipt, withdrawals, own host batch, dishonest operator (1 Dec 2026)

### Settlement receipt for batch 1

`receipt 1` found that `setoff-1` host batch 116 consumed batch 1's header (inbox 2356) and that the host's creator
anchored it. The receipt ([docs/receipts/receipt-hb-1-1.json](receipts/receipt-hb-1-1.json)) is **VALID**:
`hostSettlement`, `inboxInclusion`, `postedByOperator`, `operatorSignature` and `noFraudAlert` all pass, as
do the six host checks (`rollupLayerBinding`, `batchStateRoot`, `anchorOnChain`, `creatorAuthority`,
`pqcSignature`, `chainBinding`). With one hex digit of the state root changed, `verify` says **NOT VALID**.

### Withdrawals

| # | Step | Block | Transaction |
|---|---|---|---|
| 1 | Ana's **sealed** withdrawal request (0.8 QOR, her whole free balance) | 11090811 | [93BC9BC7…EC38](https://dashboard.qorechain.io/explorer/tx/93BC9BC7FC73971C6C9CBCF39CB87899172BC3624D791A638D9E61E41994EC38) |
| 2 | Ben's **sealed** withdrawal request (1.2 QOR) | 11090818 | [A4331DB7…AB0E](https://dashboard.qorechain.io/explorer/tx/A4331DB7B281273C9F7E44DFCD6D093B28896091E8F2E56898A9AC3191C7AB0E) |
| 3 | Batch 2 sealed body (2 payouts) | 11090862 | [D2658448…91C3](https://dashboard.qorechain.io/explorer/tx/D2658448B92CDF0E4C340ADC474FD34341A946105A8B80AF6921D30342EB91C3) |
| 4 | Batch 2 header: state root `b479156a…888a76`, ML-DSA-87 signed | 11090865 | [5C145D9B…CBD2](https://dashboard.qorechain.io/explorer/tx/5C145D9BBA79CC862F1CE1D690EB24BF12267F96D07C7D918FDB8DEF2400CBD2) |
| 5 | Venue withdrawal 0.8 QOR to ana (qledger-v1, ML-DSA-44) | 11090868 | [DD1AC4F7…A613](https://dashboard.qorechain.io/explorer/tx/DD1AC4F72DB910263488D49149178687F58307A8F3F54E00C1954140A67FA613) |
| 6 | Venue withdrawal 1.2 QOR to ben | 11090871 | [2B7641AB…3D6F](https://dashboard.qorechain.io/explorer/tx/2B7641ABB7176EFD4268805573FEC9A0B390CA3327BA21AB069A338DBC7C3D6F) |

Watchtower: `✓ batch 2 (inbox 2355..2874): 2 events replayed, roots match, signature valid`.

### Hushbook settles its own host batch

`setoff-1` is based, so any account with a submitter bond can settle its next batch. Instead of waiting on the
host's creator, the operator bonded and submitted host batch 132 itself, built from the same qledger-v1 replay
the watchtower uses. The replay then re-checked it with every earlier host batch: **133 batches verified,
0 mismatches**.

| # | Step | Block | Transaction |
|---|---|---|---|
| 7 | Operator posts a 1,000 QOR submitter bond on `setoff-1` | 11092677 | [02FDC377…C1DB](https://dashboard.qorechain.io/explorer/tx/02FDC3773992DA3B70CA5DD69A1848D9510ACC75A9D6AFA8BFCF8C2420E4C1DB) |
| 8 | Operator submits host batch 132: inbox 2863..2926, 64 entries, both withdrawals, state root `87234203…4a9b66` | 11092762 | [9F911F17…62DD](https://dashboard.qorechain.io/explorer/tx/9F911F17E11D86B3D3179BF0B1FA0B73750A5CA8BC22670FE37679FDD9D562DD) |
| 9 | Host batch 132 **finalized** after its challenge window, unchallenged | 11095223 | |
| 10 | Ana's 0.8 QOR paid on QoreChain (withdrawal #101, Merkle proof against host batch 132) | 11096495 | [3550EBBA…1CC4AE](https://dashboard.qorechain.io/explorer/tx/3550EBBA88CDC0D637208E92D343C60057FD3E9B6C232E8CE3962BD4951CC4AE) |
| 11 | Ben's 1.2 QOR paid on QoreChain (withdrawal #102) | 11096497 | [2B5435C8…A779F4](https://dashboard.qorechain.io/explorer/tx/2B5435C80C9F51B173BCD35B547A2DF0560CE9C6BF34C17321245EC63FA779F4) |

Execution is permissionless: once batch 132 was final, another account (`qor1svla8sel…3ys9k5`) executed both
withdrawals before Hushbook's own `claim` ran. The chain paid each trader directly, and `claim` then reported
`withdrawal already executed`, so nothing could be paid twice.

Only a rollup's creator can anchor a batch, so batch 132 settles and pays withdrawals but is unanchored. A
receipt for a header that batch 132 consumed names the first anchored host batch at or after it
(`consumedBy` / `hostBatch` in the receipt); based batches consume the inbox in order, so that anchor commits
to batch 132 too.

### A dishonest operator, caught

Both traders deposited 1 QOR again and posted crossing orders. The operator then ran `match --skim 2`: it
takes 2 ticks per share from the taker's price improvement and posts a header over that dishonest state.

| # | Step | Block | Transaction |
|---|---|---|---|
| 12 | Ben deposits 1 QOR | 11090923 | [82871497…55D6](https://dashboard.qorechain.io/explorer/tx/828714978AB0F9245600043BAB976AEA4085FDFD5FE4CE9E6ADA9BF3094155D6) |
| 13 | Ana's sealed order YES 1 @ 0.60, posted before her deposit landed: **rejected** in the batch (free balance 0) | 11090930 | [3BBE41A8…70DE](https://dashboard.qorechain.io/explorer/tx/3BBE41A82D6FE317B5E23BEDE8C96C0DC43169D73913FEB92F480C5D61AF70DE) |
| 14 | Ben's sealed order NO 1 @ 0.45 (rests as a YES ask at 0.55) | 11090936 | [9982CAAA…B80C](https://dashboard.qorechain.io/explorer/tx/9982CAAA14B84A661D3E4F976E2419E534990DE1B92DCB6F816B41D1FADCB80C) |
| 15 | Ana deposits 1 QOR | 11090951 | [5C7E227E…4445](https://dashboard.qorechain.io/explorer/tx/5C7E227E17310A3E17F7D80910882DCA92853561BFDA954777D49F354CAC4445) |
| 16 | Ana's sealed order YES 1 @ 0.60 again: takes Ben's ask at 0.55 | 11090957 | [E908FEED…EB95](https://dashboard.qorechain.io/explorer/tx/E908FEEDA6A926AF9E76E026957D7E74FE0DE7C884C95B1DD6C97CF1D871EB95) |
| 17 | Batch 3 sealed body, **skimming** 0.02 QOR from Ana's price improvement | 11091006 | [7FAB2E9D…513D](https://dashboard.qorechain.io/explorer/tx/7FAB2E9DD3911DE279724E4633B5FC252F2BE67659FA41BC94220B24C44F513D) |
| 18 | Batch 3 header: state root `d37a431d…01bdaa`, ML-DSA-87 signed (a valid signature over a false state) | 11091009 | [100B35F3…AC55](https://dashboard.qorechain.io/explorer/tx/100B35F3523EFDF7A68B2AC064BF4573CF3A4C62CB10BCD21A7AC5C4019BAC55) |
| 19 | Watchtower's **fraud alert** for batch 3, ML-DSA-87 signed (inbox 2892) | 11091065 | [69980842…5E01](https://dashboard.qorechain.io/explorer/tx/699808429796D43CBC4CDA3389D291884D1823DDAA002CC182714D0776175E01) |

The watchtower's output:

```
✗ batch 3 is FRAUDULENT
    state root d37a431d…01bdaa, honest replay gives 9f0294df…b37bdd
    fills root fc09b08a…e071cb, honest replay gives de903163…ff592e
    fill #2: operator says price 55 skim 20000; honest is price 55 skim 0
FRAUD ALERT for batch 3, signed with ML-DSA-87
```

The signature alone proves nothing: the operator's ML-DSA-87 key signed a false state. Only the replay catches
it. The alert is on chain, so a receipt for batch 3 fails its `noFraudAlert` check. The watchtower carries on
from the honest state, not the operator's.

### Receipts for batches 2 and 3

Both headers were consumed by host batch 132, and the host's creator anchored batch 133, which commits to 132.

| Receipt | Result |
|---|---|
| [receipt-hb-1-2.json](receipts/receipt-hb-1-2.json) | **VALID**: settled by host batch 132, anchored by 133, every check passes |
| [receipt-hb-1-3.json](receipts/receipt-hb-1-3.json) | **NOT VALID**: settled and anchored, signature valid, but `noFraudAlert` fails on the watchtower's alert |

Batch 3 is settled on the host and correctly signed, yet its receipt is rejected: the receipt checks the
replay's verdict, not just the operator's signature.

## Reproduce the skim-and-alert path yourself

These commands assume you have already run `keys`, funded the four addresses from the faucet, and completed
`register` + `genesis` (see the README quick start). They produce a dishonest batch and a watchtower fraud
alert on testnet.

```sh
cd app

# Fresh deposits and crossing orders
npx tsx src/cli.ts deposit ana 1
npx tsx src/cli.ts deposit ben 1
npx tsx src/cli.ts order ana yes 0.60 1
npx tsx src/cli.ts order ben no 0.45 1

# Operator deliberately skims 2 ticks per share from price improvement
npx tsx src/cli.ts match --once --skim 2

# Watchtower replays, detects the mismatch and posts a signed fraud alert
npx tsx src/cli.ts watch --once

# Optional: build a receipt; it will fail the noFraudAlert check
npx tsx src/cli.ts receipt <batch-number>
npx tsx src/cli.ts verify ../docs/receipts/receipt-<market>-<batch-number>.json   # path printed by the receipt command
```

What you should see from the watchtower:

```
✗ batch N is FRAUDULENT
    state root <operator>, honest replay gives <honest>
    fills root <operator>, honest replay gives <honest>
    fill #…: operator says … skim …; honest is … skim 0
FRAUD ALERT for batch N, signed with ML-DSA-87
```

The operator's ML-DSA-87 signature on the header is still valid; only the deterministic replay proves the
mismatch. That is the central security claim of Hushbook (see THREAT_MODEL.md, T5 and T8).

## Offline verification (no network)

```sh
cd engine && cargo test
cd ../app && npm ci && npx tsc --noEmit && npx tsx --test test/*.test.ts
```

The engine tests cover matching, conservation, determinism and the skim-induced root change. The app tests
cover sealing, length hiding, domain-separated signatures, sendSafely, host replay and the watchtower header /
root decision logic.
