import {
  getSeries,
  getUser,
  getWork,
  getWorkContent,
  setFetcher,
} from "@fujocoded/ao3.js";
import { recordAo3Request, recordCacheHit, recordError } from "./cacheStats.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const THREE_HOURS_MS = 3 * HOUR_MS;

// Default cap per cache. When full, the least recently used entry is dropped.
const DEFAULT_MAX_ENTRIES = 2000;

// How often every cache drops expired entries that nobody asked for again.
const SWEEP_INTERVAL_MS = 10 * MINUTE_MS;

type CacheKey = string | number;

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

type WorkData = Awaited<ReturnType<typeof getWork>>;
type SeriesData = Awaited<ReturnType<typeof getSeries>>;
type UserData = Awaited<ReturnType<typeof getUser>>;
type WorkContentData = Awaited<ReturnType<typeof getWorkContent>>;

// Cooldown before a failed link is retried, so repeated posts of a broken
// link don't each trigger a fresh AO3 request.
const FAILURE_TTL_MS = 15 * 1000;

// "rateLimited": AO3 is limiting the bot's own requests (429/502).
// "overloaded": AO3 is struggling for everyone (503/529), or our own queue
// is too long to answer in reasonable time.
export type Ao3BusyReason = "rateLimited" | "overloaded";

// Thrown instead of contacting AO3 while it's asked us to back off or our
// own queue is too long. Not the item's fault, so it doesn't start the
// per-item failure cooldown below.
export class Ao3BusyError extends Error {
  constructor(readonly reason: Ao3BusyReason = "overloaded") {
    super("AO3 is busy; not sending more requests for now.");
    this.name = "Ao3BusyError";
  }
}

// Thrown when getOrSet is still in the cooldown above.
export class RecentFailureError extends Error {
  constructor() {
    super("AO3 request recently failed for this item; try again in a bit.");
    this.name = "RecentFailureError";
  }
}

const allCaches = new Set<Cache<unknown>>();

// Map keeps insertion order, so the first key is always the least recently
// used one: get() re-inserts a hit at the end, and set() evicts from the front.
export class Cache<T> {
  private readonly store = new Map<CacheKey, CacheEntry<T>>();
  private readonly inFlight = new Map<CacheKey, Promise<T>>();
  private readonly failures = new Map<CacheKey, number>();

  // statsName feeds /cachestats (utils/cacheStats.ts). Left unset for
  // internal caches like the raw-HTML fetch cache.
  constructor(
    private readonly ttlMs: number = HOUR_MS,
    private readonly statsName?: string,
    private readonly maxEntries: number = DEFAULT_MAX_ENTRIES,
  ) {
    allCaches.add(this as Cache<unknown>);
  }

  set(key: CacheKey, value: T): void {
    this.store.delete(key);
    this.store.set(key, {
      data: value,
      expiresAt: Date.now() + this.ttlMs,
    });
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value as CacheKey;
      this.store.delete(oldest);
    }
  }

  get(key: CacheKey): T | null {
    const entry = this.store.get(key);
    if (!entry) return null;

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }

    // Moves the entry to the back of the eviction line. expiresAt is left
    // alone so popular works still get fresh stats from AO3 after the TTL.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.data;
  }

  // Drops expired entries and finished failure cooldowns.
  sweep(now: number = Date.now()): void {
    for (const [key, entry] of this.store) {
      if (now > entry.expiresAt) this.store.delete(key);
    }
    for (const [key, until] of this.failures) {
      if (now >= until) this.failures.delete(key);
    }
  }

  async getOrSet(key: CacheKey, loader: () => Promise<T>): Promise<T> {
    const cached = this.get(key);
    if (cached !== null) {
      if (this.statsName) recordCacheHit(this.statsName);
      return cached;
    }

    const failedUntil = this.failures.get(key);
    if (failedUntil && Date.now() < failedUntil) {
      throw new RecentFailureError();
    }

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    if (this.statsName) recordAo3Request(this.statsName);

    const promise = (async () => {
      try {
        const value = await loader();
        this.set(key, value);
        this.failures.delete(key);
        return value;
      } catch (error) {
        if (!(error instanceof Ao3BusyError)) {
          this.failures.set(key, Date.now() + FAILURE_TTL_MS);
          if (this.statsName) recordError(this.statsName);
        }
        throw error;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }

  clear(): void {
    this.store.clear();
    this.inFlight.clear();
    this.failures.clear();
  }
}

// unref() so the timer never keeps the process alive on shutdown.
setInterval(() => {
  for (const cache of allCaches) cache.sweep();
}, SWEEP_INTERVAL_MS).unref();

export const workCache = new Cache<WorkData>(HOUR_MS, "work");
export const seriesCache = new Cache<SeriesData>(HOUR_MS, "series");
export const fullSeriesCache = new Cache<SeriesData>(HOUR_MS, "series");
export const workChapterCache = new Cache<WorkData>(HOUR_MS, "chapter");
export const workContentCache = new Cache<WorkContentData>(HOUR_MS, "content");
export const userCache = new Cache<UserData>(THREE_HOURS_MS, "user");

// Retries a failed request with growing backoff (1.5s, then 3s).
async function withRetry<T>(
  loader: () => Promise<T>,
  attempts = 3,
  baseDelayMs = 1500,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await loader();
    } catch (error) {
      if (attempt >= attempts) throw error;
      // Retrying right away would only make a rate limit worse.
      if (error instanceof Ao3BusyError) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, baseDelayMs * attempt),
      );
    }
  }
}

