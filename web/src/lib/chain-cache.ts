import type { OptionChainSnapshot } from "./types";

/** A book older than this is never served, not even as a stale fallback. */
export const STALE_MS = 60_000;
/** A failed or refused upstream attempt is replayed for this long, so outage traffic does not follow viewers. */
export const NEGATIVE_MS = 10_000;
/** Keys are canonical (listed book and expiry), so this only guards against a runaway. */
const MAX_ENTRIES = 200;
const MAX_AGE_MS = 10 * 60_000;

type Entry = { at: number; value: OptionChainSnapshot };
type Negative = { at: number; value?: OptionChainSnapshot; error?: unknown };

const store = new Map<string, Entry>();
const negative = new Map<string, Negative>();
const inflight = new Map<string, Promise<OptionChainSnapshot>>();
/** Expiries the last live load listed, keyed by the book without its expiry. */
const listed = new Map<string, string[]>();

export function rememberExpiries(bookKey: string, expiries: string[]) {
  listed.set(bookKey, expiries);
}

export function listedExpiries(bookKey: string): string[] {
  return listed.get(bookKey) ?? [];
}

export function chainCacheKey(parts: {
  symbol: string;
  exchange?: string;
  segment?: string;
  expiry?: string;
}): string {
  return [parts.exchange ?? "", parts.segment ?? "", parts.symbol, parts.expiry ?? ""]
    .join("|")
    .toUpperCase();
}

function freshMs(value: OptionChainSnapshot): number {
  return value.marketOpen ? 400 : 30_000;
}

export function readChainCache(
  key: string,
  now = Date.now(),
): { hit: "fresh" | "stale" | "miss"; value?: OptionChainSnapshot; ageMs?: number } {
  const row = store.get(key);
  if (!row) return { hit: "miss" };
  const ageMs = now - row.at;
  if (ageMs <= freshMs(row.value)) return { hit: "fresh", value: row.value, ageMs };
  if (ageMs <= STALE_MS) return { hit: "stale", value: row.value, ageMs };
  return { hit: "miss", value: row.value, ageMs };
}

function trim(map: Map<string, { at: number }>, now: number, maxAge: number) {
  for (const [key, row] of map) {
    if (now - row.at > maxAge) map.delete(key);
  }
  // Maps iterate in insertion order and a write re-inserts its key, so the first keys are the oldest.
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function writeChainCache(key: string, value: OptionChainSnapshot, now = Date.now()) {
  store.delete(key);
  store.set(key, { at: now, value });
  negative.delete(key);
  trim(store, now, MAX_AGE_MS);
}

/** The replayed outcome of an upstream attempt that failed or was refused moments ago, if any. */
export function readNegative(key: string, now = Date.now()): Negative | null {
  const row = negative.get(key);
  if (!row) return null;
  if (now - row.at > NEGATIVE_MS) {
    negative.delete(key);
    return null;
  }
  return row;
}

export function writeNegative(key: string, outcome: { value?: OptionChainSnapshot; error?: unknown }, now = Date.now()) {
  negative.delete(key);
  negative.set(key, { at: now, ...outcome });
  trim(negative, now, NEGATIVE_MS);
}

/** Concurrent callers for the same book share one upstream request. */
export function coalesceChain(
  key: string,
  load: () => Promise<OptionChainSnapshot>,
): Promise<OptionChainSnapshot> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const run = load().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, run);
  return run;
}

export function chainCacheStats(now = Date.now()): { entries: number; oldestAgeMs: number | null } {
  let oldest: number | null = null;
  for (const row of store.values()) {
    const age = now - row.at;
    if (oldest == null || age > oldest) oldest = age;
  }
  return { entries: store.size, oldestAgeMs: oldest };
}

export function clearChainCache() {
  store.clear();
  negative.clear();
  inflight.clear();
  listed.clear();
}
