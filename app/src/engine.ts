// The Rust engine, called as a subprocess. The matcher and the watchtower both
// go through here, so they run the exact same matching code.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { ENGINE_BIN } from "./config.ts";

export type Side = "yes" | "no";

export type EngineEvent =
  | { type: "deposit"; seq: number; trader: string; amount: number }
  | { type: "order"; seq: number; trader: string; id: string; side: Side; price: number; size: number }
  | { type: "cancel"; seq: number; trader: string; id: string }
  | { type: "withdraw"; seq: number; trader: string; amount: number }
  | { type: "resolve"; seq: number; by: string; outcome: Side };

export interface Account { free: number; locked: number; yes: number; no: number }
export interface Order { id: string; trader: string; side: Side; price: number; remaining: number; seq: number }
export interface State {
  market: { id: string; question: string; operator: string; outcome: Side | null; pool: number };
  accounts: Record<string, Account>;
  bids: Order[];
  asks: Order[];
  last_seq: number;
  fill_count: number;
}
export interface Fill {
  n: number; seq: number; maker: string; maker_order: string; taker: string; taker_order: string;
  yes_buyer: string; no_buyer: string; price: number; qty: number; skim: number;
}
export interface Payout { seq: number; trader: string; amount: number }
export interface Reject { seq: number; reason: string }

export interface EngineResult {
  prev_state_root: string;
  state_root: string;
  fills_root: string;
  total_held: number;
  state: State;
  fills: Fill[];
  payouts: Payout[];
  rejects: Reject[];
}

export function runEngine(req: {
  state?: State | null;
  init?: { id: string; question: string; operator: string };
  events: EngineEvent[];
  mode?: { skim: number };
}): EngineResult {
  if (!existsSync(ENGINE_BIN)) throw new Error(`engine not built: run  cargo build --release  in engine/ (looked for ${ENGINE_BIN})`);
  const r = spawnSync(ENGINE_BIN, ["apply"], { input: JSON.stringify(req), encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`engine failed: ${r.stderr || r.error?.message}`);
  return JSON.parse(r.stdout) as EngineResult;
}
