#!/usr/bin/env -S npx tsx
// hushbook: command line for the operator, the watchtower and two test traders.
import { readFileSync } from "node:fs";
import { DIR, HOST } from "./config.ts";
import { ROLES, initAccounts, kem, load, rest, type Role } from "./keys.ts";
import { netStats } from "./net.ts";
import { deposit, genesis, matchOnce, operatorState, printBook, sendIntent } from "./operator.ts";
import { c, qor, readJson, send } from "./post.ts";
import { claim, hostBond, hostSubmit, hostUnbond, replayHost } from "./host.ts";
import { buildReceipt, printVerification, verifyReceipt, type HushbookReceipt } from "./receipt.ts";
import { watchOnce, watchState } from "./watchtower.ts";
import { inOrder, repeat } from "./seq.ts";

const toUqor = (s: string | undefined) => {
  const v = Math.round(Number(s) * 1e6);
  if (!Number.isFinite(v) || v <= 0) throw new Error(`not an amount: ${s}`);
  return v;
};
const role = (s: string | undefined): Role => {
  if (!ROLES.includes(s as Role)) throw new Error(`unknown account ${s} (one of ${ROLES.join(", ")})`);
  return s as Role;
};
const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const cmds: Record<string, (...a: string[]) => Promise<void>> = {
  async keys() {
    const accts = await initAccounts();
    for (const a of accts) console.log(`${a.role.padEnd(11)} ${a.address}`);
    console.log(c.d(`\nKeys are in ${DIR} (0600, never printed). Fund the operator and watchtower with a few QOR each`));
    console.log(c.d("and each trader with ~5 QOR (1 QOR minimum deposit plus fees), e.g. from QoreX on testnet."));
  },

  async status() {
    console.log(c.b(`host rollup ${HOST}`));
    const rows = await Promise.all(ROLES.map(async (r) => {
      const a = load(r);
      const [bal, pqc, kemKey] = await Promise.all([
        rest.getBalance(a.address),
        rest.getPqcAccount(a.address).then((p) => p.algorithmName || "yes").catch(() => ""),
        rest.getKemKey(a.address).catch(() => undefined),
      ]);
      const pqcText = pqc ? c.g(pqc) : c.y("not yet");
      const kemText = kemKey ? c.g("registered") : c.d("-");
      return `  ${r.padEnd(11)} ${a.address}  ${qor(bal).padEnd(14)} ML-DSA-87 ${pqcText}  ML-KEM ${kemText}`;
    }));
    for (const row of rows) console.log(row);
    const st = operatorState();
    console.log(`  operator: ${st.n} batches, inbox cursor ${st.cursor}, ${st.payouts.length} payouts`);
    try {
      const ws = watchState();
      const bad = ws.verdicts.filter((v) => !v.ok).length;
      const fraud = bad ? c.r(bad + " fraudulent") : c.g("0 fraudulent");
      console.log(`  watchtower: ${ws.n} batches checked, ${fraud}`);
    } catch {
      /* no market yet */
    }
  },

  // Operator and watchtower publish their ML-KEM-1024 keys in the chain's KEM registry.
  async register() {
    const members: Role[] = ["operator", "watchtower"];
    const registered = await Promise.all(members.map((r) => rest.getKemKey(load(r).address).catch(() => undefined)));
    await inOrder(members, async (r, i) => {
      if (registered[i]) {
        console.log(`  ${r}: ML-KEM key already registered`);
        return;
      }
      const a = load(r);
      await send(r, `${r}: ML-KEM-1024 key registered`, (tx) => tx.registerKemKey({ publicKey: kem(a).publicKey }, { fee: "auto" }));
    });
  },

  async genesis(...args) {
    const q = flag(args, "--question") ?? "Will QoreChain testnet pass block 11,500,000 before 3 Dec 2026 00:00 UTC?";
    await genesis(q, flag(args, "--market") ?? "hb-1");
  },

  async deposit(who, amount) {
    await deposit(role(who), toUqor(amount));
  },

  // order ana yes 0.60 5 [id]
  async order(who, side, price, size, id) {
    if (side !== "yes" && side !== "no") throw new Error("side is yes or no");
    const p = Math.round(Number(price) * 100);
    await sendIntent(role(who), { type: "order", id: id ?? `o${Date.now().toString(36)}`, side, price: p, size: Number(size) });
  },

  async cancel(who, id) {
    await sendIntent(role(who), { type: "cancel", id: id! });
  },

  async withdraw(who, amount) {
    await sendIntent(role(who), { type: "withdraw", amount: toUqor(amount) });
  },

  async resolve(outcome) {
    if (outcome !== "yes" && outcome !== "no") throw new Error("outcome is yes or no");
    await sendIntent("operator", { type: "resolve", outcome });
  },

  // match [--once] [--skim N]   (--skim makes a dishonest operator, for the demo)
  async match(...args) {
    const skim = Number(flag(args, "--skim") ?? 0);
    const once = args.includes("--once");
    if (skim) console.log(c.r(`dishonest operator: skimming ${skim} tick(s) per share from takers' price improvement`));
    await repeat(async () => {
      const did = await matchOnce({ skim });
      if (once && !did) console.log(c.d("nothing new for the market"));
      if (once) return undefined;
      return did ? 1000 : 4000;
    });
  },

  async watch(...args) {
    const once = args.includes("--once");
    await repeat(async () => {
      await watchOnce();
      return once ? undefined : 4000;
    });
  },

  async book() {
    printBook(operatorState().state);
  },

  async host() {
    await replayHost();
  },

  async "host-bond"(amount) {
    await hostBond(toUqor(amount ?? "1000"));
  },

  async "host-submit"() {
    await hostSubmit();
  },

  async "host-unbond"() {
    await hostUnbond();
  },

  async claim(who) {
    await claim(role(who));
  },

  async receipt(n) {
    const name = await buildReceipt(Number(n ?? operatorState().n));
    console.log(c.d(`  saved ${DIR}/${name}`));
    const r = readJson<HushbookReceipt>(name, null as never);
    printVerification(r, await verifyReceipt(r));
  },

  async verify(file) {
    const r = JSON.parse(readFileSync(file!, "utf8")) as HushbookReceipt;
    const res = await verifyReceipt(r);
    printVerification(r, res);
    // Tamper check: one changed hex digit in the claimed root must fail.
    const t = structuredClone(r);
    t.header.stateRoot = t.header.stateRoot.slice(0, -1) + (t.header.stateRoot.endsWith("0") ? "1" : "0");
    const bad = await verifyReceipt(t);
    console.log(`  the same receipt with one hex digit of the state root changed: ${bad.valid ? c.r("VALID (should not happen)") : c.g("NOT VALID")}`);
  },
};

