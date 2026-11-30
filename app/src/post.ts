// Posting to the host inbox and keeping small JSON state files.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decodeRdkTxError, type RdkTxClient } from "@qorechain/rdk";
import { DIR, EXPLORER_TX, HOST } from "./config.ts";
import { connect, rest, type Role } from "./keys.ts";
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
  console.log(`  ${c.g("ok")}  ${what}  ${c.d(`block ${res.height}  ${EXPLORER_TX}${res.transactionHash}`)}`);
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

const clients = new Map<Role, Awaited<ReturnType<typeof connect>>>();
export async function client(role: Role) {
  if (!clients.has(role)) clients.set(role, await connect(role));
  return clients.get(role)!;
}

/** Post bytes to the host inbox as `role`; returns the inbox sequence. */
export async function post(role: Role, data: Uint8Array, what: string): Promise<{ seq: number; hash: string }> {
  const { tx } = await client(role);
  const res = check(await tx.postRollupData({ rollupId: HOST, data }, { fee: "auto" }), `${what} ${c.d(`(${data.length} B)`)}`);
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
