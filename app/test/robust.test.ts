// Offline tests for the parts that keep a live run honest when the network is
// not: broadcasting without duplicates, replaying the host from one fetch, and
// proving a receipt through a later anchored host batch, and rejecting a
// receipt when a member has posted a fraud alert for that batch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  QLEDGER_DEPOSIT_POSTER_PREFIX, QledgerLedger, bytesToHex, encodeQledgerDeposit, encodeQledgerTx, executeQledger,
  qledgerKeypairFromSeed, signQledgerTx, type QledgerEntry,
} from "@qorechain/rdk";
import { entriesFor } from "../src/host.ts";
import { hushbookPosts, type Entry } from "../src/inbox.ts";
import { isNetworkError, sendSafely, type SendDeps } from "../src/post.ts";
import { hasMemberFraudAlert, inboxCovered } from "../src/receipt.ts";
import { encodeSigned, type Alert, type Header } from "../src/wire.ts";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";

// ---- sendSafely --------------------------------------------------------------

/** A fake chain: one account, a sequence, and the transactions committed per sequence. */
function fakeChain(script: ("ok" | "lost" | "land-then-error" | "used-not-indexed" | "refused")[]) {
  let seq = 7;
  const committed = new Map<number, string>();
  let broadcasts = 0;
  let node = 0;
  const deps: SendDeps<string> = {
    sequence: async () => seq,
    landed: async (s) => committed.get(s),
    broadcast: async () => {
      const step = script[broadcasts++] ?? "ok";
      const tx = `tx-${broadcasts}@node${node}`;
      if (step === "ok") {
        committed.set(seq++, tx);
        return tx;
      }
      if (step === "land-then-error") committed.set(seq++, tx);
      if (step === "used-not-indexed") seq++;
      if (step === "refused") throw new Error("deposit refused: insufficient funds | code 5");
      throw new Error("fetch failed");
    },
    failover: () => `node${++node}`,
    log: () => {},
    sleep: async () => {},
  };
  return { deps, committed, broadcasts: () => broadcasts, seq: () => seq };
}
const fast = { waitMs: 10, pollMs: 5 };

test("a transaction that lands despite a network error is found, not resent", async () => {
  const f = fakeChain(["land-then-error"]);
  const { res, late } = await sendSafely(f.deps, fast);
  assert.equal(res, "tx-1@node0");
  assert.equal(late, true);
  assert.equal(f.broadcasts(), 1);
  assert.equal(f.committed.size, 1);
});

test("a transaction that never left is resent once through the other node", async () => {
  const f = fakeChain(["lost", "ok"]);
  const { res, late } = await sendSafely(f.deps, fast);
  assert.equal(res, "tx-2@node1");
  assert.equal(late, false);
  assert.equal(f.committed.size, 1, "exactly one transaction on chain");
});

test("a used sequence whose transaction is not indexed yet is never resent", async () => {
  const f = fakeChain(["used-not-indexed", "ok"]);
  await assert.rejects(sendSafely(f.deps, fast), /sequence 7 was used/);
  assert.equal(f.broadcasts(), 1);
});

test("a refusal from the chain is not a network error and is not retried", async () => {
  const f = fakeChain(["refused", "ok"]);
  await assert.rejects(sendSafely(f.deps, fast), /refused/);
  assert.equal(f.broadcasts(), 1);
});

test("retries stop after the attempt limit", async () => {
  const f = fakeChain(["lost", "lost", "lost", "lost"]);
  await assert.rejects(sendSafely(f.deps, { ...fast, attempts: 3 }), /fetch failed/);
  assert.equal(f.broadcasts(), 3);
  assert.equal(f.committed.size, 0);
});

test("network errors are told apart from chain errors", () => {
  for (const m of ["fetch failed", "read ECONNRESET", "Request timed out", "socket hang up", "answered 503",
    "Transaction with ID ABC was submitted but was not yet found on the chain"]) assert.ok(isNetworkError(new Error(m)), m);
  for (const m of ["account sequence mismatch, expected 8, got 7", "insufficient funds", "post refused: data too large"])
    assert.ok(!isNetworkError(new Error(m)), m);
});

// ---- host replay from one fetch ---------------------------------------------

test("replaying host batches from one fetch gives the same roots as one batch at a time", () => {
  const env = { chainId: "qorechain-diana", rollupId: "setoff-test" };
  const venue = qledgerKeypairFromSeed(bytesToHex(randomBytes(32)));
  const dep = (amount: number, h: number): QledgerEntry => ({ height: h, poster: `${QLEDGER_DEPOSIT_POSTER_PREFIX}qor1ana`, payload: encodeQledgerDeposit(venue.accountId, amount) });
  const wd = (nonce: number, amount: number, h: number): QledgerEntry => ({
    height: h, poster: "qor1operator",
    payload: encodeQledgerTx(signQledgerTx({ ...env, ...venue, nonce, recipient: "qor1xncp7arjjrqz48y5dvg6n6lsheyme0k9gw88s2", amount })),
  });
  const junk = (h: number): QledgerEntry => ({ height: h, poster: "qor1someone", payload: new Uint8Array([0x48, 0x53, 0x48, 0x42, h]) });

  const base = 2860;
  const all = [dep(3_000_000, 1), junk(2), wd(0, 800_000, 3), dep(1_000_000, 4), junk(5), wd(1, 1_200_000, 6), junk(7)];
  const batches = [
    { inboxStart: 2860, inboxEnd: 2862 },
    { inboxStart: 2862, inboxEnd: 2866 },
    { inboxStart: 2866, inboxEnd: 2867 },
  ];

  // One batch at a time, each from its own slice of the single fetch.
  const a = new QledgerLedger();
  const roots = batches.map((b) => executeQledger(env, a, entriesFor(all, base, b)));
  // The same batches, each entry list built independently.
  const b2 = new QledgerLedger();
  const direct = [all.slice(0, 2), all.slice(2, 6), all.slice(6, 7)].map((es) => executeQledger(env, b2, es));
  assert.deepEqual(roots.map((r) => bytesToHex(r.stateRoot)), direct.map((r) => bytesToHex(r.stateRoot)));
  assert.equal(roots.flatMap((r) => r.withdrawals).length, 2);

  // An off-by-one slice changes the batch the withdrawal lands in, so the roots differ.
  const c = new QledgerLedger();
  const shifted = [all.slice(0, 3), all.slice(3, 6), all.slice(6, 7)].map((es) => executeQledger(env, c, es));
  assert.notEqual(bytesToHex(shifted[0]!.stateRoot), bytesToHex(roots[0]!.stateRoot));

  assert.throws(() => entriesFor(all, base, { inboxStart: 2859, inboxEnd: 2862 }), /outside the fetched/);
  assert.throws(() => entriesFor(all, base, { inboxStart: 2866, inboxEnd: 2868 }), /outside the fetched/);
});

