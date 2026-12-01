// A Hushbook settlement receipt: one JSON file proving that Hushbook batch n
// is settled on QoreChain and that nobody has shown it to be fraudulent.
// Verification reads everything again from the chain; the file is not trusted.
//
//   hostSettlement   the host batch that consumed the header's inbox entry is
//                    anchored and ML-DSA-87 signed (RDK verifySettlementReceipt)
//   inboxInclusion   the header post lies inside that host batch's inbox range
//   postedByOperator the chain records the operator as the header's poster and
//                    the SHA-256 of the exact bytes in the receipt
//   operatorSignature the header's ML-DSA-87 signature verifies against the key
//                    the chain has registered for the operator
//   noFraudAlert     no member posted a fraud alert for batch n so far
import { buildSettlementReceipt, bytesToHex, hexToBytes, verifySettlementReceipt } from "@qorechain/rdk";
import { sha256 } from "@noble/hashes/sha256";
import { CHAIN_ID, HOST } from "./config.ts";
import { headSequence, hushbookPosts, readEntries, type Found } from "./inbox.ts";
import { rdk, rest } from "./keys.ts";
import { operatorState } from "./operator.ts";
import { c, market, short, writeJson } from "./post.ts";
import { firstResult } from "./seq.ts";
import { decode, verifySigned, type Header } from "./wire.ts";

export interface HushbookReceipt {
  kind: "hushbook-settlement-receipt/v1";
  chainId: string;
  host: string;
  market: string;
  operator: string;
  members: string[];
  n: number;
  header: Header;
  headerSeq: number;
  headerPost: string;
  /** The anchored host batch the receipt proves (at or after `consumedBy`). */
  hostBatch: number;
  /**
   * The host batch whose inbox range holds the header; absent means `hostBatch`.
   * Based batches consume the inbox in order, so a later anchored batch commits
   * to it too (needed when a non-creator submitted it: only the creator anchors).
   */
  consumedBy?: number;
  hostReceipt: Awaited<ReturnType<typeof buildSettlementReceipt>>;
}

export async function buildReceipt(n: number): Promise<string> {
  const { genesis: g } = market();
  const h = operatorState().headers.find((x) => x.n === n);
  if (!h) throw new Error(`no batch ${n} in operator-state.json`);
  const [entry] = await readEntries(h.seq - 1, h.seq);
  const d = decode(entry!.payload);
  if (!d || d.kind !== "header") throw new Error(`inbox entry ${h.seq} is not a Hushbook header`);
  const batches = await rest.listBatches(HOST, { startIndex: 0 });
  const hb = batches.find((b) => b.inboxStart < h.seq && h.seq <= b.inboxEnd && !b.status.toUpperCase().includes("REJECT"));
  if (!hb) throw new Error(`no host batch has consumed inbox entry ${h.seq} yet: wait for the host's next batch`);
  // The first anchored host batch at or after the one that consumed the header.
  // Tried in order, so the receipt names the earliest anchor that commits to the header.
  const later = batches.filter((b) => Number(b.batchIndex) >= Number(hb.batchIndex) && !b.status.toUpperCase().includes("REJECT")).sort((a, b) => Number(a.batchIndex) - Number(b.batchIndex));
  const found = await firstResult(later, async (b) => {
    const receipt = await buildSettlementReceipt(rdk, HOST, Number(b.batchIndex)).catch(() => undefined);
    return receipt && { receipt, batch: Number(b.batchIndex) };
  });
  const hostReceipt = found?.receipt;
  const anchored = found?.batch ?? Number(hb.batchIndex);
  if (!hostReceipt) throw new Error(`host batch ${hb.batchIndex} consumed inbox entry ${h.seq}, but no anchored host batch covers it yet (only the host's creator anchors): wait for its next batch`);
  const r: HushbookReceipt = {
    kind: "hushbook-settlement-receipt/v1", chainId: CHAIN_ID, host: HOST, market: g.market, operator: g.operator, members: g.members,
    n, header: d.json, headerSeq: h.seq, headerPost: bytesToHex(entry!.payload), hostBatch: anchored,
    ...(anchored !== Number(hb.batchIndex) ? { consumedBy: Number(hb.batchIndex) } : {}), hostReceipt,
  };
  const name = `receipt-${g.market}-${n}.json`;
  writeJson(name, r);
  return name;
}

