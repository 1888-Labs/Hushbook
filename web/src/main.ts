import "./style.css";
import { load, preview, sync, verifyReceipt, type BatchView, type Item, type Receipt, type Snapshot } from "./chain.ts";
import { EXPLORER, GENESIS_SEQ, HOST, NAMES, REPO } from "./config.ts";

const app = document.getElementById("app")!;
const base = import.meta.env.BASE_URL;

const receipts = Object.values(import.meta.glob("../../docs/receipts/*.json", { eager: true, import: "default" })) as Receipt[];
receipts.sort((a, b) => a.n - b.n);

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (h: string, n = 8) => (h.length > 2 * n + 1 ? `${h.slice(0, n)}…${h.slice(-6)}` : h);
const who = (a: string) => NAMES[a] ?? short(a, 10);
const qor = (uqor: bigint | number) => `${(Number(uqor) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 })} QOR`;
const num = (n: number) => n.toLocaleString();

function shell(inner: string) {
  app.innerHTML = `
  <header class="top"><div class="wrap">
    <img src="${base}logo.svg" alt=""><b>Hushbook</b>
    <span class="live" id="live"><i></i>testnet · reading live</span>
    <nav><a href="#how">How it works</a><a href="#batches">Batches</a><a href="#inbox">Inbox</a><a href="#receipts">Receipts</a><a href="${REPO}">GitHub</a></nav>
  </div></header>
  <main class="wrap">${inner}</main>
  <footer><div class="wrap">
    Everything on this page is read from QoreChain testnet <span class="mono">qorechain-diana</span> by your browser and verified here:
    inbox entries against the chain's inbox accumulator, signatures against the chain's PQC key registry. No server, no keys.
    Test QOR has no value. · <a href="${REPO}">Source</a> · <a href="${REPO}/blob/main/docs/TESTNET.md">Testnet log</a> · <a href="${EXPLORER}">Explorer</a>
  </div></footer>`;
}

function genesisBadge(ok: boolean | undefined) {
  if (ok === undefined) return `<span class="warn">checking ML-DSA-87 signature…</span>`;
  return ok ? `<span class="ok">✓ ML-DSA-87 signature verified</span>` : `<span class="bad">✗ signature invalid</span>`;
}

function hero(s?: Snapshot) {
  const g = s?.genesis;
  return `
  <div class="hero">
    <div>
      <h1>A <em>private</em> order book<br>that anyone can audit.</h1>
      <p>Orders are sealed with ML-KEM-1024, ordered by QoreChain, matched by a deterministic engine and replayed by a watchtower.
      A dishonest batch gets a signed fraud alert on chain, even when the operator's ML-DSA-87 signature is valid.</p>
      <div class="chips"><span class="chip"><b>ML-KEM-1024</b> sealed orders</span><span class="chip"><b>ML-DSA-87</b> signed batches</span>
      <span class="chip"><b>replay</b> fraud alerts</span><span class="chip"><b>RDK</b> host settlement</span></div>
    </div>
    <div class="market">
      <span class="mono mute">MARKET ${esc(g?.market ?? "hb-1")} · YES/NO</span>
      <div class="q">${esc(g?.question ?? "Loading the market from chain…")}</div>
      <div class="kv">
        <span>operator</span><span class="mono">${g ? esc(short(g.operator, 12)) : "…"}</span>
        <span>watchtowers</span><span class="mono">${g ? g.members.filter((m) => m !== g.operator).map((m) => esc(who(m))).join(", ") : "…"}</span>
        <span>host rollup</span><span class="mono">${HOST} · based · qledger-v1</span>
        <span>genesis</span><span>${s ? genesisBadge(s.genesisOk) : "…"} <span class="mono mute">· inbox ${GENESIS_SEQ}</span></span>
      </div>
    </div>
  </div>`;
}

