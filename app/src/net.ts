// Redundant reads: every REST call goes to the primary node and fails over to
// the second public node on a network error, a 429 or a 5xx. The same idea as
// running twin feeds: one slow or rate-limited node never stalls the
// watchtower. Counters feed the dashboard.
import { REST_NODES } from "./config.ts";

export const netStats = { requests: 0, failovers: 0, retries: 0, lastError: "" as string, byNode: {} as Record<string, number> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ATTEMPTS = Number(process.env.HUSHBOOK_NET_ATTEMPTS ?? 12);
const TIMEOUT_MS = Number(process.env.HUSHBOOK_NET_TIMEOUT_MS ?? 15_000);

function rewrite(url: string, node: string): string {
  for (const n of REST_NODES) if (url.startsWith(n)) return node + url.slice(n.length);
  return url;
}

export const failoverFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!REST_NODES.some((n) => url.startsWith(n))) return fetch(input, init);
  let last: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const node = REST_NODES[attempt % REST_NODES.length]!;
    if (attempt > 0) {
      if (attempt % REST_NODES.length === 0) {
        netStats.retries++;
        await sleep(500 * attempt);
      } else netStats.failovers++;
    }
    netStats.requests++;
    netStats.byNode[node] = (netStats.byNode[node] ?? 0) + 1;
    try {
      // A node that has not answered within the timeout is treated as down.
      const res = await fetch(rewrite(url, node), { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 429 || res.status >= 500) {
        last = new Error(`${node} answered ${res.status}`);
        netStats.lastError = String((last as Error).message);
        continue;
      }
      // Read the body here, so a connection dropped mid-response is retried
      // on the other node instead of failing later in the caller.
      const body = await res.arrayBuffer();
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (e) {
      last = e;
      netStats.lastError = `${node}: ${(e as Error).message}`;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
};
