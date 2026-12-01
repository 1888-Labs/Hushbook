// Browser stand-in for app/src/config.ts: the same network, no filesystem.
export const CHAIN_ID = "qorechain-diana";
export const HOST = "setoff-1";
export const REST_NODES = ["https://api-testnet.qore.host", "https://api-testnet-2.qore.host"];
export const RPC_NODES = ["https://rpc-testnet.qore.host", "https://rpc-testnet-2.qore.host"];
export const EXPLORER_TX = "https://dashboard.qorechain.io/explorer/tx/";
export const EXPLORER = "https://dashboard.qorechain.io/explorer";
export const REPO = "https://github.com/1888-Labs/Hushbook";

/** The market this viewer shows: its genesis post's inbox sequence on the host. */
export const MARKET = "hb-1";
export const GENESIS_SEQ = 2350;

/** Display names for the public testnet accounts (all addresses are on chain anyway). */
export const NAMES: Record<string, string> = {
  qor1ep5ylc5vwljps0lzhhknd5t0y6svrzyxldv6c9: "operator",
  qor108rzgm3g7fnjn5562dsqx8e7va8r3xz42l2dy5: "watchtower",
  qor1xncp7arjjrqz48y5dvg6n6lsheyme0k9gw88s2: "ana",
  qor14ftlrx4zpcav50zfa0xzuzl7n86cxnrlt0lr64: "ben",
};
