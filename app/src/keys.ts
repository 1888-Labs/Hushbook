// Testnet accounts. Each file holds a mnemonic (secp256k1 + the ML-DSA-87 key
// QoreChain derives from it) and a 64-byte ML-KEM-1024 seed. The operator also
// holds the venue's ML-DSA-44 qledger seed. Files are 0600 and never printed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Bip39, Random } from "@cosmjs/crypto";
import { RdkTxClient, bytesToHex, createRdkClient, kemKeypairFromSeed, pqcKeypairFromEnv, qledgerKeypairFromSeed, signerFromEnv } from "@qorechain/rdk";
import { DIR, GAS_PRICE, REST_NODES, RPC_NODES } from "./config.ts";
import { failoverFetch } from "./net.ts";

export const ROLES = ["operator", "watchtower", "ana", "ben"] as const;
export type Role = (typeof ROLES)[number];

export interface AccountFile {
  role: Role;
  network: "qorechain-diana";
  address: string;
  mnemonic: string;
  /** ML-KEM-1024 seed (64 bytes hex): opens sealed orders. */
  kemSeed: string;
  /** Operator only: the venue's qledger-v1 ML-DSA-44 seed (32 bytes hex). */
  venueSeed?: string;
}

export const rdk = createRdkClient({ network: "testnet", endpoints: { rest: REST_NODES[0], rpc: RPC_NODES[0] }, fetch: failoverFetch });
export const rest = rdk.rest;

const file = (role: string) => path.join(DIR, `${role}.json`);

export async function initAccounts(): Promise<AccountFile[]> {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  return Promise.all(ROLES.map(async (role) => {
    const f = file(role);
    if (!existsSync(f)) {
      const mnemonic = Bip39.encode(Random.getBytes(32)).toString();
      const signer = await signerFromEnv({ QORE_MNEMONIC: mnemonic });
      if (!signer) throw new Error(`could not create signer for ${role}`);
      const [a] = await signer.getAccounts();
      if (!a) throw new Error(`could not derive ${role} account`);
      const acct: AccountFile = { role, network: "qorechain-diana", address: a.address, mnemonic, kemSeed: bytesToHex(Random.getBytes(64)) };
      if (role === "operator") acct.venueSeed = bytesToHex(Random.getBytes(32));
      writeFileSync(f, JSON.stringify(acct, null, 2), { mode: 0o600 });
    }
    return load(role);
  }));
}

export function load(role: Role): AccountFile {
  const f = file(role);
  if (!existsSync(f)) throw new Error(`no ${role} account yet: run  hushbook keys`);
  return JSON.parse(readFileSync(f, "utf8")) as AccountFile;
}

export function kem(acct: AccountFile) {
  return kemKeypairFromSeed(acct.kemSeed);
}

export function venue() {
  const op = load("operator");
  return qledgerKeypairFromSeed(op.venueSeed!);
}

/** The account's ML-DSA-87 keypair, as the chain knows it. */
export async function pqc(acct: AccountFile) {
  const r = await pqcKeypairFromEnv(rdk, acct.address, { QORE_MNEMONIC: acct.mnemonic });
  if (!r) throw new Error(`no post-quantum key for ${acct.role}`);
  return r;
}

/**
 * A transaction client that signs every transaction with secp256k1 and
 * ML-DSA-87, broadcasting through RPC node `node` (an index into RPC_NODES).
 */
export async function connect(role: Role, node = 0) {
  const acct = load(role);
  const signer = await signerFromEnv({ QORE_MNEMONIC: acct.mnemonic });
  if (!signer) throw new Error(`could not create signer for ${role}`);
  const p = await pqc(acct);
  const rpc = RPC_NODES[node % RPC_NODES.length]!;
  const tx = await RdkTxClient.connect(rpc, signer, { gasPrice: GAS_PRICE, pqcKeypair: p.keypair, includePqcPublicKey: p.includePqcPublicKey, rest: REST_NODES[0] });
  return { tx, acct, pqc: p, rpc };
}