const how = `
  <section id="how"><h2>How it works</h2>
  <p class="lead">Hushbook runs as a private sidechain on a based host rollup. QoreChain fixes the order of every post; the operator and every
  watchtower run the same Rust engine on it and must reach byte-identical roots.</p>
  <div class="steps">
    <div class="step"><small>01</small><b>Seal</b>A trader encrypts the order to the operator and watchtowers with ML-KEM-1024 keys from the chain's registry.</div>
    <div class="step"><small>02</small><b>Order</b>It goes into the based inbox of ${HOST}. The chain fixes its place; nobody can jump ahead of it.</div>
    <div class="step"><small>03</small><b>Match</b>The operator matches in that order and posts state and fills roots, signed with ML-DSA-87.</div>
    <div class="step"><small>04</small><b>Replay</b>A watchtower opens the same orders, runs the same engine and compares. A mismatch becomes a signed fraud alert.</div>
    <div class="step"><small>05</small><b>Settle</b>Withdrawals ride a host batch. Once final, QoreChain pays them with a Merkle proof; a receipt proves it.</div>
  </div></section>`;

function stats(s: Snapshot) {
  const sealed = s.items.filter((i) => i.type === "post" && i.post.kind === "sealed").length;
  const deps = s.items.filter((i) => i.type === "deposit") as Extract<Item, { type: "deposit" }>[];
  const alerts = s.batches.filter((b) => b.alert).length;
  return `<div class="stats">
    <div class="stat"><b>${num(sealed)}</b><span>sealed orders, cancels and withdrawals</span></div>
    <div class="stat"><b>${qor(deps.reduce((a, d) => a + d.amount, 0n))}</b><span>deposited in ${deps.length} deposits</span></div>
    <div class="stat"><b>${s.batches.length}</b><span>batches, every one signed and replayed</span></div>
    <div class="stat"><b class="${alerts ? "bad" : "ok"}">${alerts}</b><span>fraud alert${alerts === 1 ? "" : "s"} on chain</span></div>
  </div>`;
}

function sigBadge(ok: boolean | undefined, what: string) {
  if (ok === undefined) return `<span class="warn">… checking ${what}</span>`;
  return ok ? `<span class="ok">✓ ${what}</span>` : `<span class="bad">✗ ${what}</span>`;
}

function hostLine(b: BatchView, verified: boolean) {
  if (!verified) return `<span class="warn">checking the host rollup…</span>`;
  if (!b.host) return `<span class="warn">waiting for a host batch to settle it</span>`;
  const st = b.host.status.toLowerCase();
  let cls = "warn";
  if (st.includes("final")) cls = "ok";
  else if (st.includes("reject")) cls = "bad";
  return `settled by ${HOST} batch <b>${b.host.batchIndex}</b> · <span class="${cls}">${esc(st)}</span>`;
}

function fraudPanel(n: number, alert: NonNullable<BatchView["alert"]>) {
  const fill = (x: unknown) => esc(JSON.stringify(x));
  const a = alert.a;
  const fills = a.claimedFill === undefined ? "" :
    `<span>claimed fill</span><span class="mono">${fill(a.claimedFill)}</span><span>honest fill</span><span class="mono ok">${fill(a.honestFill)}</span>`;
  return `<div class="diff">
      <b class="bad">✗ ${esc(who(alert.by))} replayed batch ${n} and got different roots</b> <span class="mute mono">· alert at inbox ${alert.seq}</span> ${sigBadge(alert.sigOk, "watchtower's ML-DSA-87 signature")}
      <div class="roots">
        <span>operator says</span><span class="mono">${esc(a.claimedStateRoot)}</span>
        <span>honest replay</span><span class="mono ok">${esc(a.honestStateRoot)}</span>
        ${fills}
      </div>
      <div class="mute" style="margin-top:6px">The operator's signature is valid; it signed a false state. Only the replay catches it.</div>
    </div>`;
}

function batchCard(b: BatchView, verified: boolean) {
  const h = b.header;
  const fraud = !!b.alert;
  return `<div class="batch ${fraud ? "fraud" : ""}">
    <div class="row">
      <h3>Batch ${h.n}</h3>
      ${fraud ? `<span class="pill bad">FRAUD: watchtower alert</span>` : `<span class="pill ok">✓ no fraud alert</span>`}
      ${sigBadge(b.sigOk, "ML-DSA-87 header signature")}
      <span class="mute mono">inbox ${h.from + 1}..${h.to} · header at ${b.seq} · block ${num(b.height)}</span>
    </div>
    <div class="roots">
      <span>fills / payouts</span><span>${h.fills} fill${h.fills === 1 ? "" : "s"}, ${h.payouts} payout${h.payouts === 1 ? "" : "s"}</span>
      <span>state root</span><span class="mono">${esc(h.stateRoot)}</span>
      <span>fills root</span><span class="mono">${esc(h.fillsRoot)}</span>
      <span>host</span><span>${hostLine(b, verified)}</span>
    </div>
    ${b.alert ? fraudPanel(h.n, b.alert) : ""}
  </div>`;
}

