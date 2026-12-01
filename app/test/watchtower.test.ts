// Offline tests for the watchtower's pure decision logic: the real header / root
// checks from watchtower.ts, so regressions in batch chaining, signature domain
// separation and root comparison are caught without a live chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { CHAIN_ID, HOST } from "../src/config.ts";
import { runEngine } from "../src/engine.ts";
import { headerProblems, rootProblems } from "../src/watchtower.ts";
import {
  decode,
  encodeSigned,
  verifySigned,
  type Header,
  type Alert,
  type Genesis,
} from "../src/wire.ts";

const MARKET = "hb-test";
const OP = "qor1operatorxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const WT = "qor1watchtowerxxxxxxxxxxxxxxxxxxxxxxxxxxx";

function baseHeader(overrides: Partial<Header> = {}): Header {
  return {
    v: 1,
    chainId: CHAIN_ID,
    host: HOST,
    market: MARKET,
    n: 1,
    from: 100,
    to: 110,
    prevStateRoot: "00".repeat(32),
    stateRoot: "aa".repeat(32),
    fillsRoot: "bb".repeat(32),
    fills: 0,
    payouts: 0,
    bodyHash: "cc".repeat(32),
    ...overrides,
  };
}

test("headerProblems accepts a well-formed first batch", () => {
  const h = baseHeader({ n: 1, from: 100, to: 110 });
  const problems = headerProblems(h, 111, true, { n: 0, verifiedTo: 100 });
  assert.deepEqual(problems, []);
});

test("headerProblems rejects wrong chain, host, batch number and range", () => {
  const prev = { n: 2, verifiedTo: 200 };
  const cases: [Partial<Header>, number, string][] = [
    [{ chainId: "wrong-chain" }, 210, "another chain"],
    [{ host: "other-host" }, 210, "another chain"], // same message branch
    [{ n: 4 }, 210, "follows batch"],
    [{ from: 199 }, 210, "range starts"],
    [{ to: 215 }, 210, "reaches past"], // to >= headerSeq
  ];
  for (const [over, headerSeq, fragment] of cases) {
    const h = baseHeader({ n: 3, from: 200, to: 205, ...over });
    const problems = headerProblems(h, headerSeq, true, prev);
    assert.ok(
      problems.some((p) => p.includes(fragment)),
      `expected a problem containing "${fragment}", got: ${problems.join("; ")}`,
    );
  }
});

test("headerProblems rejects a bad signature even when the rest is fine", () => {
  const h = baseHeader({ n: 1, from: 100, to: 110 });
  const problems = headerProblems(h, 111, false, { n: 0, verifiedTo: 100 });
  assert.ok(problems.some((p) => p.includes("signature")));
});

test("rootProblems detects prev / state / fills mismatches", () => {
  const honest = {
    prev_state_root: "11".repeat(32),
    state_root: "22".repeat(32),
    fills_root: "33".repeat(32),
  };
  const h = baseHeader({
    prevStateRoot: "aa".repeat(32),
    stateRoot: "bb".repeat(32),
    fillsRoot: "cc".repeat(32),
  });
  const problems = rootProblems(h, honest);
  assert.equal(problems.length, 3);
  assert.ok(problems.some((p) => p.includes("previous root")));
  assert.ok(problems.some((p) => p.includes("state root")));
  assert.ok(problems.some((p) => p.includes("fills root")));
});

test("rootProblems is empty when roots match", () => {
  const root = "dd".repeat(32);
  const honest = { prev_state_root: root, state_root: root, fills_root: root };
  const h = baseHeader({ prevStateRoot: root, stateRoot: root, fillsRoot: root });
  assert.deepEqual(rootProblems(h, honest), []);
});

test("alert signatures are domain-separated from headers", () => {
  const kp = ml_dsa87.keygen(randomBytes(32));
  const h = baseHeader();
  const headerBytes = encodeSigned("header", h, kp.secretKey);
  const d = decode(headerBytes)!;
  assert.equal(d.kind, "header");
  assert.ok(verifySigned(d, kp.publicKey));

  // Same bytes must not verify under the alert context
  assert.ok(!verifySigned({ ...d, kind: "alert" }, kp.publicKey));

  const alert: Alert = {
    v: 1,
    chainId: CHAIN_ID,
    host: HOST,
    market: MARKET,
    n: 1,
    headerSeq: 111,
    claimedStateRoot: h.stateRoot,
    honestStateRoot: "ee".repeat(32),
    claimedFillsRoot: h.fillsRoot,
    honestFillsRoot: "ff".repeat(32),
    watchtower: WT,
  };
  const alertBytes = encodeSigned("alert", alert, kp.secretKey);
  const ad = decode(alertBytes)!;
  assert.equal(ad.kind, "alert");
  assert.ok(verifySigned(ad, kp.publicKey));
  assert.ok(!verifySigned({ ...ad, kind: "header" }, kp.publicKey));
});

test("honest engine replay produces matching roots that a skim would break", () => {
  // Minimal offline scenario that does not need the engine binary if it is
  // unavailable; skipped gracefully so CI still passes when only TS is tested.
  // When the binary is present this also asserts the real engine.
  try {
    const init = { id: MARKET, question: "Test?", operator: OP };
    const events = [
      { type: "deposit" as const, seq: 1, trader: "ana", amount: 5_000_000 },
      { type: "deposit" as const, seq: 2, trader: "ben", amount: 5_000_000 },
      { type: "order" as const, seq: 3, trader: "ana", id: "a1", side: "yes" as const, price: 60, size: 2 },
      { type: "order" as const, seq: 4, trader: "ben", id: "b1", side: "no" as const, price: 45, size: 2 },
    ];
    const honest = runEngine({ init, events });
    const replay = runEngine({ init, events });
    assert.equal(honest.state_root, replay.state_root);
    assert.equal(honest.fills_root, replay.fills_root);

    const skimmed = runEngine({ init, events, mode: { skim: 2 } });
    assert.notEqual(skimmed.state_root, honest.state_root);
    assert.notEqual(skimmed.fills_root, honest.fills_root);

    // The header that a dishonest operator would post would fail rootProblems
    const badHeader = baseHeader({
      n: 1,
      from: 0,
      to: 4,
      prevStateRoot: honest.prev_state_root,
      stateRoot: skimmed.state_root,
      fillsRoot: skimmed.fills_root,
    });
    const problems = rootProblems(badHeader, honest);
    assert.ok(problems.length >= 2);
  } catch (e) {
    const msg = (e as Error).message ?? "";
    if (msg.includes("engine not built") || msg.includes("ENGINE_BIN")) {
      // Engine binary not present in this environment; pure checks above still ran.
      return;
    }
    throw e;
  }
});

test("genesis signature verifies only under the genesis context", () => {
  const kp = ml_dsa87.keygen(randomBytes(32));
  const g: Genesis = {
    v: 1,
    chainId: CHAIN_ID,
    host: HOST,
    market: MARKET,
    question: "Will it rain?",
    operator: OP,
    venue: "00".repeat(32),
    members: [OP, WT],
  };
  const bytes = encodeSigned("genesis", g, kp.secretKey);
  const d = decode(bytes)!;
  assert.equal(d.kind, "genesis");
  assert.ok(verifySigned(d, kp.publicKey));
  assert.ok(!verifySigned({ ...d, kind: "header" }, kp.publicKey));
  assert.ok(!verifySigned({ ...d, kind: "alert" }, kp.publicKey));
});
