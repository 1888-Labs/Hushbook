// The operator: publishes the market, matches sealed orders in the order the
// chain fixed, and posts each batch as a signed header plus a sealed body.
// Withdrawals are paid from the venue's qledger-v1 account on the host rollup.
import { bytesToHex, encodeQledgerTx, signQledgerTx } from "@qorechain/rdk";
import { CHAIN_ID, HOST } from "./config.ts";
import { runEngine, type State } from "./engine.ts";
import { headSequence, readEntries, toEvents } from "./inbox.ts";
import { load, venue, type Role } from "./keys.ts";
import { c, client, market, post, send, qor, readJson, recipients, short, writeJson } from "./post.ts";
import { encodeBody, encodeSealed, encodeSigned, postHash, seal, type Genesis, type Header, type Intent } from "./wire.ts";

export interface OperatorState {
  n: number;
  /** The last inbox sequence covered by a header. */
  cursor: number;
  state: State | null;
  venueNonce: number;
  headers: { n: number; seq: number; from: number; to: number; stateRoot: string; fillsRoot: string; tx: string }[];
  payouts: { n: number; trader: string; amount: number; seq: number; tx: string }[];
}

const STATE_FILE = "operator-state.json";
export const operatorState = () =>
  readJson<OperatorState>(STATE_FILE, { n: 0, cursor: 0, state: null, venueNonce: 0, headers: [], payouts: [] });

export async function genesis(question: string, marketId: string) {
  const op = load("operator");
  const wt = load("watchtower");
  const g: Genesis = {
    v: 1,
    chainId: CHAIN_ID,
    host: HOST,
    market: marketId,
    question,
    operator: op.address,
    venue: bytesToHex(venue().accountId),
    members: [op.address, wt.address],
  };
  await recipients(g); // fails early if a member has no KEM key yet
  const { pqc } = await client("operator");
  const { seq } = await post("operator", encodeSigned("genesis", g, pqc.keypair.secretKey), `genesis of market ${c.b(marketId)}`);
  writeJson("market.json", { genesis: g, genesisSeq: seq });
  writeJson(STATE_FILE, { n: 0, cursor: seq, state: null, venueNonce: 0, headers: [], payouts: [] } satisfies OperatorState);
  console.log(`  market "${question}" starts after inbox entry ${seq}; venue account ${short(g.venue)}`);
}

/** A trader (or the operator, to resolve) seals an intent to the members and posts it. */
export async function sendIntent(role: Role, intent: Intent) {
  const { genesis: g } = market();
  const env = seal(await recipients(g), intent);
  const what = intent.type === "order" ? `sealed order ${intent.id}` : `sealed ${intent.type}`;
  return post(role, encodeSealed(g.market, env), `${role}: ${what}`);
}

export async function deposit(role: Role, uqor: number) {
  const { genesis: g } = market();
  await send(role, `${role}: deposit ${qor(uqor)} into Hushbook`, (tx) => tx.depositToRollup({ rollupId: HOST, account: g.venue, amount: uqor }, { fee: "auto" }));
}

