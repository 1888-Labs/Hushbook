// Network, host rollup and file locations. Every value can be overridden from
// the environment so the same code runs against another host rollup.
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Optional settings from app/.env (see app/.env.example). Variables already set
// in the shell win over the file. Every module that reads HUSHBOOK_* imports
// this one first, so the file is loaded before any of them is read.
const ENV_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env");
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

export const CHAIN_ID = "qorechain-diana";

/**
 * The based qledger-v1 rollup whose inbox Hushbook writes to. Hushbook does
 * not own it: anyone may post to a based rollup's inbox, and the chain orders
 * every post. Hushbook's own batches are chained by their headers.
 */
export const HOST = process.env.HUSHBOOK_HOST ?? "setoff-1";

/** The two independent public testnet nodes. Reads fail over between them. */
export const REST_NODES = (process.env.HUSHBOOK_REST ?? "https://api-testnet.qore.host,https://api-testnet-2.qore.host").split(",");
export const RPC_NODES = (process.env.HUSHBOOK_RPC ?? "https://rpc-testnet.qore.host,https://rpc-testnet-2.qore.host").split(",");

export const EXPLORER_TX = "https://dashboard.qorechain.io/explorer/tx/";

/** Keys and local state. Never inside the repository. */
export const DIR = process.env.HUSHBOOK_DIR ?? path.join(os.homedir(), ".config", "hushbook");

export const ENGINE_BIN =
  process.env.HUSHBOOK_ENGINE ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../engine/target/release/hushbook-engine");

export const GAS_PRICE = "0.15uqor";
