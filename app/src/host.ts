// The host rollup side: re-execute every host batch from its inbox (the same
// qledger-v1 rules the chain applies in a fraud proof), check each published
// state and withdrawals root, and keep the withdrawals each batch commits.
// That makes the watchtower a host watchtower too, and it gives traders the
// data they need to execute their withdrawal on QoreChain.
import {
  QledgerLedger, bytesToHex, executeQledger, fetchQledgerEntries, hexToBytes, planQledgerBatch, qledgerAccumulate, qledgerWithdrawalProof,
} from "@qorechain/rdk";
import { CHAIN_ID, HOST } from "./config.ts";
import { load, rest, type Role } from "./keys.ts";
import { c, qor, readJson, send, short, writeJson } from "./post.ts";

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

/** A host batch's entries, out of the entries after inbox sequence `base` fetched in one go. */
export function entriesFor<T>(all: T[], base: number, b: { inboxStart: number; inboxEnd: number }): T[] {
  if (b.inboxStart < base || b.inboxEnd - base > all.length) throw new Error(`host batch range ${b.inboxStart}..${b.inboxEnd} is outside the fetched ${base}..${base + all.length}`);
  return all.slice(b.inboxStart - base, b.inboxEnd - base);
}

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
    const entries = entriesFor(all, base, b);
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
      try {
        await send(role, `withdrawal #${w.index}: ${qor(w.amount)} paid on QoreChain (Merkle proof of ${proof.length} hashes against host batch ${batch})`, (tx) =>
          tx.executeWithdrawal({ rollupId: HOST, batchIndex: Number(batch), withdrawalIndex: BigInt(w.index), recipient: me, denom: "uqor", amount: BigInt(w.amount), proof }, { fee: "auto" }));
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

// The host is a based rollup: any account with a submitter bond may settle its
// next batch, so Hushbook's operator does not depend on the host's creator to
// get its withdrawals paid. A wrong batch would forfeit the bond to a challenger.

/** Post (or add to) the operator's submitter bond on the host rollup. */
export async function hostBond(uqor: number) {
  const me = load("operator").address;
  await send("operator", `operator: submitter bond ${qor(uqor)} on ${HOST}`, (tx) => tx.bondRollupSubmitter({ rollupId: HOST, amount: String(uqor) }, { fee: "auto" }));
  const b = await rest.getSubmitterBond(HOST, me);
  console.log(`  bond on ${HOST}: ${qor(b.amount)}, ${b.pending} batches pending`);
}

/** Withdraw the operator's whole submitter bond (a challenge window after its last batch). */
export async function hostUnbond() {
  await send("operator", `operator: submitter bond withdrawn from ${HOST}`, (tx) => tx.unbondRollupSubmitter({ rollupId: HOST }, { fee: "auto" }));
}

/** Settle the host's next batch: replay, plan from the verified ledger, submit, replay again. */
export async function hostSubmit() {
  const me = load("operator").address;
  const hs = await replayHost();
  const latest = await rest.getLatestBatch(HOST).catch(() => undefined);
  if (latest && Number(latest.batchIndex) !== hs.batch) throw new Error(`replay is at host batch ${hs.batch}, the chain at ${latest.batchIndex}: run host first`);
  if (hs.mismatches.length) throw new Error(`the host replay found ${hs.mismatches.length} mismatches: not building on that state`);
  const ledger = new QledgerLedger();
  for (const a of hs.accounts) ledger.set(hexToBytes(a.id), BigInt(a.balance), BigInt(a.nonce));
  const plan = await planQledgerBatch(rest, { chainId: CHAIN_ID, rollupId: HOST, submitter: me, ledger });
  const i = plan.input;
  console.log(`  host batch ${i.batchIndex}: inbox ${hs.consumed + 1}..${i.inboxEnd}, ${plan.entries.length} entries, ${plan.result.withdrawals.length} withdrawals, state root ${short(bytesToHex(i.stateRoot))}`);
  await send("operator", `operator: host batch ${i.batchIndex} submitted to ${HOST}`, (tx) => tx.submitBatch(i, { fee: "auto" }));
  await replayHost();
}
