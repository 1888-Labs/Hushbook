# Security policy

Hushbook is a hackathon project for the QoreChain Developer Fest. It runs on the QoreChain
**testnet only** (`qorechain-diana`). It has not been audited. Don't use it with real funds or mainnet keys.

## Reporting a vulnerability

Please report privately through **GitHub Security Advisories**: on this repository, go to the
**Security** tab → **Report a vulnerability**. Don't open a public issue for a vulnerability.

Include:
- what is affected (engine, sealing, watchtower, receipts, withdrawals),
- how to reproduce it, ideally with testnet transaction hashes or a failing test,
- what an attacker gains.

We aim to reply within a few days.

## Scope

In scope:
- the matching engine (`engine/`): anything that makes two honest runs disagree, creates or destroys
  money, or lets a skim go undetected;
- sealing (`app/src/wire.ts`): reading a sealed order without a member key, or a member opening content that
  differs from what another member sees;
- signatures: a header, alert or genesis that verifies without the poster's registered ML-DSA-87 key;
- the watchtower: a fraudulent batch it accepts, or an honest batch it flags;
- receipts: a receipt that verifies but doesn't match the chain.

Out of scope: the QoreChain node, the RDK and other upstream code (report those to QoreChain), testnet
availability, and the limits listed in [THREAT_MODEL.md](THREAT_MODEL.md#known-limits-honest).

## Keys

- `hushbook keys` writes testnet accounts to `~/.config/hushbook/` (or `$HUSHBOOK_DIR`) with mode 0600.
  These files hold mnemonics and ML-KEM seeds. They are **never** printed, logged or committed.
- `.gitignore` blocks common key and state file names in case a copy lands in the repo.
- Before every push, run a secret scan:
  ```sh
  gitleaks detect --source . -v
  ```
- If a key is ever exposed: stop using the account, move its funds, and generate new keys. Testnet funds have
  no value, but a published ML-KEM seed lets anyone read every order sealed to that member.

## Design

See [THREAT_MODEL.md](THREAT_MODEL.md) for assets, actors, threats, mitigations and known limits.
