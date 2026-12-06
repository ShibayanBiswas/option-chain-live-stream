import { BseBlockedError, getBseOptionChain } from "./bse";
import { derivativesSessionOpen } from "./session";
import { getBseCachedChain, savedLabel } from "./bse-cache";
import {
  STALE_MS,
  chainCacheKey,
  coalesceChain,
  listedExpiries,
  readChainCache,
  readNegative,
  rememberExpiries,
  writeChainCache,
  writeNegative,
} from "./chain-cache";
import { upcomingExpiry } from "./display";
import { expiryIso, isListedExpiryLive } from "./expiry";
import { getNseOptionChain } from "./nse";
import { resolveInstrument } from "./universe";
import type { Exchange, OptionChainSnapshot, Segment } from "./types";

/** The request names something the desk does not list. Routes answer 400 with this message. */
export class ChainRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChainRequestError";
  }
}

/** Only a request error is shown as written. Anything from upstream or the parser reads "Chain unavailable". */
export function publicChainError(err: unknown): string {
  return err instanceof ChainRequestError ? err.message : "Chain unavailable";
}

export type ChainParams = { symbol: string; expiry?: string; exchange?: string; segment?: string };
/** A listed book, with the exchange's own names, and a listed expiry (or none before the first load). */
export type ResolvedChain = { symbol: string; exchange: Exchange; segment: Segment; expiry?: string };

async function loadFresh(params: ResolvedChain): Promise<OptionChainSnapshot> {
  const instrument = await resolveInstrument(params.symbol, params.exchange, params.segment);
  if (!instrument) throw new ChainRequestError(`No listed contract for ${params.symbol}`);

  if (instrument.exchange === "BSE") {
    if (!instrument.bseScrip) {
      throw new Error(`No contract code for ${instrument.symbol}`);
    }
    try {
      const live = await getBseOptionChain({
        symbol: instrument.symbol,
        scripCd: instrument.bseScrip,
        expiry: params.expiry,
        segment: instrument.segment,
      });
      return { ...live, segment: instrument.segment, marketOpen: live.marketOpen, stale: false };
    } catch (err) {
      // Blocked, rate-limited, breaker open or timed out: every case is "BSE live data unavailable".
      if (!(err instanceof BseBlockedError)) console.error("bse chain", err);
      const cached = getBseCachedChain(instrument.symbol, params.expiry);
      if (!cached) throw new Error(`Chain unavailable for ${instrument.symbol}`);
      return {
        ...cached,
        segment: instrument.segment,
        stale: true,
        marketOpen: derivativesSessionOpen(),
      };
    }
  }

  return getNseOptionChain({
    symbol: instrument.symbol,
    expiry: params.expiry,
    type: instrument.nseType ?? "Equity",
    segment: instrument.segment,
  });
}

const bookKey = (book: ResolvedChain) => chainCacheKey({ ...book, expiry: "" });
const nearestLive = (listed: string[]) => upcomingExpiry(listed, "") || undefined;

/** The listed spelling of an expiry, matched by its date so "08 Dec 2026" finds "08-Dec-2026". */
function findListed(listed: string[], wanted: string): string | undefined {
  const iso = expiryIso(wanted);
  const plain = wanted.trim().toUpperCase();
  return listed.find((raw) => (iso ? expiryIso(raw) === iso : raw.trim().toUpperCase() === plain));
}

/** The book's listed expiries. A cold instance, or a name not yet seen, costs one shared nearest-expiry load. */
async function listedFor(book: ResolvedChain, need: string[]): Promise<string[]> {
  const known = listedExpiries(bookKey(book));
  if (known.length && need.every((wanted) => findListed(known, wanted))) return known;
  // The nearest expiry's entry is the one viewers already share, so this is usually a cache hit.
  const nearest = await loadBook({ ...book, expiry: nearestLive(known) });
  const learned = listedExpiries(bookKey(book));
  return learned.length ? learned : nearest.expiries;
}

