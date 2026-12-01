// Writes web/public/inbox-snapshot.json: the host inbox from the market's
// genesis to the current head, so the viewer can render without searching
// every transaction the host ever had. Public data only, no keys.
//
// Hushbook posts and venue deposits keep their payload; every other entry
// keeps only its SHA-256 data hash, which is all the inbox accumulator needs.
// The browser recomputes the accumulator and compares it with the chain's, so
// a stale or edited snapshot is caught, never trusted.
//
//   cd app && npx tsx ../web/scripts/snapshot.ts
import { writeFileSync } from "node:fs";
import { bytesToHex, postedDataHash } from "@qorechain/rdk";
import { headSequence, readEntries } from "../../app/src/inbox.ts";
import { CHAIN_ID, HOST } from "../../app/src/config.ts";
import { decode } from "../../app/src/wire.ts";
import { GENESIS_SEQ } from "../src/config.ts";

const head = await headSequence();
const from = GENESIS_SEQ - 1;
const entries = await readEntries(from, head);
const out = entries.map((e) => {
  const keep = e.poster.startsWith("deposit:") || !!decode(e.payload);
  return keep ? { h: e.height, p: e.poster, d: bytesToHex(e.payload) } : { h: e.height, p: e.poster, dh: bytesToHex(postedDataHash(e.payload)) };
});
const file = new URL("../public/inbox-snapshot.json", import.meta.url);
writeFileSync(file, JSON.stringify({ chainId: CHAIN_ID, host: HOST, from, to: head, entries: out }));
console.log(`snapshot: inbox ${from + 1}..${head}, ${out.length} entries, ${out.filter((x) => "d" in x).length} with payloads`);
