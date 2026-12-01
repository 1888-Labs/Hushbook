// Everything the viewer shows is read live from QoreChain testnet and checked
// in the browser. Nothing here holds a key: sealed orders stay sealed.
import { bytesToHex, createRdkClient, decodeQledgerDeposit, fetchQledgerEntries, hexToBytes, inboxAccumulate, postedDataHash, verifySettlementReceipt } from "@qorechain/rdk";
import { sha256 } from "@noble/hashes/sha256";
import { decode, verifySigned, type Alert, type Decoded, type Genesis, type Header } from "../../app/src/wire.ts";
import { sleep } from "../../app/src/seq.ts";
import { CHAIN_ID, GENESIS_SEQ, HOST, MARKET, REST_NODES, RPC_NODES } from "./config.ts";

// Reads fail over between the two public nodes, like the CLI does.
const ATTEMPTS = REST_NODES.length * 3;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

const failover: typeof fetch = async (input, init) => {
  const url = urlOf(input);
  const base = REST_NODES.find((n) => url.startsWith(n));
  if (!base) return fetch(input, init);
  const path = url.slice(base.length);
  // Bounded by ATTEMPTS: try the next node after a short back-off.
  const attempt = async (i: number): Promise<Response> => {
    const node = REST_NODES[i % REST_NODES.length]!;
    try {
      const res = await fetch(node + path, { ...init, signal: AbortSignal.timeout(20_000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`${node} answered ${res.status}`);
      return res;
    } catch (e) {
      if (i + 1 >= ATTEMPTS) throw e instanceof Error ? e : new Error(String(e));
      await sleep(300 * i);
      return attempt(i + 1);
    }
  };
  return attempt(0);
};

export const rdk = createRdkClient({ network: "testnet", endpoints: { rest: REST_NODES[0], rpc: RPC_NODES[0] }, fetch: failover });
export const rest = rdk.rest;

const hex = (x: string | Uint8Array) => (typeof x === "string" ? x.replace(/^0x/, "").toLowerCase() : bytesToHex(x));

export interface Entry {
  seq: number;
  height: number;
  poster: string;
  payload: Uint8Array;
}

export type Item =
  | { type: "deposit"; e: Entry; trader: string; amount: bigint }
  | { type: "post"; e: Entry; post: Decoded; sigOk?: boolean };

export interface HostBatch {
  batchIndex: number;
  inboxStart: number;
  inboxEnd: number;
  status: string;
  stateRoot: string;
  submittedAt?: number;
  finalizedAt?: number;
}

export interface BatchView {
  header: Header;
  seq: number;
  height: number;
  sigOk?: boolean;
  alert?: { a: Alert; seq: number; height: number; sigOk?: boolean; by: string };
  host?: HostBatch;
}

export interface Snapshot {
  /** false: drawn from the shipped snapshot, nothing checked against the chain yet. */
  verified: boolean;
  genesis: Genesis;
  genesisOk?: boolean;
  head: number;
  height: number;
  items: Item[];
  batches: BatchView[];
  hostLatest?: HostBatch;
  hostBatches: HostBatch[];
}

const keyCache = new Map<string, Promise<string>>();
export function pqcKey(address: string): Promise<string> {
  if (!keyCache.has(address)) keyCache.set(address, rest.getPqcAccount(address).then((p) => p.publicKey));
  return keyCache.get(address)!;
}

const toHost = (b: Record<string, unknown>): HostBatch => ({
  batchIndex: Number(b.batchIndex),
  inboxStart: Number(b.inboxStart),
  inboxEnd: Number(b.inboxEnd),
  status: String(b.status),
  stateRoot: String(b.stateRoot),
  submittedAt: b.submittedAt === undefined ? undefined : Number(b.submittedAt),
  finalizedAt: b.finalizedAt === undefined ? undefined : Number(b.finalizedAt),
});

// Inbox entries the viewer knows: Hushbook posts and venue deposits only
// (everything else in the host inbox is someone else's). `knownTo` is the last
// inbox sequence they have been checked through.
let known: Entry[] = [];
let knownTo = 0;
let knownAcc = "";

const keep = (poster: string, payload: Uint8Array) => poster.startsWith("deposit:") || !!decode(payload);

interface SnapshotFile {
  chainId: string;
  host: string;
  from: number;
  to: number;
  entries: ({ h: number; p: string; d: string } | { h: number; p: string; dh: string })[];
}

/**
 * The shipped snapshot (web/public/inbox-snapshot.json), checked against the
 * chain: recompute the inbox accumulator over every entry and compare it with
 * the one QoreChain stores. Two small reads instead of a search over every
 * transaction the host ever had. A stale or edited snapshot fails here.
 */
let snapFile: Promise<SnapshotFile> | undefined;
const snapshotFile = () =>
  (snapFile ??= fetch(`${import.meta.env.BASE_URL}inbox-snapshot.json`).then((r) => r.json() as Promise<SnapshotFile>));

function snapshotEntries(snap: SnapshotFile): Entry[] {
  const out: Entry[] = [];
  snap.entries.forEach((x, i) => {
    if ("d" in x) {
      const payload = hexToBytes(x.d);
      if (keep(x.p, payload)) out.push({ seq: snap.from + 1 + i, height: x.h, poster: x.p, payload });
    }
  });
  return out;
}

async function fromSnapshot(progress: (s: string) => void) {
  const snap = await snapshotFile();
  if (snap.chainId !== CHAIN_ID || snap.host !== HOST || snap.from !== GENESIS_SEQ - 1) throw new Error("the inbox snapshot is for another market");
  progress(`checking inbox ${snap.from + 1}..${snap.to} against the chain's inbox accumulator`);
  const [accFrom, want] = await Promise.all([rest.getPostedData(HOST, snap.from), rest.getPostedData(HOST, snap.to)]);
  let acc: string | Uint8Array = accFrom.inboxAcc;
  snap.entries.forEach((x, i) => {
    acc = inboxAccumulate({ chainId: CHAIN_ID, rollupId: HOST, prevAcc: acc, sequence: BigInt(snap.from + 1 + i), height: BigInt(x.h), poster: x.p,
      dataHash: "d" in x ? postedDataHash(hexToBytes(x.d)) : hexToBytes(x.dh) });
  });
  if (hex(acc) !== hex(want.inboxAcc)) throw new Error(`the inbox snapshot does not match the chain's accumulator at ${snap.to}`);
  known = snapshotEntries(snap);
  knownTo = snap.to;
  knownAcc = hex(want.inboxAcc);
}

/**
 * Entries posted after the snapshot, read live and checked by the RDK against
 * the accumulator. Slow on a busy node (it searches the host's transactions),
 * so the page runs it in the background. Returns how many new entries matter.
 */
export async function sync(): Promise<{ head: number; added: number }> {
  const head = Number((await rest.getInbox(HOST)).headSequence);
  if (head <= knownTo) return { head, added: 0 };
  const got = await fetchQledgerEntries(rest, { chainId: CHAIN_ID, rollupId: HOST, from: knownTo, to: head, accFrom: knownAcc });
  let added = 0;
  got.forEach((e, i) => {
    if (!keep(e.poster, e.payload)) return;
    known.push({ seq: knownTo + 1 + i, height: Number(e.height), poster: e.poster, payload: e.payload });
    added++;
  });
  knownTo = head;
  knownAcc = (await rest.getPostedData(HOST, head)).inboxAcc;
  return { head, added };
}

/** First paint: the snapshot as shipped, before anything is checked (no network but one static file). */
export async function preview(): Promise<Snapshot> {
  const snap = await snapshotFile();
  return build(snapshotEntries(snap), snap.to, undefined);
}

/** The page as verified against the chain. */
export async function load(progress: (s: string) => void): Promise<Snapshot> {
  if (!known.length) await fromSnapshot(progress);
  progress("reading the host rollup and the chain's PQC key registry");
  const g = decode(known[0]!.payload);
  const [latest, tip, listed] = await Promise.all([
    rest.getLatestBatch(HOST).catch(() => undefined),
    rest.getLatestHeight().catch(() => 0),
    rest.listBatches(HOST, { startIndex: 0 }),
    g && g.kind === "genesis" ? pqcKey(g.json.operator) : undefined,
  ]);
  return build(known, knownTo, { latest, tip, listed });
}

type ChainFacts = { latest: unknown; tip: number; listed: unknown[] };

type Keys = { operator?: string; members: Map<string, string> };

/** One inbox entry as the viewer shows it; undefined when it is not part of this market. */
function toItem(e: Entry, genesis: Genesis, keys: Keys | undefined): Item | undefined {
  if (e.poster.startsWith("deposit:")) {
    const dep = decodeQledgerDeposit(e.payload);
    return dep && bytesToHex(dep.account) === genesis.venue ? { type: "deposit", e, trader: e.poster.slice(8), amount: BigInt(dep.amount) } : undefined;
  }
  const post = decode(e.payload);
  if (!post) return undefined;
  const m = post.kind === "sealed" || post.kind === "body" ? post.market : post.json.market;
  if (m !== genesis.market) return undefined;
  return { type: "post", e, post, sigOk: signatureOk(post, e.poster, genesis, keys) };
}

/** Signed posts checked against the chain's PQC registry; undefined until the keys are read. */
function signatureOk(post: Decoded, poster: string, genesis: Genesis, keys: Keys | undefined): boolean | undefined {
  if (!keys?.operator) return undefined;
  if (post.kind === "header" || post.kind === "genesis") return poster === genesis.operator && verifySigned(post, keys.operator);
  if (post.kind === "alert") {
    const key = keys.members.get(poster);
    return !!key && genesis.members.includes(poster) && verifySigned(post, key);
  }
  return undefined;
}

/** Each header with its host settlement and, if a watchtower objected, its alert. */
function batchesOf(items: Item[], hostBatches: HostBatch[]): BatchView[] {
  const batches: BatchView[] = [];
  for (const it of items) {
    if (it.type !== "post" || it.post.kind !== "header") continue;
    const seq = it.e.seq;
    const host = hostBatches.find((b) => b.inboxStart < seq && seq <= b.inboxEnd && !/REJECT/i.test(b.status));
    batches.push({ header: it.post.json, seq, height: it.e.height, sigOk: it.sigOk, host });
  }
  for (const it of items) {
    // Before verification an alert is shown as pending; after it, only a valid one counts.
    if (it.type !== "post" || it.post.kind !== "alert" || it.sigOk === false) continue;
    const a = it.post.json;
    const b = batches.find((x) => x.header.n === a.n && x.seq === a.headerSeq);
    if (b && !b.alert) b.alert = { a, seq: it.e.seq, height: it.e.height, sigOk: it.sigOk, by: it.e.poster };
  }
  return batches;
}

async function build(all: Entry[], head: number, chain: ChainFacts | undefined): Promise<Snapshot> {
  const g0 = all[0] && decode(all[0].payload);
  if (g0?.kind !== "genesis" || g0.json.market !== MARKET) throw new Error(`inbox entry ${GENESIS_SEQ} is not the ${MARKET} genesis`);
  const genesis = g0.json;
  // Keys are independent reads: fetch the operator's and every member's together.
  let keys: Keys | undefined;
  if (chain) {
    const [operator, ...members] = await Promise.all([genesis.operator, ...genesis.members].map(pqcKey));
    keys = { operator, members: new Map(genesis.members.map((m, i) => [m, members[i]!])) };
  }
  const genesisOk = keys?.operator ? verifySigned(g0, keys.operator) && all[0]!.poster === genesis.operator : undefined;
  const items = all.map((e) => toItem(e, genesis, keys)).filter((x): x is Item => !!x);
  const hostBatches = (chain?.listed ?? []).map((b) => toHost(b as Record<string, unknown>));
  const height = Number(chain?.tip || all.at(-1)?.height || 0);
  const latest = chain?.latest ? toHost(chain.latest as Record<string, unknown>) : undefined;
  return { verified: !!chain, genesis, genesisOk, head, height, items, batches: batchesOf(items, hostBatches), hostBatches, hostLatest: latest };
}

// ---------------------------------------------------------------------------
// Receipts: the same five checks as app/src/receipt.ts, run in the browser.

export interface Receipt {
  kind: string;
  chainId: string;
  host: string;
  market: string;
  operator: string;
  members: string[];
  n: number;
  header: Header;
  headerSeq: number;
  headerPost: string;
  hostBatch: number;
  consumedBy?: number;
  hostReceipt: Parameters<typeof verifySettlementReceipt>[0];
}


export async function verifyReceipt(r: Receipt, snap: Snapshot) {
  const checks: [string, boolean, string][] = [];
  const v = await verifySettlementReceipt(r.hostReceipt, { client: rdk });
  checks.push(["hostSettlement", v.valid && r.hostReceipt.rollupId === r.host && Number(r.hostReceipt.batchIndex) === r.hostBatch,
    `host batch ${r.hostBatch} is anchored on QoreChain and its anchor is ML-DSA signed`]);

  const hb = toHost((await rest.getBatch(r.host, r.hostBatch)) as unknown as Record<string, unknown>);
  const by = r.consumedBy ?? r.hostBatch;
  const cb = by === r.hostBatch ? hb : toHost((await rest.getBatch(r.host, by)) as unknown as Record<string, unknown>);
  const covered = cb.batchIndex === by && hb.batchIndex === r.hostBatch && by <= r.hostBatch && !/REJECT/i.test(cb.status) && !/REJECT/i.test(hb.status) &&
    cb.inboxStart < r.headerSeq && r.headerSeq <= cb.inboxEnd && hex(hb.stateRoot) === hex(String((r.hostReceipt as { stateRoot: string }).stateRoot));
  const anchoredBy = by === r.hostBatch ? "" : `, anchored by ${r.hostBatch}`;
  checks.push(["inboxInclusion", covered, `inbox entry ${r.headerSeq} lies inside host batch ${by}${anchoredBy}`]);

  const posted = await rest.getPostedData(r.host, r.headerSeq).catch(() => undefined);
  let bytes: Uint8Array;
  try { bytes = hexToBytes(r.headerPost); } catch { bytes = new Uint8Array(); }
  checks.push(["postedByOperator", !!posted && posted.poster === r.operator && hex(posted.dataHash) === bytesToHex(sha256(bytes)),
    "the chain records the operator as poster of these exact bytes"]);

  const d = decode(bytes);
  const key = await pqcKey(r.operator);
  checks.push(["operatorSignature", !!d && d.kind === "header" && verifySigned(d, key) && JSON.stringify(d.json) === JSON.stringify(r.header) && r.header.n === r.n,
    "ML-DSA-87 signature verifies against the operator's registered key"]);

  const alert = snap.items.some((x) => x.type === "post" && x.post.kind === "alert" && x.e.seq > r.headerSeq && r.members.includes(x.e.poster) && x.post.json.n === r.n && x.post.json.market === r.market);
  checks.push(["noFraudAlert", !alert, alert ? `a watchtower posted a signed fraud alert for batch ${r.n}` : `no watchtower has posted a fraud alert for batch ${r.n}`]);

  return { valid: checks.every((c) => c[1]), checks };
}
