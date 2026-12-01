# AGENTS.md

Guidance for AI coding agents (and humans) working on this repository.

## What this is

Hushbook is a post-quantum private order book sidechain on QoreChain testnet, with a watchtower that replays
every batch. Read [README.md](README.md) for the design and [THREAT_MODEL.md](THREAT_MODEL.md) for what it
protects.

- `engine/`: Rust crate `hushbook-engine`. A deterministic YES/NO order book plus state and fills Merkle roots.
  The CLI `hushbook-engine apply` reads JSON on stdin and writes JSON on stdout.
- `app/`: TypeScript on `@qorechain/rdk`. Wire format (`wire.ts`), inbox reading (`inbox.ts`), operator
  (`operator.ts`), watchtower (`watchtower.ts`), host replay and withdrawals (`host.ts`), receipts
  (`receipt.ts`), CLI (`cli.ts`).
- `web/`: Vite + TypeScript live viewer, deployed to GitHub Pages. It imports `app/src/wire.ts` directly (the
  Vite config swaps its `./config.ts` for `web/src/config.ts`), so keep `wire.ts` free of Node-only imports.
  It draws from `web/public/inbox-snapshot.json` first and checks it against the chain's inbox accumulator;
  refresh it with `cd app && npx tsx ../web/scripts/snapshot.ts` after new Hushbook activity.

## Commands

```sh
cd engine && cargo test && cargo build --release   # the app calls target/release/hushbook-engine
cd app && npm install
npx tsc --noEmit                                     # typecheck
npx tsx --test test/*.test.ts                        # offline tests, no network
npx tsx src/cli.ts help                              # every command
```

Run the typecheck and both test suites before every commit.

## Rules

1. **Never read, print, log or commit keys.** Accounts live in `~/.config/hushbook/` (mnemonics, ML-KEM seeds,
   the venue seed). Don't `cat` those files, don't copy them into the repo, don't paste them into issues,
   prompts or tool calls. Run `gitleaks detect --source . -v` before pushing.
2. **Determinism is the security property.** The operator and every watchtower must reach byte-identical roots.
   In `engine/`, never use `HashMap` iteration order, floats, time, randomness or anything platform dependent.
   Any engine change needs a test in `engine/tests/`, and the existing tests must still pass.
3. **Wire format changes are breaking.** Posts already on chain must still decode. Add a new kind or version;
   don't change an existing one. Every post must stay under 6 KiB (`MAX_POST`): the host's fraud proofs
   can't carry larger posts.
4. **Trust the chain, not the payload.** Authors come from the chain-authenticated poster, and signing keys from
   the chain's PQC registry (`getPqcAccount`). Inbox entries go through `fetchQledgerEntries`, which checks the
   inbox accumulator. Never take a key or an author from inside a post.
5. **Every transaction goes through `send` (`post.ts`).** It looks a failed broadcast up by account sequence
   before resending, so a flaky node can't double an order or a withdrawal. Never retry a `tx.*` call by hand.
6. **Testnet only.** Chain id `qorechain-diana`. Never point the app at mainnet.
7. **Commits:** one-line Conventional Commits (`feat(engine): …`, `fix(app): …`, `docs: …`), no body.

## Where things are on chain

- Host rollup: `setoff-1` (override with `HUSHBOOK_HOST`). Hushbook posts start with the magic `HSHB` and are
  no-ops for qledger-v1.
- Explorer: https://dashboard.qorechain.io/explorer
