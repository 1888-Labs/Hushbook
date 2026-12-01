// The watchtower: an envelope member that never trusts the operator. For every
// header the operator posts it checks the ML-DSA-87 signature against the key
// the chain has registered for the operator, checks the batch chain (n, from,
// prev root), re-runs the engine on the same inbox range and compares roots.
// On a mismatch it opens the operator's sealed body, finds the first fill that
// differs and posts a signed fraud alert to the inbox.
import { CHAIN_ID, HOST } from "./config.ts";
import { runEngine, type Fill, type State } from "./engine.ts";
import { headSequence, hushbookPosts, readEntries, toEvents } from "./inbox.ts";
import { load, rest } from "./keys.ts";
import { c, client, market, post, readJson, short, writeJson } from "./post.ts";
import { inOrder } from "./seq.ts";
import { encodeSigned, postHash, unseal, verifySigned, type Alert, type Header } from "./wire.ts";

export interface Verdict {
  n: number;
  headerSeq: number;
  ok: boolean;
  problems: string[];
  stateRoot: string;
  honestStateRoot: string;
  alertSeq?: number;
  alertTx?: string;
  at: string;
}

export interface WatchState {
  scanned: number;
  verifiedTo: number;
  n: number;
  state: State | null;
  stateRoot: string | null;
  verdicts: Verdict[];
}

const FILE = "watchtower-state.json";
export const watchState = () => {
  const m = market();
  return readJson<WatchState>(FILE, { scanned: m.genesisSeq, verifiedTo: m.genesisSeq, n: 0, state: null, stateRoot: null, verdicts: [] });
};

let operatorKey: string | undefined;

type Me = ReturnType<typeof load>;
type Honest = ReturnType<typeof runEngine>;

/** Everything wrong with a header before replaying it: signature, chain, batch number and range. */
export function headerProblems(h: Header, headerSeq: number, signatureOk: boolean, ws: Pick<WatchState, "n" | "verifiedTo">): string[] {
  const problems: string[] = [];
  if (!signatureOk) problems.push("ML-DSA-87 signature does not verify against the operator's registered key");
  if (h.chainId !== CHAIN_ID || h.host !== HOST) problems.push("header is for another chain or host");
  if (h.n !== ws.n + 1) problems.push(`batch ${h.n} follows batch ${ws.n}`);
  if (h.from !== ws.verifiedTo) problems.push(`range starts at ${h.from}, last verified range ended at ${ws.verifiedTo}`);
  if (h.to >= headerSeq) problems.push("range reaches past the header itself");
  return problems;
}

/** Where the header's roots differ from the honest replay. */
export function rootProblems(h: Header, honest: Pick<Honest, "prev_state_root" | "state_root" | "fills_root">): string[] {
  const problems: string[] = [];
  if (h.prevStateRoot !== honest.prev_state_root) problems.push(`previous root ${short(h.prevStateRoot)} is not the verified ${short(honest.prev_state_root)}`);
  if (h.stateRoot !== honest.state_root) problems.push(`state root ${short(h.stateRoot)}, honest replay gives ${short(honest.state_root)}`);
  if (h.fillsRoot !== honest.fills_root) problems.push(`fills root ${short(h.fillsRoot)}, honest replay gives ${short(honest.fills_root)}`);
  return problems;
}

/** The first fill where the operator's sealed body and the honest replay disagree. */
async function firstBadFill(h: Header, headerSeq: number, honest: Honest, operator: string, me: Me, log: (s: string) => void) {
  const all = await readEntries(h.from, headerSeq);
  const body = hushbookPosts(all).find((x) => x.post.kind === "body" && x.entry.poster === operator && postHash(x.entry.payload) === h.bodyHash);
  if (body?.post.kind !== "body") {
    log(c.r("    the sealed body named by the header is missing"));
    return {};
  }
  const claimed = unseal<{ fills: Fill[] }>(body.post.envelope, me.address, me.kemSeed).fills;
  const i = claimed.findIndex((f, k) => JSON.stringify(f) !== JSON.stringify(honest.fills[k]));
  if (i < 0) return {};
  const claimedFill = claimed[i];
  const honestFill = honest.fills[i];
  log(c.r(`    fill #${claimedFill?.n}: operator says price ${claimedFill?.price} skim ${claimedFill?.skim}; honest is price ${honestFill?.price} skim ${honestFill?.skim}`));
  return { claimedFill, honestFill };
}

/** Post a signed fraud alert for header `h`; returns where it landed. */
async function raiseAlert(h: Header, headerSeq: number, honest: Honest, market: string, me: Me, fills: { claimedFill?: Fill; honestFill?: Fill }) {
  const alert: Alert = {
    v: 1, chainId: CHAIN_ID, host: HOST, market, n: h.n, headerSeq,
    claimedStateRoot: h.stateRoot, honestStateRoot: honest.state_root,
    claimedFillsRoot: h.fillsRoot, honestFillsRoot: honest.fills_root,
    ...fills, watchtower: me.address,
  };
  const { pqc } = await client("watchtower");
  return post("watchtower", encodeSigned("alert", alert, pqc.keypair.secretKey), c.r(`FRAUD ALERT for batch ${h.n}, signed with ML-DSA-87`));
}

export async function watchOnce(log: (s: string) => void = console.log): Promise<Verdict[]> {
  const { genesis: g, genesisSeq } = market();
  const me = load("watchtower");
  const ws = watchState();
  const head = await headSequence();
  if (head <= ws.scanned) return [];
  const posts = hushbookPosts(await readEntries(ws.scanned, head));
  operatorKey ??= (await rest.getPqcAccount(g.operator)).publicKey;
  const key = operatorKey;
  const out: Verdict[] = [];
  const headers = posts.flatMap(({ entry, post: p }) =>
    p.kind === "header" && entry.poster === g.operator && p.json.market === g.market ? [{ entry, p }] : []);

  // Each batch is replayed from the previous batch's honest state: strictly in order.
  await inOrder(headers, async ({ entry, p }) => {
    const h: Header = p.json;
    const problems = headerProblems(h, entry.seq, verifySigned(p, key), ws);
    const range = await readEntries(Math.max(h.from, genesisSeq), Math.min(h.to, entry.seq - 1));
    const { events } = toEvents(range, g, me);
    const honest = runEngine({ state: ws.state, init: { id: g.market, question: g.question, operator: g.operator }, events });
    problems.push(...rootProblems(h, honest));

    const v: Verdict = { n: h.n, headerSeq: entry.seq, ok: problems.length === 0, problems, stateRoot: h.stateRoot, honestStateRoot: honest.state_root, at: new Date().toISOString() };
    if (v.ok) {
      log(`${c.g("✓")} batch ${h.n} (inbox ${h.from + 1}..${h.to}): ${events.length} events replayed, roots match, signature valid`);
    } else {
      log(c.r(`✗ batch ${h.n} is FRAUDULENT`));
      for (const pr of problems) log(c.r(`    ${pr}`));
      const fills = await firstBadFill(h, entry.seq, honest, g.operator, me, log);
      const a = await raiseAlert(h, entry.seq, honest, g.market, me, fills);
      v.alertSeq = a.seq;
      v.alertTx = a.hash;
    }
    // Carry on from the honest state: the operator's version is not trusted.
    ws.state = honest.state;
    ws.stateRoot = honest.state_root;
    ws.n = h.n;
    ws.verifiedTo = h.to;
    ws.verdicts.push(v);
    out.push(v);
  });
  ws.scanned = head;
  writeJson(FILE, ws);
  return out;
}
