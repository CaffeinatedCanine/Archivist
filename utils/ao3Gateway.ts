import type { Ao3BusyReason } from "./cache.ts";
import type { Shard } from "discord.js";
import { ao3Limiter } from "./ao3Limiter.ts";

const FETCH_TIMEOUT_MS = 30 * 1000;
const MAX_QUEUED_REQUESTS = 15;
const DEFAULT_PAUSE_MS = 60 * 1000;
const MAX_PAUSE_MS = 10 * 60 * 1000;
const PAGE_TTL_MS = 10 * 60 * 1000;
const MAX_PAGES = 200;

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const BACK_OFF_STATUSES = new Map<number, Ao3BusyReason>([
  [429, "rateLimited"],
  [502, "rateLimited"],
  [503, "overloaded"],
  [529, "overloaded"],
]);

type Result = { text: string } | { busy: Ao3BusyReason } | { error: string };

let pausedUntil = 0;
let pauseReason: Ao3BusyReason = "overloaded";

const pages = new Map<string, { text: string; expiresAt: number }>();
const inFlight = new Map<string, Promise<Result>>();

function pauseFromRetryAfter(header: string | null): number {
  if (header) {
    const seconds = Number(header);
    const ms = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(header) - Date.now();
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, MAX_PAUSE_MS);
  }
  return DEFAULT_PAUSE_MS;
}

async function download(url: string, cookie: string): Promise<Result> {
  // A pause can start while this request was waiting in the queue.
  if (Date.now() < pausedUntil) return { busy: pauseReason };

  const response = await fetch(url, {
    headers: cookie ? { ...BROWSER_HEADERS, Cookie: cookie } : BROWSER_HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  const reason = BACK_OFF_STATUSES.get(response.status);
  if (reason) {
    const pauseMs = pauseFromRetryAfter(response.headers.get("Retry-After"));
    pausedUntil = Date.now() + pauseMs;
    pauseReason = reason;
    console.warn(
      `AO3 returned HTTP ${response.status}; pausing all shards for ${Math.round(pauseMs / 1000)}s`,
    );
    return { busy: reason };
  }
  if (!response.ok) {
    return { error: `AO3 returned HTTP ${response.status} for ${url}` };
  }

  const text = await response.text();
  const key = `${url}::${cookie}`;
  pages.delete(key);
  pages.set(key, { text, expiresAt: Date.now() + PAGE_TTL_MS });
  if (pages.size > MAX_PAGES) pages.delete(pages.keys().next().value!);
  return { text };
}

async function getPage(url: string, cookie: string): Promise<Result> {
  const key = `${url}::${cookie}`;
  const hit = pages.get(key);
  if (hit && hit.expiresAt > Date.now()) return { text: hit.text };

  const pending = inFlight.get(key);
  if (pending) return pending;

  if (Date.now() < pausedUntil) return { busy: pauseReason };
  const { RECEIVED, QUEUED } = ao3Limiter.counts();
  if (RECEIVED + QUEUED >= MAX_QUEUED_REQUESTS) return { busy: "overloaded" };

  const request = ao3Limiter
    .schedule(() => download(url, cookie))
    .catch((error): Result => ({ error: `${error} (${url})` }))
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

export function attachGateway(shard: Shard) {
  shard.on("message", async (message: any) => {
    if (message?.type !== "ao3:fetch") return;
    const result = await getPage(message.url, message.cookie);
    await shard
      .send({ type: "ao3:result", id: message.id, ...result })
      .catch(console.error);
  });
}
