// Offline tests: no network, no funds. They run the real wire format, real
// ML-KEM-1024 envelopes, real ML-DSA-87 signatures and the real Rust engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { bytesToHex, encodeQledgerDeposit, kemKeypairFromSeed } from "@qorechain/rdk";
import { runEngine } from "../src/engine.ts";
import { toEvents, type Entry } from "../src/inbox.ts";
import { decode, encodeSealed, encodeSigned, MAX_POST, postHash, seal, verifySigned, type Genesis, type Header, type Intent } from "../src/wire.ts";

const OP = "qor1operatorxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const WT = "qor1watchtowerxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const ANA = "qor1anaxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const BEN = "qor1benxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

const opSeed = bytesToHex(randomBytes(64));
const wtSeed = bytesToHex(randomBytes(64));
const outsiderSeed = bytesToHex(randomBytes(64));
const recips = [
  { member: OP, encapsulationKey: kemKeypairFromSeed(opSeed).publicKey },
  { member: WT, encapsulationKey: kemKeypairFromSeed(wtSeed).publicKey },
];
const venue = bytesToHex(randomBytes(32));
const g: Genesis = { v: 1, chainId: "qorechain-diana", host: "setoff-1", market: "hb-test", question: "Test?", operator: OP, venue, members: [OP, WT] };

let seq = 100;
const deposit = (who: string, uqor: number): Entry => ({ seq: ++seq, height: seq, poster: `deposit:${who}`, payload: encodeQledgerDeposit(venue, uqor) });
const sealed = (who: string, it: Intent): Entry => ({ seq: ++seq, height: seq, poster: who, payload: encodeSealed(g.market, seal(recips, it)) });

const entries: Entry[] = [
  deposit(ANA, 3_000_000),
  deposit(BEN, 3_000_000),
  { seq: ++seq, height: seq, poster: ANA, payload: new Uint8Array([1, 2, 3]) }, // someone else's host traffic
  sealed(ANA, { type: "order", id: "a1", side: "no", price: 50, size: 2 }),
  sealed(BEN, { type: "order", id: "b1", side: "yes", price: 60, size: 2 }),
  sealed(BEN, { type: "withdraw", amount: 1_000_000 }),
];

test("sealed posts stay under the host's post limit", () => {
  for (const e of entries) assert.ok(e.payload.length <= MAX_POST, `${e.payload.length} bytes`);
});

test("operator and watchtower derive the same events; an outsider derives none", () => {
  const a = toEvents(entries, g, { address: OP, kemSeed: opSeed });
  const b = toEvents(entries, g, { address: WT, kemSeed: wtSeed });
  assert.deepEqual(a.events, b.events);
  assert.equal(a.events.length, 5);
  assert.deepEqual(a.events[2], { type: "order", seq: 104, trader: ANA, id: "a1", side: "no", price: 50, size: 2 });
  const outsider = toEvents(entries, g, { address: "qor1outsider", kemSeed: outsiderSeed });
  assert.equal(outsider.events.filter((e) => e.type !== "deposit").length, 0, "the public cannot read orders");
});

test("an honest replay agrees and a skimming operator is caught", () => {
  const { events } = toEvents(entries, g, { address: WT, kemSeed: wtSeed });
  const init = { id: g.market, question: g.question, operator: OP };
  const honest = runEngine({ init, events });
  const replay = runEngine({ init, events });
  const evil = runEngine({ init, events, mode: { skim: 2 } });
  assert.equal(honest.state_root, replay.state_root);
  assert.equal(honest.fills.length, 1);
  assert.equal(honest.fills[0]!.price, 50);
  assert.deepEqual(honest.payouts, [{ seq: 106, trader: BEN, amount: 1_000_000 }]);
  assert.notEqual(evil.state_root, honest.state_root);
  assert.equal(evil.fills[0]!.skim, 2 * 10_000 * 2);
  assert.equal(evil.total_held, honest.total_held, "a skim moves money; it does not create it");
});

test("signed headers verify only with the right key and the exact bytes", () => {
  const kp = ml_dsa87.keygen(randomBytes(32));
  const other = ml_dsa87.keygen(randomBytes(32));
  const h: Header = { v: 1, chainId: g.chainId, host: g.host, market: g.market, n: 1, from: 100, to: 106, prevStateRoot: "aa", stateRoot: "bb", fillsRoot: "cc", fills: 1, payouts: 1, bodyHash: postHash(new Uint8Array([9])) };
  const bytes = encodeSigned("header", h, kp.secretKey);
  assert.ok(bytes.length <= MAX_POST);
  const d = decode(bytes)!;
  assert.equal(d.kind, "header");
  assert.ok(d.kind === "header" && verifySigned(d, kp.publicKey));
  assert.ok(d.kind === "header" && !verifySigned(d, other.publicKey));
  const tampered = bytes.slice();
  tampered[20] ^= 1;
  const t = decode(tampered);
  assert.ok(!t || (t.kind === "header" && !verifySigned(t, kp.publicKey)));
  // A header signature is not valid as an alert (domain separation).
  assert.ok(d.kind === "header" && !verifySigned({ ...d, kind: "alert" }, kp.publicKey));
});

test("sealed intents have the same length whatever their contents", () => {
  const small = encodeSealed(g.market, seal(recips, { type: "order", id: "x", side: "yes", price: 1, size: 1 }));
  const big = encodeSealed(g.market, seal(recips, { type: "order", id: "order-with-a-longer-id-0123456", side: "no", price: 99, size: 999_999 }));
  const cancel = encodeSealed(g.market, seal(recips, { type: "cancel", id: "x" }));
  const withdraw = encodeSealed(g.market, seal(recips, { type: "withdraw", amount: 123_456_789 }));
  assert.equal(small.length, big.length);
  assert.equal(small.length, cancel.length, "an observer cannot tell an order from a cancel");
  assert.equal(small.length, withdraw.length, "or from a withdrawal request");
});

test("non-Hushbook bytes are ignored", () => {
  assert.equal(decode(new Uint8Array([1, 1, 2, 3])), undefined);
  assert.equal(decode(encodeQledgerDeposit(venue, 5)), undefined);
});
