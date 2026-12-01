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
type CacheMap = Record<string, { h: number; p: string; d: string }>;
let cache: CacheMap | undefined;
function loadCache(): CacheMap {
  if (cache) return cache;
  const loaded: CacheMap = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : {};
  cache = loaded;
  return loaded;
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
    const hi = missing.at(-1)!;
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

type Skipped = { seq: number; why: string };

function depositEvent(entry: Entry, venue: string): EngineEvent | undefined {
  const dep = decodeQledgerDeposit(entry.payload);
  if (!dep || bytesToHex(dep.account) !== venue) return undefined;
  return {
    type: "deposit",
    seq: entry.seq,
    trader: entry.poster.slice("deposit:".length),
    amount: Number(dep.amount),
  };
}

function intentEvent(entry: Entry, intent: Intent): EngineEvent | undefined {
  const trader = entry.poster;
  if (intent.type === "order" && typeof intent.id === "string" && intent.id.length <= 32 &&
      (intent.side === "yes" || intent.side === "no") && isInt(intent.price, 1, 99) && isInt(intent.size, 1, 1_000_000)) {
    return { type: "order", seq: entry.seq, trader, id: intent.id, side: intent.side, price: intent.price, size: intent.size };
  }
  if (intent.type === "cancel" && typeof intent.id === "string") {
    return { type: "cancel", seq: entry.seq, trader, id: intent.id };
  }
  if (intent.type === "withdraw" && isInt(intent.amount, 1, Number.MAX_SAFE_INTEGER)) {
    return { type: "withdraw", seq: entry.seq, trader, amount: intent.amount };
  }
  if (intent.type === "resolve" && (intent.outcome === "yes" || intent.outcome === "no")) {
    return { type: "resolve", seq: entry.seq, by: trader, outcome: intent.outcome };
  }
  return undefined;
}

function entryEvent(entry: Entry, g: Genesis, me: { address: string; kemSeed: string }): { event?: EngineEvent; skipped?: Skipped } {
  if (entry.poster.startsWith("deposit:")) return { event: depositEvent(entry, g.venue) };
  const decoded = decode(entry.payload);
  if (!decoded || decoded.kind !== "sealed" || decoded.market !== g.market) return {};
  try {
    const intent = unseal<Intent>(decoded.envelope, me.address, me.kemSeed);
    const event = intentEvent(entry, intent);
    return event ? { event } : { skipped: { seq: entry.seq, why: "malformed intent" } };
  } catch (err) {
    return { skipped: { seq: entry.seq, why: `cannot open: ${(err as Error).message}` } };
  }
}

/**
 * The engine events in a list of entries, as seen by `me` (the operator or a
 * watchtower, both envelope members). Deposits are host deposits into the
 * venue's account; everything else is a sealed post whose author is the
 * chain-authenticated poster.
 */
export function toEvents(entries: Entry[], g: Genesis, me: { address: string; kemSeed: string }) {
  const events: EngineEvent[] = [];
  const skipped: Skipped[] = [];
  for (const e of entries) {
    const result = entryEvent(e, g, me);
    if (result.event) events.push(result.event);
    if (result.skipped) skipped.push(result.skipped);
  }
  return { events, skipped };
}
