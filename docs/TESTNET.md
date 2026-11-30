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
