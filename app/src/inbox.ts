// Reading the host rollup's inbox and turning Hushbook's part of it into engine
// events. Every entry is checked against the chain's inbox accumulator by the
// RDK before we see it, so a node cannot hide or reorder a post.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bytesToHex, decodeQledgerDeposit, fetchQledgerEntries, hexToBytes } from "@qorechain/rdk";
import { CHAIN_ID, DIR, HOST } from "./config.ts";
import type { EngineEvent } from "./engine.ts";
import { rest } from "./keys.ts";
import { decode, unseal, type Decoded, type Genesis, type Intent } from "./wire.ts";

export interface Entry {
  seq: number;
  height: number;
  poster: string;
  payload: Uint8Array;
}

// A small on-disk cache: entries never change once the chain has them.
const CACHE = path.join(DIR, `inbox-${HOST}.json`);
let cache: Record<string, { h: number; p: string; d: string }> | undefined;
function loadCache() {
  if (!cache) cache = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : {};
  return cache!;
}
function saveCache() {
  if (cache) writeFileSync(CACHE, JSON.stringify(cache));
}

const ZERO_ACC = "00".repeat(32);

/** Inbox entries from+1 .. to, in order. */
export async function readEntries(from: number, to: number): Promise<Entry[]> {
  if (to <= from) return [];
  const c = loadCache();
  const missing: number[] = [];
  for (let s = from + 1; s <= to; s++) if (!c[s]) missing.push(s);
  if (missing.length) {
    // Fetch the smallest range covering the gap.
    const lo = missing[0]! - 1;
    const hi = missing[missing.length - 1]!;
    const accFrom = lo === 0 ? ZERO_ACC : (await rest.getPostedData(HOST, lo)).inboxAcc;
    const got = await fetchQledgerEntries(rest, { chainId: CHAIN_ID, rollupId: HOST, from: lo, to: hi, accFrom });
    got.forEach((e, i) => {
      c[lo + 1 + i] = { h: Number(e.height), p: e.poster, d: bytesToHex(e.payload) };
    });
    saveCache();
  }
  const out: Entry[] = [];
  for (let s = from + 1; s <= to; s++) {
    const e = c[s]!;
    out.push({ seq: s, height: e.h, poster: e.p, payload: hexToBytes(e.d) });
  }
  return out;
}

export async function headSequence(): Promise<number> {
  return (await rest.getInbox(HOST)).headSequence;
}

/** A Hushbook post found in the inbox. */
export interface Found {
  entry: Entry;
  post: Decoded;
}

export function hushbookPosts(entries: Entry[]): Found[] {
  const out: Found[] = [];
  for (const entry of entries) {
    const post = decode(entry.payload);
    if (post) out.push({ entry, post });
  }
  return out;
}

const isInt = (n: unknown, lo: number, hi: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= lo && n <= hi;

/**
 * The engine events in a list of entries, as seen by `me` (the operator or a
 * watchtower, both envelope members). Deposits are host deposits into the
 * venue's account; everything else is a sealed post whose author is the
 * chain-authenticated poster.
 */
export function toEvents(entries: Entry[], g: Genesis, me: { address: string; kemSeed: string }) {
  const events: EngineEvent[] = [];
  const skipped: { seq: number; why: string }[] = [];
  for (const e of entries) {
    if (e.poster.startsWith("deposit:")) {
      const dep = decodeQledgerDeposit(e.payload);
      if (dep && bytesToHex(dep.account) === g.venue) {
        events.push({ type: "deposit", seq: e.seq, trader: e.poster.slice("deposit:".length), amount: Number(dep.amount) });
      }
      continue;
    }
    const d = decode(e.payload);
    if (!d || d.kind !== "sealed" || d.market !== g.market) continue;
    let it: Intent;
    try {
      it = unseal<Intent>(d.envelope, me.address, me.kemSeed);
    } catch (err) {
      skipped.push({ seq: e.seq, why: `cannot open: ${(err as Error).message}` });
      continue;
    }
    const trader = e.poster;
    if (it.type === "order" && typeof it.id === "string" && it.id.length <= 32 && (it.side === "yes" || it.side === "no") && isInt(it.price, 1, 99) && isInt(it.size, 1, 1_000_000)) {
      events.push({ type: "order", seq: e.seq, trader, id: it.id, side: it.side, price: it.price, size: it.size });
    } else if (it.type === "cancel" && typeof it.id === "string") {
      events.push({ type: "cancel", seq: e.seq, trader, id: it.id });
    } else if (it.type === "withdraw" && isInt(it.amount, 1, Number.MAX_SAFE_INTEGER)) {
      events.push({ type: "withdraw", seq: e.seq, trader, amount: it.amount });
    } else if (it.type === "resolve" && (it.outcome === "yes" || it.outcome === "no")) {
      events.push({ type: "resolve", seq: e.seq, by: trader, outcome: it.outcome });
    } else {
      skipped.push({ seq: e.seq, why: "malformed intent" });
    }
  }
  return { events, skipped };
}
