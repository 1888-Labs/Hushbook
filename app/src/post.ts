// Posting to the host inbox and keeping small JSON state files.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decodeRdkTxError, type RdkTxClient } from "@qorechain/rdk";
import { DIR, EXPLORER_TX, HOST, REST_NODES, RPC_NODES } from "./config.ts";
import { connect, rest, type Role } from "./keys.ts";
import { failoverFetch } from "./net.ts";
import { firstResult, sleep } from "./seq.ts";
import type { Genesis } from "./wire.ts";

type DeliverTxResponse = Awaited<ReturnType<RdkTxClient["postRollupData"]>>;

export const c = {
  b: (s: string) => `\x1b[1m${s}\x1b[0m`,
  g: (s: string) => `\x1b[32m${s}\x1b[0m`,
  r: (s: string) => `\x1b[31m${s}\x1b[0m`,
  y: (s: string) => `\x1b[33m${s}\x1b[0m`,
  d: (s: string) => `\x1b[2m${s}\x1b[0m`,
};
export const qor = (u: number | bigint | string) => `${(Number(u) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} QOR`;
export const short = (h: string) => (h.length > 20 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);

export function check(res: DeliverTxResponse, what: string): DeliverTxResponse {
  if (res.code !== 0) {
    const d = decodeRdkTxError({ code: res.code, codespace: (res as { codespace?: string }).codespace ?? "", rawLog: res.rawLog });
    throw new Error(`${what} refused: ${d.message} | ${res.rawLog ?? ""}`);
  }
  const where = c.d(`block ${res.height}  ${EXPLORER_TX}${res.transactionHash}`);
  console.log(`  ${c.g("ok")}  ${what}  ${where}`);
  return res;
}

/** The inbox sequence a post landed at, read from the tx's rdk_data_posted event. */
export function postedSeq(res: DeliverTxResponse): number {
  for (const ev of res.events ?? []) {
    if (ev.type !== "rdk_data_posted") continue;
    const a = Object.fromEntries(ev.attributes.map((x: { key: string; value: string }) => [x.key, x.value]));
    if (a.rollup_id === HOST && a.sequence) return Number(a.sequence);
  }
  throw new Error(`no rdk_data_posted event in ${res.transactionHash}`);
}

type Client = Awaited<ReturnType<typeof connect>>;
const clients = new Map<Role, Client>();
const nodeOf = new Map<Role, number>();
export async function client(role: Role) {
  if (!clients.has(role)) clients.set(role, await connect(role, nodeOf.get(role) ?? 0));
  return clients.get(role)!;
}

// ---- Broadcasting without duplicates ---------------------------------------
//
// A transaction can fail on the way out ("fetch failed", a timeout) and still
// land. Retrying blindly could post an order or a withdrawal twice. Cosmos
// account sequences make a safe retry possible: note the sequence before
// sending; on a network error, wait a few blocks and look up the transaction
// with exactly that sequence (tx.acc_seq). If it landed, that is the result.
// If not, the sequence is still free, so a retry through the other RPC node
// can only take that same slot: the two can never both land.

const LAND_WAIT_MS = Number(process.env.HUSHBOOK_LAND_WAIT_MS ?? 25_000);
const SEND_ATTEMPTS = Number(process.env.HUSHBOOK_SEND_ATTEMPTS ?? 4);

/** Errors where the transaction may or may not have reached the chain. */
export const isNetworkError = (e: unknown) =>
  /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|timed? ?out|was submitted but was not yet found|50[234]/i.test((e as Error)?.message ?? String(e));

export async function accountSequence(address: string): Promise<number> {
  const res = await failoverFetch(`${REST_NODES[0]}/cosmos/auth/v1beta1/accounts/${address}`);
  if (res.status === 404) return 0;
  const j = (await res.json()) as { account?: { sequence?: string; base_account?: { sequence?: string } } };
  return Number(j.account?.sequence ?? j.account?.base_account?.sequence ?? 0);
}

/** The committed transaction `address` signed with `sequence`, as a broadcast result, if any. */
export async function landedWithSequence(address: string, sequence: number): Promise<DeliverTxResponse | undefined> {
  const [t] = (await rest.searchTxs(`tx.acc_seq='${address}/${sequence}'`, { maxPages: 1 })) as Record<string, any>[];
  if (!t) return undefined;
  return {
    code: Number(t.code ?? 0), height: Number(t.height), txIndex: 0, transactionHash: String(t.txhash),
    events: t.events ?? [], rawLog: t.raw_log ?? "", msgResponses: [], gasUsed: BigInt(t.gas_used ?? 0), gasWanted: BigInt(t.gas_wanted ?? 0),
  } as unknown as DeliverTxResponse;
}

/** What `sendSafely` needs from the outside world (injected, so it can be tested offline). */
export interface SendDeps<R> {
  /** The account's next unused sequence on chain. */
  sequence(): Promise<number>;
  /** The committed transaction that used `seq`, if it is indexed. */
  landed(seq: number): Promise<R | undefined>;
  /** Sign and broadcast through the current node. */
  broadcast(): Promise<R>;
  /** Switch to the next node; returns its name. */
  failover(): string;
  log(s: string): void;
  sleep(ms: number): Promise<void>;
}

