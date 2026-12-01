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

function prepareAttempt(attempt: number): string {
  if (attempt === 0) return REST_NODES[0]!;
  // The back-off itself is awaited in attemptRequest; this only counts it.
  if (attempt % REST_NODES.length === 0) netStats.retries++;
  else netStats.failovers++;
  return REST_NODES[attempt % REST_NODES.length]!;
}

async function requestNode(url: string, node: string, init?: RequestInit): Promise<Response> {
  netStats.requests++;
  netStats.byNode[node] = (netStats.byNode[node] ?? 0) + 1;
  const res = await fetch(rewrite(url, node), { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 429 || res.status >= 500) throw new Error(`${node} answered ${res.status}`);
  const body = await res.arrayBuffer();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

export const failoverFetch: typeof fetch = async (input, init) => {
  let url: string;
  if (typeof input === "string") url = input;
  else if (input instanceof URL) url = input.href;
  else url = input.url;
  if (!REST_NODES.some((n) => url.startsWith(n))) return fetch(input, init);
  const attemptRequest = async (attempt: number, last?: unknown): Promise<Response> => {
    if (attempt >= ATTEMPTS) throw last instanceof Error ? last : new Error(String(last));
    const node = prepareAttempt(attempt);
    if (attempt > 0 && attempt % REST_NODES.length === 0) await sleep(500 * attempt);
    try {
      return await requestNode(url, node, init);
    } catch (e) {
      netStats.lastError = `${node}: ${(e as Error).message}`;
      return attemptRequest(attempt + 1, e);
    }
  };
  return attemptRequest(0);
};