/** One matching round. Returns false when there was nothing new for the market. */
export async function matchOnce(opts: { skim?: number } = {}): Promise<boolean> {
  const { genesis: g } = market();
  const op = load("operator");
  const st = operatorState();
  const head = await headSequence();
  if (head <= st.cursor) return false;
  const entries = await readEntries(st.cursor, head);
  const { events, skipped } = toEvents(entries, g, op);
  for (const s of skipped) console.log(c.y(`  skipped entry ${s.seq}: ${s.why}`));
  if (events.length === 0) return false;

  const res = runEngine({
    state: st.state,
    init: { id: g.market, question: g.question, operator: g.operator },
    events,
    mode: { skim: opts.skim ?? 0 },
  });
  const n = st.n + 1;
  const evil = (opts.skim ?? 0) > 0;
  console.log(c.b(`batch ${n}`) + `: inbox ${st.cursor + 1}..${head}, ${events.length} events, ${res.fills.length} fills, ${res.payouts.length} payouts` + (evil ? c.r("  [skimming]") : ""));
  for (const f of res.fills) {
    console.log(`  fill #${f.n}: ${f.qty} @ ${f.price / 100} QOR  YES ${short(f.yes_buyer)}  NO ${short(f.no_buyer)}` + (f.skim ? c.r(`  skim ${qor(f.skim)}`) : ""));
  }
  for (const r of res.rejects) console.log(c.y(`  rejected entry ${r.seq}: ${r.reason}`));

  const recips = await recipients(g);
  const body = encodeBody(g.market, n, seal(recips, { n, fills: res.fills, payouts: res.payouts, rejects: res.rejects }));
  await post("operator", body, `batch ${n}: sealed body`);
  const header: Header = {
    v: 1,
    chainId: CHAIN_ID,
    host: HOST,
    market: g.market,
    n,
    from: st.cursor,
    to: head,
    prevStateRoot: res.prev_state_root,
    stateRoot: res.state_root,
    fillsRoot: res.fills_root,
    fills: res.fills.length,
    payouts: res.payouts.length,
    bodyHash: postHash(body),
  };
  const { pqc } = await client("operator");
  const h = await post("operator", encodeSigned("header", header, pqc.keypair.secretKey), `batch ${n}: header, state root ${short(res.state_root)} signed with ML-DSA-87`);

  st.headers.push({ n, seq: h.seq, from: st.cursor, to: head, stateRoot: res.state_root, fillsRoot: res.fills_root, tx: h.hash });
  st.n = n;
  st.cursor = head;
  st.state = res.state;
  writeJson(STATE_FILE, st);

  // Pay withdrawals from the venue's account on the host rollup (qledger-v1,
  // signed with the venue's ML-DSA-44 key). The host batch that includes the
  // post makes it a withdrawal anyone can execute on QoreChain once final.
  const v = venue();
  await res.payouts.reduce(async (previous, p) => {
    await previous;
    const t = signQledgerTx({ chainId: CHAIN_ID, rollupId: HOST, ...v, nonce: st.venueNonce, recipient: p.trader, amount: p.amount });
    // cspell:disable-next-line
    const r = await post("operator", encodeQledgerTx(t), `venue withdrawal ${qor(p.amount)} to ${short(p.trader)}`);
    st.venueNonce += 1;
    st.payouts.push({ n, trader: p.trader, amount: p.amount, seq: r.seq, tx: r.hash });
    writeJson(STATE_FILE, st);
  }, Promise.resolve());
  return true;
}

export function printBook(s: State | null) {
  if (!s) return console.log("  no batch yet");
  const m = s.market;
  const outcome = m.outcome ? c.g("resolved " + m.outcome.toUpperCase()) : "open";
  console.log(c.b(`${m.id}: ${m.question}`) + `  ${outcome}  pool ${qor(m.pool)}`);
  console.log("  YES bids (BUY YES)            YES asks (BUY NO)");
  const rows = Math.max(s.bids.length, s.asks.length, 1);
  for (let i = 0; i < Math.min(rows, 10); i++) {
    const b = s.bids[i];
    const a = s.asks[i];
    const l = b ? `${String(b.remaining).padStart(5)} @ ${(b.price / 100).toFixed(2)}  ${short(b.trader)}` : "";
    const r = a ? `${String(a.remaining).padStart(5)} @ ${(a.price / 100).toFixed(2)}  ${short(a.trader)}` : "";
    console.log(`  ${l.padEnd(30)}${r}`);
  }
  console.log("  accounts:");
  for (const [addr, a] of Object.entries(s.accounts)) {
    console.log(`    ${short(addr).padEnd(16)} free ${qor(a.free).padEnd(12)} locked ${qor(a.locked).padEnd(12)} YES ${a.yes}  NO ${a.no}`);
  }
}
