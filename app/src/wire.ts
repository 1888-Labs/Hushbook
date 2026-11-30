// What Hushbook writes into the host rollup's inbox.
//
// Every post starts with "HSHB" | version, so qledger-v1 (whose transactions
// start with 0x01) treats it as a no-op: the host ledger ignores it, the chain
// still orders and commits it, and it is part of the inbox range that the next
// host batch settles.
//
//   SEALED  "HSHB" 01 01 | u8 len | market | envelope       a trader's order, cancel, withdraw request
//   BODY    "HSHB" 01 03 | u8 len | market | be32 n | envelope   batch n's fills, sealed to the watchtowers
//   HEADER  "HSHB" 01 02 | be16 len | json | ML-DSA-87 signature   batch n's public header
//   ALERT   "HSHB" 01 04 | be16 len | json | ML-DSA-87 signature   a watchtower's fraud alert
//   GENESIS "HSHB" 01 05 | be16 len | json | ML-DSA-87 signature   the market's parameters
//
// The poster of a post is authenticated by the chain (hybrid secp256k1 +
// ML-DSA-87 transaction), so a sealed order needs no extra signature: the
// trader is the poster. Headers, alerts and the genesis are signed again with
// the poster's registered ML-DSA-87 key so they stay verifiable outside the
// chain (a receipt, a court, another chain).
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes, openEnvelope, sealEnvelope } from "@qorechain/rdk";
import { CHAIN_ID, HOST } from "./config.ts";

const MAGIC = new TextEncoder().encode("HSHB");
const VERSION = 1;
export const KIND = { sealed: 1, header: 2, body: 3, alert: 4, genesis: 5 } as const;
type SignedKind = "header" | "alert" | "genesis";
/** The largest post the chain can still put in a qledger fraud proof. Stay under it. */
export const MAX_POST = 6 * 1024;

const utf8 = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const be16 = (n: number) => new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
const be32 = (n: number) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
const pre = (kind: number) => cat(MAGIC, new Uint8Array([VERSION, kind]));

function checkSize(b: Uint8Array): Uint8Array {
  if (b.length > MAX_POST) throw new Error(`hushbook post is ${b.length} bytes; the limit is ${MAX_POST}`);
  return b;
}

// ---------------------------------------------------------------------------
// Messages

/** What a trader seals. The trader is the post's (chain-authenticated) poster. */
export type Intent =
  | { type: "order"; id: string; side: "yes" | "no"; price: number; size: number }
  | { type: "cancel"; id: string }
  | { type: "withdraw"; amount: number }
  | { type: "resolve"; outcome: "yes" | "no" };

export interface Genesis {
  v: 1;
  chainId: string;
  host: string;
  market: string;
  question: string;
  operator: string;
  /** The venue's qledger-v1 account id (hex): deposits to it fund Hushbook. */
  venue: string;
  /** Addresses whose registered ML-KEM-1024 keys every sealed post is sealed to. */
  members: string[];
}

export interface Header {
  v: 1;
  chainId: string;
  host: string;
  market: string;
  n: number;
  /** Inbox range applied: entries from+1 .. to. */
  from: number;
  to: number;
  prevStateRoot: string;
  stateRoot: string;
  fillsRoot: string;
  fills: number;
  payouts: number;
  /** SHA-256 of the sealed body post of this batch. */
  bodyHash: string;
}

export interface Alert {
  v: 1;
  chainId: string;
  host: string;
  market: string;
  n: number;
  /** The inbox sequence of the header the alert is about. */
  headerSeq: number;
  claimedStateRoot: string;
  honestStateRoot: string;
  claimedFillsRoot: string;
  honestFillsRoot: string;
  /** The first fill that differs, as the operator claimed it and as it should be. */
  claimedFill?: unknown;
  honestFill?: unknown;
  watchtower: string;
}

export type Decoded =
  | { kind: "sealed"; market: string; envelope: Uint8Array }
  | { kind: "body"; market: string; n: number; envelope: Uint8Array }
  | { kind: "header"; json: Header; signed: Uint8Array; signature: Uint8Array }
  | { kind: "alert"; json: Alert; signed: Uint8Array; signature: Uint8Array }
  | { kind: "genesis"; json: Genesis; signed: Uint8Array; signature: Uint8Array };