type Sent<R> = { res: R; late: boolean };

/**
 * After a network error on the broadcast with sequence `seq`: poll for up to
 * `waitMs` for a transaction that used it. Returns that transaction, or whether
 * the sequence was used by one that is not indexed yet.
 */
async function lookForLanding<R>(d: SendDeps<R>, seq: number, waitMs: number, pollMs: number): Promise<{ res?: R; used: boolean }> {
  let used = false;
  const polls = Array.from({ length: Math.ceil(waitMs / pollMs) }, (_, i) => i);
  const res = await firstResult(polls, async () => {
    await d.sleep(pollMs);
    const r = await d.landed(seq).catch(() => undefined);
    if (r) return r;
    if (!used) used = (await d.sequence().catch(() => seq)) > seq;
    return undefined;
  });
  if (res) return { res, used: true };
  const last = await d.landed(seq).catch(() => undefined);
  return { res: last, used };
}

/**
 * Broadcast at most once per account sequence. A network error is never retried
 * until the chain shows that the sequence noted before sending is still unused;
 * if it was used, that transaction is the result.
 */
export async function sendSafely<R>(d: SendDeps<R>, opts: { attempts?: number; waitMs?: number; pollMs?: number } = {}): Promise<Sent<R>> {
  const attempts = opts.attempts ?? SEND_ATTEMPTS;
  const waitMs = opts.waitMs ?? LAND_WAIT_MS;
  const pollMs = opts.pollMs ?? 5000;
  // Bounded by `attempts`; each attempt waits for the previous one to be settled.
  const attempt = async (n: number): Promise<Sent<R>> => {
    const seq = await d.sequence();
    try {
      return { res: await d.broadcast(), late: false };
    } catch (e) {
      if (!isNetworkError(e) || n >= attempts) throw e;
      d.log(`${(e as Error).message.split("\n")[0]}; looking for sequence ${seq} on chain`);
      const found = await lookForLanding(d, seq, waitMs, pollMs);
      if (found.res) return { res: found.res, late: true };
      if (found.used || (await d.sequence()) > seq) throw new Error(`sequence ${seq} was used but its transaction is not indexed yet: check the explorer before retrying`);
      d.log(`not on chain; resending through ${d.failover()}`);
      return attempt(n + 1);
    }
  };
  return attempt(1);
}

/** Sign and broadcast as `role` with `sendSafely`, then `check` the result. */
export async function send(role: Role, what: string, fn: (tx: Client["tx"]) => Promise<DeliverTxResponse>): Promise<DeliverTxResponse> {
  const address = (await client(role)).acct.address;
  const { res, late } = await sendSafely<DeliverTxResponse>({
    sequence: () => accountSequence(address),
    landed: (seq) => landedWithSequence(address, seq),
    broadcast: async () => fn((await client(role)).tx),
    failover: () => {
      const next = ((nodeOf.get(role) ?? 0) + 1) % RPC_NODES.length;
      nodeOf.set(role, next);
      clients.delete(role);
      return RPC_NODES[next]!;
    },
    log: (s) => console.log(c.y(`  ${what}: ${s}`)),
    sleep,
  });
  return check(res, late ? `${what} ${c.d("(landed despite the error)")}` : what);
}

/** Post bytes to the host inbox as `role`; returns the inbox sequence. */
export async function post(role: Role, data: Uint8Array, what: string): Promise<{ seq: number; hash: string }> {
  const size = c.d(`(${data.length} B)`);
  const res = await send(role, `${what} ${size}`, (tx) => tx.postRollupData({ rollupId: HOST, data }, { fee: "auto" }));
  return { seq: postedSeq(res), hash: res.transactionHash };
}

export function readJson<T>(name: string, fallback: T): T {
  const f = path.join(DIR, name);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as T) : fallback;
}
export function writeJson(name: string, v: unknown) {
  writeFileSync(path.join(DIR, name), JSON.stringify(v, null, 2), { mode: 0o600 });
}

export interface MarketFile {
  genesis: Genesis;
  genesisSeq: number;
}
export function market(): MarketFile {
  const m = readJson<MarketFile | null>("market.json", null);
  if (!m) throw new Error("no market yet: run  hushbook genesis");
  if (m.genesis.host !== HOST) throw new Error(`market.json is for host ${m.genesis.host}, but HUSHBOOK_HOST is ${HOST}`);
  return m;
}

/** The members' ML-KEM-1024 keys, read from the chain's KEM registry. */
export async function recipients(g: Genesis) {
  return Promise.all(
    g.members.map(async (member) => {
      const k = await rest.getKemKey(member);
      if (!k) throw new Error(`${member} has no ML-KEM key registered on chain: run  hushbook register`);
      return { member, encapsulationKey: k.publicKey };
    }),
  );
}