async function resolveBook(requested: ChainParams): Promise<ResolvedChain> {
  const instrument = await resolveInstrument(requested.symbol, requested.exchange, requested.segment);
  if (!instrument) throw new ChainRequestError(`No listed contract for ${requested.symbol}`);
  return { symbol: instrument.symbol, exchange: instrument.exchange, segment: instrument.segment };
}

/**
 * Canonical book and expiry for a request: the exchange's names for the book, and an expiry the
 * exchange lists. An unknown name or an unlisted expiry is a ChainRequestError. A listed expiry that
 * has stopped trading, or no expiry, means the nearest live one.
 */
export async function resolveChainParams(requested: ChainParams): Promise<ResolvedChain> {
  const book = await resolveBook(requested);
  const wanted = requested.expiry?.trim();
  if (!wanted) return { ...book, expiry: nearestLive(listedExpiries(bookKey(book))) };
  const listed = await listedFor(book, [wanted]);
  const match = findListed(listed, wanted);
  if (!match) throw new ChainRequestError(`${wanted} is not a listed expiry for ${book.symbol}`);
  return { ...book, expiry: isListedExpiryLive(match) ? match : nearestLive(listed) };
}

/** Custom view: the listed, still-trading expiries asked for, once each, in the order asked. */
export async function resolveExpiryList(
  requested: ChainParams,
  expiries: string[],
): Promise<{ book: ResolvedChain; expiries: string[] }> {
  const book = await resolveBook(requested);
  const wanted = expiries.map((raw) => raw.trim()).filter(Boolean);
  const listed = await listedFor(book, wanted);
  const out: string[] = [];
  for (const raw of wanted) {
    const match = findListed(listed, raw);
    if (!match) throw new ChainRequestError(`${raw} is not a listed expiry for ${book.symbol}`);
    if (isListedExpiryLive(match) && !out.includes(match)) out.push(match);
  }
  return { book, expiries: out };
}

/** One canonical book: fresh cache, a replayed recent failure, or one shared upstream load. */
async function loadBook(params: ResolvedChain): Promise<OptionChainSnapshot> {
  const key = chainCacheKey(params);
  const cached = readChainCache(key);
  if (cached.hit === "fresh" && cached.value) return cached.value;
  const recent = readNegative(key);
  if (recent) {
    if (recent.value) return recent.value;
    throw recent.error;
  }
  return coalesceChain(key, async () => {
    try {
      const live = await loadFresh(params);
      if (live.notice) {
        // BSE refused. A real book this instance saw beats the bundled snapshot while its expiry trades.
        // The fallback is never cached as live; it is only replayed for a few seconds.
        const answer =
          cached.value && isListedExpiryLive(cached.value.expiry)
            ? {
                ...cached.value,
                stale: true,
                notice: `BSE live data unavailable — last live book from ${savedLabel(cached.value.timestamp)}`,
              }
            : live;
        writeNegative(key, { value: answer });
        return answer;
      }
      writeChainCache(key, live);
      rememberExpiries(bookKey(params), live.expiries);
      // A first "no expiry" load also fills its expiry's entry, which later requests are keyed by.
      if (!params.expiry && live.expiry) writeChainCache(chainCacheKey({ ...params, expiry: live.expiry }), live);
      return live;
    } catch (err) {
      if (err instanceof ChainRequestError) throw err;
      // A recent book for an expiry that still trades may stand in, marked stale. Never an old or expired one.
      if (cached.value && (cached.ageMs ?? Infinity) <= STALE_MS && isListedExpiryLive(cached.value.expiry)) {
        const answer = { ...cached.value, stale: true };
        writeNegative(key, { value: answer });
        return answer;
      }
      writeNegative(key, { error: err });
      throw err;
    }
  });
}

export async function loadOptionChain(requested: ChainParams): Promise<OptionChainSnapshot> {
  return loadBook(await resolveChainParams(requested));
}