// ---------------------------------------------------------------------------
// Sealing (ML-KEM-1024 envelopes from the RDK)

/**
 * Plaintexts are padded with spaces to a multiple of this many bytes before
 * sealing, so the ciphertext length does not reveal an order's side, price or
 * size (a 2-share order and a 999,999-share order seal to the same length).
 * JSON.parse ignores the trailing spaces, so older posts still decode.
 */
export const SEAL_PAD = 256;

export function pad(json: string): Uint8Array {
  const b = utf8(json);
  const len = Math.ceil(Math.max(b.length, 1) / SEAL_PAD) * SEAL_PAD;
  const out = new Uint8Array(len).fill(0x20);
  out.set(b);
  return out;
}

export function seal(recipients: { member: string; encapsulationKey: Uint8Array | string }[], plaintext: unknown): Uint8Array {
  return sealEnvelope({ chainId: CHAIN_ID, rollupId: HOST, epoch: 0, recipients, plaintext: pad(JSON.stringify(plaintext)) });
}

export function unseal<T>(envelope: Uint8Array, member: string, kemSeed: string): T {
  return JSON.parse(text(openEnvelope({ envelope, chainId: CHAIN_ID, rollupId: HOST, member, decapsulationKey: kemSeed }))) as T;
}

// ---------------------------------------------------------------------------
// Encoding

export function encodeSealed(market: string, envelope: Uint8Array): Uint8Array {
  const m = utf8(market);
  return checkSize(cat(pre(KIND.sealed), new Uint8Array([m.length]), m, envelope));
}

export function encodeBody(market: string, n: number, envelope: Uint8Array): Uint8Array {
  const m = utf8(market);
  return checkSize(cat(pre(KIND.body), new Uint8Array([m.length]), m, be32(n), envelope));
}

const signContext = (kind: SignedKind) => utf8(`hushbook/v1/${kind}`);

export function encodeSigned(kind: SignedKind, json: Header | Alert | Genesis, secretKey: Uint8Array): Uint8Array {
  const body = utf8(JSON.stringify(json));
  const signature = ml_dsa87.sign(body, secretKey, { context: signContext(kind) });
  return checkSize(cat(pre(KIND[kind]), be16(body.length), body, signature));
}

export function verifySigned(d: { kind: SignedKind; signed: Uint8Array; signature: Uint8Array }, publicKey: Uint8Array | string): boolean {
  const pk = typeof publicKey === "string" ? hexToBytes(publicKey) : publicKey;
  try {
    return ml_dsa87.verify(d.signature, d.signed, pk, { context: signContext(d.kind) });
  } catch {
    return false;
  }
}

/** Decode a Hushbook post; undefined for anything else in the inbox. */
export function decode(b: Uint8Array): Decoded | undefined {
  if (b.length < 7 || !MAGIC.every((x, i) => b[i] === x) || b[4] !== VERSION) return undefined;
  const kind = b[5];
  try {
    if (kind === KIND.sealed || kind === KIND.body) {
      const ml = b[6]!;
      const market = text(b.slice(7, 7 + ml));
      let p = 7 + ml;
      if (kind === KIND.sealed) return { kind: "sealed", market, envelope: b.slice(p) };
      const n = new DataView(b.buffer, b.byteOffset).getUint32(p, false);
      p += 4;
      return { kind: "body", market, n, envelope: b.slice(p) };
    }
    const names: Record<number, SignedKind> = { [KIND.header]: "header", [KIND.alert]: "alert", [KIND.genesis]: "genesis" };
    const name = names[kind!];
    if (!name) return undefined;
    const len = (b[6]! << 8) | b[7]!;
    const signed = b.slice(8, 8 + len);
    const signature = b.slice(8 + len);
    return { kind: name, json: JSON.parse(text(signed)), signed, signature } as Decoded;
  } catch {
    return undefined;
  }
}

export const postHash = (b: Uint8Array) => bytesToHex(sha256(b));
