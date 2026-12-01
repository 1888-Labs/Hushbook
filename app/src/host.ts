// The host rollup side: re-execute every host batch from its inbox (the same
// qledger-v1 rules the chain applies in a fraud proof), check each published
// state and withdrawals root, and keep the withdrawals each batch commits.
// That makes the watchtower a host watchtower too, and it gives traders the
// data they need to execute their withdrawal on QoreChain.
import {
  QledgerLedger, bytesToHex, executeQledger, fetchQledgerEntries, hexToBytes, qledgerAccumulate, qledgerWithdrawalProof,
} from "@qorechain/rdk";
import { CHAIN_ID, HOST } from "./config.ts";
import { load, rest, type Role } from "./keys.ts";
import { c, check, client, qor, readJson, short, writeJson } from "./post.ts";

interface HostReplay {
  host: string;
  /** Last host batch replayed. */
  batch: number;
  consumed: number;
  acc: string;
  accounts: { id: string; balance: string; nonce: string }[];
  withdrawals: Record<string, { index: string; recipient: string; amount: string }[]>;
  verified: number;
  mismatches: { batch: number; what: string }[];
}

const FILE = `host-${HOST}.json`;
const fresh = (): HostReplay => ({ host: HOST, batch: -1, consumed: 0, acc: "00".repeat(32), accounts: [], withdrawals: {}, verified: 0, mismatches: [] });

const isRejected = (s: string) => s.toUpperCase().includes("REJECT");
export const isFinal = (s: string) => s.toUpperCase().includes("FINAL");
const hex = (x: string | Uint8Array) => (typeof x === "string" ? x.replace(/^0x/, "").toLowerCase() : bytesToHex(x));

export async function replayHost(log: (s: string) => void = console.log): Promise<HostReplay> {
  const hs = readJson<HostReplay>(FILE, fresh());
  const batches = (await rest.listBatches(HOST, { startIndex: hs.batch + 1 })).filter((b) => !isRejected(b.status)).sort((a, b) => Number(a.batchIndex) - Number(b.batchIndex));
  // fetchQledgerEntries scans the rollup's whole transaction index on every
  // call, so fetch the pending range once (checked against the accumulator at
  // its end) and slice it per batch, instead of one scan per host batch.
  const end = batches.filter((b) => Number(b.batchIndex) > hs.batch).reduce((m, b) => Math.max(m, b.inboxEnd), hs.consumed);
  const base = hs.consumed;
  const all = end > base ? await fetchQledgerEntries(rest, { chainId: CHAIN_ID, rollupId: HOST, from: base, to: end, accFrom: hs.acc }) : [];
  for (const b of batches) {
    if (Number(b.batchIndex) <= hs.batch) continue;
    if (b.inboxStart !== hs.consumed) {
      hs.mismatches.push({ batch: Number(b.batchIndex), what: `starts at ${b.inboxStart}, replay is at ${hs.consumed}` });
      log(c.r(`  host batch ${b.batchIndex}: starts at ${b.inboxStart}, but the replay is at ${hs.consumed}`));
      break;
    }
    const entries = all.slice(b.inboxStart - base, b.inboxEnd - base);
    const ledger = new QledgerLedger();
    for (const a of hs.accounts) ledger.set(hexToBytes(a.id), BigInt(a.balance), BigInt(a.nonce));
    const r = executeQledger({ chainId: CHAIN_ID, rollupId: HOST }, ledger, entries);
    const okState = hex(r.stateRoot) === hex(b.stateRoot);
    const okW = r.withdrawals.length === 0 || hex(r.withdrawalsRoot) === hex(b.withdrawalsRoot);
    if (!okState || !okW) {
      const what = !okState ? `state root ${short(hex(b.stateRoot))}, replay gives ${short(hex(r.stateRoot))}` : "withdrawals root differs";
      hs.mismatches.push({ batch: Number(b.batchIndex), what });
      log(c.r(`  ✗ host batch ${b.batchIndex}: ${what} (challengeable while ${b.status})`));
    } else hs.verified++;
    if (r.withdrawals.length) {
      hs.withdrawals[String(b.batchIndex)] = r.withdrawals.map((w) => ({ index: String(w.index), recipient: w.recipient, amount: String(w.amount) }));
    }
    hs.acc = bytesToHex(qledgerAccumulate({ chainId: CHAIN_ID, rollupId: HOST, from: b.inboxStart, accFrom: hs.acc, entries }));
    hs.accounts = ledger.accounts().map((a) => ({ id: bytesToHex(a.id), balance: String(a.balance), nonce: String(a.nonce) }));
    hs.consumed = b.inboxEnd;
    hs.batch = Number(b.batchIndex);
    writeJson(FILE, hs);
  }
  if (batches.length) log(`  host ${HOST}: replayed to batch ${hs.batch} (inbox ${hs.consumed}), ${hs.verified} batches verified, ${hs.mismatches.length} mismatches`);
  return hs;
}

/** Execute every finalized withdrawal paid to `role`, with its Merkle proof. */
export async function claim(role: Role) {
  const me = load(role).address;
  const hs = await replayHost();
  const done = readJson<string[]>(`claimed-${role}.json`, []);
  let found = 0;
  for (const [batch, ws] of Object.entries(hs.withdrawals)) {
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i]!;
      if (w.recipient !== me) continue;
      found++;
      const key = `${batch}:${w.index}`;
      if (done.includes(key)) continue;
      const b = await rest.getBatch(HOST, Number(batch));
      if (!isFinal(b.status)) {
        console.log(c.y(`  withdrawal #${w.index} (${qor(w.amount)}) is in host batch ${batch}, ${b.status}: payable after the challenge window`));
        continue;
      }
      const list = ws.map((x) => ({ index: BigInt(x.index), recipient: x.recipient, amount: BigInt(x.amount) }));
      const proof = qledgerWithdrawalProof(CHAIN_ID, HOST, list, i);
      const before = BigInt(await rest.getBalance(me));
      const { tx } = await client(role);
      try {
        check(
          await tx.executeWithdrawal({ rollupId: HOST, batchIndex: Number(batch), withdrawalIndex: BigInt(w.index), recipient: me, denom: "uqor", amount: BigInt(w.amount), proof }, { fee: "auto" }),
          `withdrawal #${w.index}: ${qor(w.amount)} paid on QoreChain (Merkle proof of ${proof.length} hashes against host batch ${batch})`,
        );
        const after = BigInt(await rest.getBalance(me));
        console.log(`  ${role} on QoreChain: ${qor(before)} -> ${qor(after)} ${c.d("(fee paid by the same account)")}`);
      } catch (e) {
        console.log(c.y(`  withdrawal #${w.index}: ${(e as Error).message.split("\n")[0]}`));
      }
      done.push(key);
      writeJson(`claimed-${role}.json`, done);
    }
  }
  if (!found) console.log(c.y(`  no Hushbook withdrawal to ${role} has been settled by a host batch yet`));
}