type BatchFacts = { batchIndex: number | bigint | string; inboxStart: number; inboxEnd: number; status: string; stateRoot: string };

/**
 * Whether a member posted a fraud alert for this receipt's market and batch.
 * The caller passes only posts after the header (inbox `headerSeq+1` .. head),
 * so an earlier alert cannot clear a later honest batch. Pure, so it is tested
 * offline: a valid signature over a false state still fails the receipt.
 */
export function hasMemberFraudAlert(r: Pick<HushbookReceipt, "n" | "market" | "members">, later: Found[]): boolean {
  return later.some((x) => x.post.kind === "alert" && r.members.includes(x.entry.poster) && x.post.json.n === r.n && x.post.json.market === r.market);
}

/**
 * Whether host batch `cb` (the receipt's `consumedBy`, or `hostBatch`) consumed
 * the header, and the anchored batch `hb` is that batch or a later one with the
 * state root the host receipt proves. Pure, so it is tested offline.
 */
export function inboxCovered(r: Pick<HushbookReceipt, "hostBatch" | "consumedBy" | "headerSeq"> & { hostReceipt: { stateRoot: string } }, cb: BatchFacts, hb: BatchFacts): boolean {
  const by = r.consumedBy ?? r.hostBatch;
  return (
    Number(cb.batchIndex) === by && Number(hb.batchIndex) === r.hostBatch && by <= r.hostBatch &&
    !/REJECT/i.test(cb.status) && !/REJECT/i.test(hb.status) &&
    cb.inboxStart < r.headerSeq && r.headerSeq <= cb.inboxEnd &&
    hex(hb.stateRoot) === hex(r.hostReceipt.stateRoot)
  );
}

export async function verifyReceipt(r: HushbookReceipt) {
  const checks: Record<string, boolean> = {};
  const v = await verifySettlementReceipt(r.hostReceipt, { client: rdk });
  checks.hostSettlement = v.valid && r.hostReceipt.rollupId === r.host && Number(r.hostReceipt.batchIndex) === r.hostBatch;
  const hb = await rest.getBatch(r.host, r.hostBatch);
  const by = r.consumedBy ?? r.hostBatch;
  const cb = by === r.hostBatch ? hb : await rest.getBatch(r.host, by);
  checks.inboxInclusion = inboxCovered(r, cb, hb);
  const posted = await rest.getPostedData(r.host, r.headerSeq).catch(() => undefined);
  const bytes = hexToBytes(r.headerPost);
  checks.postedByOperator = !!posted && posted.poster === r.operator && hex(posted.dataHash) === bytesToHex(sha256(bytes));
  const d = decode(bytes);
  const key = (await rest.getPqcAccount(r.operator)).publicKey;
  checks.operatorSignature = !!d && d.kind === "header" && verifySigned(d, key) && JSON.stringify(d.json) === JSON.stringify(r.header) && r.header.n === r.n;
  const head = await headSequence();
  const later = hushbookPosts(await readEntries(r.headerSeq, head));
  checks.noFraudAlert = !hasMemberFraudAlert(r, later);
  return { valid: Object.values(checks).every(Boolean), checks, hostChecks: v.checks };
}

const hex = (x: string | Uint8Array) => (typeof x === "string" ? x.replace(/^0x/, "").toLowerCase() : bytesToHex(x));

export function printVerification(r: HushbookReceipt, res: Awaited<ReturnType<typeof verifyReceipt>>) {
  const anchoredBy = r.consumedBy === undefined ? "" : `, anchored by batch ${r.hostBatch}`;
  const where = `  header at inbox ${r.headerSeq}, settled by ${r.host} batch ${r.consumedBy ?? r.hostBatch}${anchoredBy}, state root ${short(r.header.stateRoot)}`;
  console.log(c.b(`Hushbook receipt: market ${r.market}, batch ${r.n}`) + c.d(where));
  console.log(`  verified against the chain: ${res.valid ? c.g("VALID") : c.r("NOT VALID")}`);
  for (const [k, ok] of Object.entries(res.checks)) console.log(`    ${ok ? c.g("\u2713") : c.r("\u2717")} ${k}`);
  const hostChecks = Object.entries(res.hostChecks).map(([k, ok]) => (ok ? "\u2713 " : "\u2717 ") + k).join("  ");
  console.log(c.d(`    host receipt: ${hostChecks}`));
}
