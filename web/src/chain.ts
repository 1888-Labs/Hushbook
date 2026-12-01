// Everything the viewer shows is read live from QoreChain testnet and checked
// in the browser. Nothing here holds a key: sealed orders stay sealed.
import { bytesToHex, createRdkClient, decodeQledgerDeposit, fetchQledgerEntries, hexToBytes, verifySettlementReceipt } from "@qorechain/rdk";
import { sha256 } from "@noble/hashes/sha256";
import { decode, verifySigned, type Alert, type Decoded, type Genesis, type Header } from "../../app/src/wire.ts";
import { CHAIN_ID, GENESIS_SEQ, HOST, MARKET, REST_NODES, RPC_NODES } from "./config.ts";

// Reads fail over between the two public nodes, like the CLI does.
const failover: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const base = REST_NODES.find((n) => url.startsWith(n));
  if (!base) return fetch(input, init);
  let last: unknown;
  for (let i = 0; i < REST_NODES.length * 3; i++) {
    const node = REST_NODES[i % REST_NODES.length]!;
    try {
      const res = await fetch(node + url.slice(base.length), { ...init, signal: AbortSignal.timeout(20_000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`${node} answered ${res.status}`);
      return res;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 300 * i));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
};

export const rdk = createRdkClient({ network: "testnet", endpoints: { rest: REST_NODES[0], rpc: RPC_NODES[0] }, fetch: failover });
export const rest = rdk.rest;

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
  sigOk: boolean;
  alert?: { a: Alert; seq: number; height: number; sigOk: boolean; by: string };
  host?: HostBatch;
}

export interface Snapshot {
  genesis: Genesis;
  genesisOk: boolean;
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

let entriesCache: Entry[] = [];

/** Inbox entries GENESIS_SEQ..head, checked by the RDK against the chain's inbox accumulator. */
async function entries(head: number): Promise<Entry[]> {
  const have = entriesCache.length ? entriesCache[entriesCache.length - 1]!.seq : GENESIS_SEQ - 1;
  if (head > have) {
    const accFrom = (await rest.getPostedData(HOST, have)).inboxAcc;
    const got = await fetchQledgerEntries(rest, { chainId: CHAIN_ID, rollupId: HOST, from: have, to: head, accFrom });
    got.forEach((e, i) => entriesCache.push({ seq: have + 1 + i, height: Number(e.height), poster: e.poster, payload: e.payload }));
  }
  return entriesCache;
}

export async function load(progress: (s: string) => void): Promise<Snapshot> {
  progress("reading the host rollup's inbox");
  const [inbox, latest, tip] = await Promise.all([
    rest.getInbox(HOST),
    rest.getLatestBatch(HOST).catch(() => undefined),
    rest.getLatestHeight().catch(() => 0),
  ]);
  const head = Number(inbox.headSequence);
  progress(`fetching inbox entries ${GENESIS_SEQ}..${head} and checking the accumulator`);
  const all = await entries(head);

  const g0 = decode(all[0]!.payload);
  if (!g0 || g0.kind !== "genesis" || g0.json.market !== MARKET) throw new Error(`inbox entry ${GENESIS_SEQ} is not the ${MARKET} genesis`);
  const genesis = g0.json;
  progress("verifying ML-DSA-87 signatures against the chain's PQC registry");
  const opKey = await pqcKey(genesis.operator);
  const genesisOk = verifySigned(g0, opKey) && all[0]!.poster === genesis.operator;

  const items: Item[] = [];
  for (const e of all) {
    if (e.poster.startsWith("deposit:")) {
      const dep = decodeQledgerDeposit(e.payload);
      if (dep && bytesToHex(dep.account) === genesis.venue) items.push({ type: "deposit", e, trader: e.poster.slice(8), amount: BigInt(dep.amount) });
      continue;
    }
    const post = decode(e.payload);
    if (!post) continue;
    const m = post.kind === "sealed" || post.kind === "body" ? post.market : post.json.market;
    if (m !== genesis.market) continue;
    let sigOk: boolean | undefined;
    if (post.kind === "header" || post.kind === "genesis") sigOk = e.poster === genesis.operator && verifySigned(post, opKey);
    if (post.kind === "alert") sigOk = genesis.members.includes(e.poster) && verifySigned(post, await pqcKey(e.poster));
    items.push({ type: "post", e, post, sigOk });
  }

  progress("matching batches to host rollup settlement");
  const hostBatches = (await rest.listBatches(HOST, { startIndex: 0 })).map((b) => toHost(b as unknown as Record<string, unknown>));
  const batches: BatchView[] = [];
  for (const it of items) {
    if (it.type !== "post" || it.post.kind !== "header") continue;
    const h = it.post.json;
    const host = hostBatches.find((b) => b.inboxStart < it.e.seq && it.e.seq <= b.inboxEnd && !/REJECT/i.test(b.status));
    batches.push({ header: h, seq: it.e.seq, height: it.e.height, sigOk: !!it.sigOk, host });
  }
  for (const it of items) {
    if (it.type !== "post" || it.post.kind !== "alert" || !it.sigOk) continue;
    const a = it.post.json;
    const b = batches.find((x) => x.header.n === a.n && x.seq === a.headerSeq);
    if (b && !b.alert) b.alert = { a, seq: it.e.seq, height: it.e.height, sigOk: true, by: it.e.poster };
  }

  const height = Number(tip || all[all.length - 1]?.height || 0);
  return { genesis, genesisOk, head, height, items, batches, hostBatches, hostLatest: latest ? toHost(latest as unknown as Record<string, unknown>) : undefined };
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

const hex = (x: string | Uint8Array) => (typeof x === "string" ? x.replace(/^0x/, "").toLowerCase() : bytesToHex(x));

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
  checks.push(["inboxInclusion", covered, `inbox entry ${r.headerSeq} lies inside host batch ${by}${by !== r.hostBatch ? `, anchored by ${r.hostBatch}` : ""}`]);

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