function feedRow(i: Item) {
  const e = i.e;
  let kind = "", what = "";
  if (i.type === "deposit") {
    kind = "deposit";
    what = `${esc(who(i.trader))} deposits <b>${qor(i.amount)}</b> into the venue account <span class="mute">(public)</span>`;
  } else {
    const p = i.post;
    kind = p.kind;
    let sig = "";
    if (i.sigOk !== undefined) sig = i.sigOk ? ` <span class="ok">✓ sig</span>` : ` <span class="bad">✗ sig</span>`;
    if (p.kind === "sealed") what = `🔒 ${num(e.payload.length)} B of ML-KEM-1024 ciphertext for the operator and watchtower. Side, price and size are hidden.<div class="cipher">${esc(bytesHex(p.envelope, 72))}…</div>`;
    else if (p.kind === "body") what = `batch ${p.n} fills and payouts, sealed to the watchtowers (${num(e.payload.length)} B)`;
    else if (p.kind === "header") what = `batch ${p.json.n} header · state ${esc(short(p.json.stateRoot))} · ${p.json.fills} fills${sig}`;
    else if (p.kind === "alert") what = `<b class="bad">fraud alert for batch ${p.json.n}</b> · honest root ${esc(short(p.json.honestStateRoot))}${sig}`;
    else if (p.kind === "genesis") what = `market ${esc(p.json.market)} opened${sig}`;
  }
  return `<tr><td class="mono">${e.seq}</td><td class="mono mute hide-s">${num(e.height)}</td><td><span class="kind k-${kind}">${kind}</span></td>
    <td class="mono">${esc(who(i.type === "deposit" ? i.trader : e.poster))}</td><td>${what}</td></tr>`;
}

function bytesHex(b: Uint8Array, n: number) {
  let s = "";
  for (let i = 0; i < Math.min(n, b.length); i++) s += b[i]!.toString(16).padStart(2, "0");
  return s;
}

function receiptCard(r: Receipt, idx: number) {
  return `<div class="rc" id="rc-${idx}">
    <h3>Receipt for batch ${r.n}</h3>
    <div class="mono mute">header at inbox ${r.headerSeq} · host batch ${r.consumedBy ?? r.hostBatch}${r.consumedBy !== undefined ? `, anchored by ${r.hostBatch}` : ""}</div>
    <div class="verdict mute" data-v>not verified yet</div>
    <ul data-checks></ul>
    <div class="btns">
      <button class="primary" data-act="verify" data-wait>Verify against chain</button>
      <button data-act="tamper" data-wait title="Change one hex digit of the state root, then verify">Tamper one digit</button>
      <a class="mono" style="align-self:center;font-size:12px" href="${REPO}/blob/main/docs/receipts/receipt-${r.market}-${r.n}.json">json</a>
    </div>
  </div>`;
}

