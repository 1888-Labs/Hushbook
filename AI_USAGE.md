# AI usage

Hushbook was built with help from AI tools, mainly Claude (via Claude Code). This file records where they
were used.

## Where AI helped

- **Brainstorming.** Talking through design options early on: how a private order book could sit on a based
  rollup inbox, what a watchtower needs to replay, and which threats to cover.
- **Writing some code.** Drafting parts of the TypeScript app and the Rust engine, and some of the tests.
  Every draft was reviewed, changed where needed and run before it was committed.
- **Docs.** Help with wording and structure in the README and the threat model.

## What stayed with the team

- The product idea, the scope and the design decisions.
- Reviewing, testing and approving every change.
- Running everything on the QoreChain testnet and checking the results on the explorer.

## Guardrails

[AGENTS.md](AGENTS.md) holds the rules for AI coding tools on this repo: never touch keys, keep the engine
deterministic, keep the wire format stable and use testnet only.