const HELP = `hushbook: a post-quantum private order book sidechain on QoreChain (host rollup ${HOST})

  keys                          create the operator, watchtower, ana and ben testnet accounts
  status                        balances and key registration of every account
  register                      operator and watchtower publish ML-KEM-1024 keys on chain
  genesis [--question Q]        the operator publishes the market (signed ML-DSA-87)
  deposit <who> <qor>           fund Hushbook from QoreChain (host deposit to the venue account)
  order <who> <yes|no> <price> <size> [id]   a sealed order (price in QOR, e.g. 0.60)
  cancel <who> <id>             a sealed cancel
  withdraw <who> <qor>          a sealed withdrawal request
  resolve <yes|no>              the operator resolves the market
  match [--once] [--skim N]     the operator matches and posts batches (--skim: dishonest demo)
  watch [--once]                the watchtower replays and checks every batch
  book                          the order book as the operator sees it
  host                          re-execute the host rollup's batches and check their roots
  host-bond [qor]               the operator posts a submitter bond on the host (default 1000 QOR)
  host-submit                   the operator settles the host's next batch itself (based sequencing)
  host-unbond                   withdraw the operator's submitter bond
  claim <who>                   execute <who>'s finalized withdrawals on QoreChain
  receipt [n]                   build and verify a settlement receipt for batch n
  verify <file>                 verify a receipt file against the chain
`;

const [cmd, ...args] = process.argv.slice(2);
if (!cmd || !cmds[cmd]) {
  console.log(HELP);
  process.exit(cmd && cmd !== "help" ? 1 : 0);
}
try {
  await cmds[cmd]!(...args);
  if (process.env.HUSHBOOK_NET_STATS) console.error(c.d(`net: ${JSON.stringify(netStats)}`));
  process.exit(0);
} catch (e) {
  console.error(c.r(`error: ${(e as Error).message}`));
  process.exit(1);
}