export async function cachedGetWork(workId: CacheKey) {
  return workCache.getOrSet(workId, () => getWork({ workId }));
}

// First page of a series only (up to 20 works). Fine for embeds, which just
// need the metadata. Use cachedGetFullSeries when you need every work.
export async function cachedGetSeries(seriesId: CacheKey) {
  return seriesCache.getOrSet(seriesId, async () => {
    const series = await getSeries({ seriesId });
    // Unlike getWork, ao3.js's series parser doesn't validate the page
    // actually parsed — an incomplete/broken AO3 response comes back as a
    // "successful" series with an empty name and no works instead of
    // throwing, which would otherwise get cached as good data for an hour.
    if (!series.name)
      throw new Error(
        "Series name is empty — AO3 likely returned an incomplete page",
      );
    return series;
  });
}

// Every work in a series, fetched page by page (AO3 shows 20 per page).
// Each page request takes its own ao3Limiter slot inside fetchAo3Text, so
// requests stay spaced out. Nobody may wrap AO3 calls in
// ao3Limiter.schedule themselves: with maxConcurrent: 1, the nested fetch
// would wait on the outer job forever.
export async function cachedGetFullSeries(seriesId: CacheKey) {
  return fullSeriesCache.getOrSet(seriesId, async () => {
    const first = await getSeries({ seriesId, page: 1 });
    if (!first.name)
      throw new Error(
        "Series name is empty — AO3 likely returned an incomplete page",
      );

    const works = [...first.works];
    for (let page = 2; page <= first.pages.total; page++) {
      const next = await getSeries({ seriesId, page });
      if (!next.works.length) break; // safety net against a bad/empty page
      works.push(...next.works);
    }

    return { ...first, works, pages: { total: first.pages.total, current: 1 } };
  });
}

export async function cachedGetUser(username: string) {
  return userCache.getOrSet(username, () => getUser({ username }));
}

function chapterCacheKey(
  workId: CacheKey,
  chapterId?: number | string | null,
): string {
  return `${workId}:${chapterId ?? "default"}`;
}

export async function cachedGetWorkChapter(
  workId: CacheKey,
  chapterId?: number,
) {
  const key = chapterCacheKey(workId, chapterId);
  return workChapterCache.getOrSet(key, () => getWork({ workId, chapterId }));
}

export async function cachedGetWorkContent(
  workId: CacheKey,
  chapterId?: number,
) {
  const key = chapterCacheKey(workId, chapterId);
  return workContentCache.getOrSet(key, () =>
    getWorkContent({ workId, chapterId }),
  );
}

// Shared raw-HTML cache for every ao3.js fetch, wired in via setFetcher
// below, so e.g. getWork and getWorkContent for the same page share one
// download. Kept short and small: pages can be large, and the parsed caches
// above already hold everything the bot needs for longer.
const rawHtmlCache = new Cache<string>(10 * MINUTE_MS, undefined, 200);

// Asks the manager process to fetch, so all shards share one queue and pause.
const GATEWAY_TIMEOUT_MS = 3 * MINUTE_MS;
const waiting = new Map<number, (message: any) => void>();
let nextRequestId = 0;

process.on("message", (message: any) => {
  if (message?.type === "ao3:result") waiting.get(message.id)?.(message);
});

function askGateway(url: string, cookie: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = ++nextRequestId;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Ao3BusyError("overloaded"));
    }, GATEWAY_TIMEOUT_MS);

    waiting.set(id, (message) => {
      clearTimeout(timer);
      waiting.delete(id);
      if (message.busy) reject(new Ao3BusyError(message.busy));
      else if (message.error) reject(new Error(message.error));
      else resolve(message.text);
    });

    process.send!({ type: "ao3:fetch", id, url, cookie });
  });
}

export async function fetchAo3Text(
  url: string,
  cookie: string = "",
): Promise<string> {
  return withRetry(() => askGateway(url, cookie));
}
export async function cachedFetchText(
  url: string,
  cookie: string = "",
): Promise<string> {
  const key = `${url}::${cookie}`;
  // Retry happens inside fetchAo3Text, not around a caller, so it's a real
  // second network attempt rather than hitting this cache's own cooldown.
  return rawHtmlCache.getOrSet(key, () => fetchAo3Text(url, cookie));
}

setFetcher(async (input, init) => {
  const url = typeof input === "string" ? input : input.toString();
  const headers = init?.headers as Record<string, string> | undefined;
  const text = await cachedFetchText(url, headers?.Cookie ?? "");
  return new Response(text);
});