// ---- receipts through a later anchored host batch ---------------------------

test("a receipt covers a header only through the right host batches", () => {
  const root = "ab".repeat(32);
  const b = (i: number, start: number, end: number, status = "finalized", stateRoot = root) => ({ batchIndex: i, inboxStart: start, inboxEnd: end, status, stateRoot });
  const r = { hostBatch: 133, consumedBy: 132, headerSeq: 2876, hostReceipt: { stateRoot: root } };

  assert.ok(inboxCovered(r, b(132, 2862, 2926), b(133, 2926, 2940)), "consumed by 132, anchored by 133");
  assert.ok(inboxCovered({ ...r, consumedBy: undefined, hostBatch: 132 }, b(132, 2862, 2926), b(132, 2862, 2926)), "same batch");
  assert.ok(!inboxCovered(r, b(132, 2880, 2926), b(133, 2926, 2940)), "header before the consuming batch's range");
  assert.ok(!inboxCovered({ ...r, consumedBy: 134 }, b(134, 2862, 2926), b(133, 2926, 2940)), "anchor older than the consuming batch");
  assert.ok(!inboxCovered(r, b(132, 2862, 2926, "rejected"), b(133, 2926, 2940)), "consuming batch rejected");
  assert.ok(!inboxCovered(r, b(132, 2862, 2926), b(133, 2926, 2940, "finalized", "cd".repeat(32))), "anchored root differs");
  assert.ok(!inboxCovered(r, b(131, 2862, 2926), b(133, 2926, 2940)), "batch facts for the wrong index");
});

// ---- a fraud alert fails the receipt even when settlement is fine -----------

const OP = "qor1operatorxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const WT = "qor1watchtowerxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const OUT = "qor1outsiderxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

function post(seq: number, poster: string, payload: Uint8Array): Entry {
  return { seq, height: seq, poster, payload };
}

test("a member fraud alert fails noFraudAlert; an outsider or another batch does not", () => {
  const kp = ml_dsa87.keygen(randomBytes(32));
  const alert: Alert = {
    v: 1, chainId: "qorechain-diana", host: "setoff-1", market: "hb-1", n: 3, headerSeq: 2890,
    claimedStateRoot: "d37a431d", honestStateRoot: "9f0294df",
    claimedFillsRoot: "fc09b08a", honestFillsRoot: "de903163",
    watchtower: WT,
  };
  const header: Header = {
    v: 1, chainId: "qorechain-diana", host: "setoff-1", market: "hb-1", n: 3,
    from: 2880, to: 2890, prevStateRoot: "aa", stateRoot: "d37a431d", fillsRoot: "fc09b08a",
    fills: 1, payouts: 0, bodyHash: "bb",
  };
  const receipt = { n: 3, market: "hb-1", members: [OP, WT] };
  const signed = (kind: "alert" | "header", json: Alert | Header) => encodeSigned(kind, json, kp.secretKey);

  // Batch 3 on testnet: settled and signed, but the watchtower's alert makes the receipt invalid.
  const caught = hushbookPosts([post(2892, WT, signed("alert", alert))]);
  assert.equal(hasMemberFraudAlert(receipt, caught), true, "member alert for this batch");
  const checks = { hostSettlement: true, inboxInclusion: true, postedByOperator: true, operatorSignature: true, noFraudAlert: !hasMemberFraudAlert(receipt, caught) };
  assert.equal(Object.values(checks).every(Boolean), false, "one failed check makes the receipt NOT VALID");
  assert.equal(checks.noFraudAlert, false);

  assert.equal(hasMemberFraudAlert(receipt, hushbookPosts([post(2892, OUT, signed("alert", alert))])), false, "an outsider is not a member");
  assert.equal(hasMemberFraudAlert(receipt, hushbookPosts([post(2892, WT, signed("alert", { ...alert, n: 2 }))])), false, "alert for another batch");
  assert.equal(hasMemberFraudAlert(receipt, hushbookPosts([post(2892, WT, signed("alert", { ...alert, market: "hb-other" }))])), false, "alert for another market");
  assert.equal(hasMemberFraudAlert(receipt, hushbookPosts([post(2891, OP, signed("header", header))])), false, "a signed header is not an alert");
  assert.equal(hasMemberFraudAlert(receipt, hushbookPosts([post(2893, "qor1someone", new Uint8Array([1, 2, 3]))])), false, "non-Hushbook bytes are ignored");
  assert.equal(hasMemberFraudAlert(receipt, []), false, "silence means no alert");
});