function render(s: Snapshot) {
  const items = [...s.items].reverse();
  shell(`${hero(s)}
    ${stats(s)}
    ${how}
    <section id="batches"><h2>Batches</h2>
      <p class="lead">Each batch header is posted on chain and checked here against the operator's registered ML-DSA-87 key. The watchtower's verdict is whatever it posted on chain:
      silence when its replay matches, a signed alert when it doesn't.</p>
      <div class="batches">${s.batches.slice().reverse().map((b) => batchCard(b, s.verified)).join("")}</div>
    </section>
    <section id="inbox"><h2>What the public sees</h2>
      <p class="lead">Every Hushbook post in ${HOST}'s inbox since the market opened (${num(s.items.length)} of ${num(s.head - GENESIS_SEQ + 1)} entries; the rest belong to other users of the host).
      Deposits are public. Orders are ciphertext.</p>
      <div class="feed"><div class="scroll"><table>
        <thead><tr><th>inbox</th><th class="hide-s">block</th><th>kind</th><th>poster</th><th>what anyone can read</th></tr></thead>
        <tbody>${items.map(feedRow).join("")}</tbody></table></div></div>
    </section>
    <section id="receipts"><h2>Settlement receipts</h2>
      <p class="lead">One JSON file per batch proves it is settled on QoreChain. Your browser re-reads everything from the chain to check it.
      Batch 3 is settled and correctly signed, and still fails: the watchtower's alert is on chain.</p>
      <div class="receipts">${receipts.map(receiptCard).join("")}</div>
    </section>`);
  if (!s.verified) {
    document.getElementById("live")!.innerHTML = `<i style="background:var(--warn)"></i>snapshot to inbox ${num(s.head)} · checking against the chain…`;
    document.querySelectorAll<HTMLButtonElement>("[data-wait]").forEach((b) => (b.disabled = true));
    return;
  }
  const hostNow = s.hostLatest ? ` · ${HOST} batch ${s.hostLatest.batchIndex}` : "";
  document.getElementById("live")!.innerHTML = `<i></i>testnet · block ${num(s.height)} · inbox ${num(s.head)}${hostNow}`;

  receipts.forEach((r, idx) => {
    const card = document.getElementById(`rc-${idx}`)!;
    const run = async (tamper: boolean) => {
      const btns = card.querySelectorAll("button");
      btns.forEach((b) => (b.disabled = true));
      const v = card.querySelector("[data-v]")!;
      const ul = card.querySelector("[data-checks]")!;
      v.className = "verdict mute";
      v.textContent = tamper ? "verifying a tampered copy…" : "verifying against the chain…";
      ul.innerHTML = "";
      try {
        const copy: Receipt = JSON.parse(JSON.stringify(r));
        if (tamper) {
          const sr = copy.header.stateRoot;
          copy.header.stateRoot = sr.slice(0, -1) + (sr.endsWith("0") ? "1" : "0");
        }
        const res = await verifyReceipt(copy, s);
        v.className = `verdict ${res.valid ? "ok" : "bad"}`;
        v.textContent = `${res.valid ? "VALID" : "NOT VALID"}${tamper ? " (one digit of the state root changed)" : ""}`;
        ul.innerHTML = res.checks.map(([k, ok, why]) => `<li><span class="${ok ? "ok" : "bad"}">${ok ? "✓" : "✗"}</span><span>${k}<small>${esc(why)}</small></span></li>`).join("");
      } catch (e) {
        v.className = "verdict bad";
        v.textContent = `could not verify: ${(e as Error).message}`;
      }
      btns.forEach((b) => (b.disabled = false));
    };
    card.querySelector('[data-act="verify"]')!.addEventListener("click", () => run(false));
    card.querySelector('[data-act="tamper"]')!.addEventListener("click", () => run(true));
  });
}

async function start() {
  shell(`${hero()}<div class="loading"><div class="spin"></div><div id="prog">loading…</div></div>`);
  // Draw the shipped snapshot at once, then check it against the chain.
  try {
    render(await preview());
  } catch {
    /* no snapshot: the verified load below still works */
  }
  try {
    const s = await load((m) => {
      const live = document.getElementById("live");
      if (live) live.innerHTML = `<i style="background:var(--warn)"></i>${esc(m)}…`;
      const p = document.getElementById("prog");
      if (p) p.textContent = m + "…";
    });
    render(s);
    live(s);
  } catch (e) {
    shell(`${hero()}<div class="err">Could not read the chain: ${esc((e as Error).message)}. The public testnet nodes may be busy; reload in a moment.</div>`);
  }
}

// After the first render, read anything posted since the snapshot. The page
// is already correct up to the snapshot; this only extends it.
async function live(s: Snapshot) {
  const el = document.getElementById("live")!;
  const status = (t: string) => (el.innerHTML = `<i></i>testnet · block ${num(s.height)} · inbox ${num(s.head)} verified · ${t}`);
  status("syncing newer entries…");
  try {
    const r = await sync();
    if (r.added) {
      const next = await load(() => {});
      render(next);
      return live(next);
    }
    status(r.head > s.head ? `up to date to ${num(r.head)}, nothing new for Hushbook` : "up to date");
  } catch {
    status("live sync paused (busy node); showing the verified snapshot");
  }
  setTimeout(() => live(s), 60_000);
}

start();
