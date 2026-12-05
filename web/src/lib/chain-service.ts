import { BseBlockedError, getBseOptionChain } from "./bse";
import { derivativesSessionOpen } from "./session";
import { getBseCachedChain, savedLabel } from "./bse-cache";
import {
  chainCacheKey,
  coalesceChain,
  listedExpiries,
  readChainCache,
  recordPcr,
  rememberExpiries,
  writeChainCache,
} from "./chain-cache";
import { upcomingExpiry } from "./display";
import { isListedExpiryLive } from "./expiry";
import { getNseOptionChain } from "./nse";
import { resolveInstrument } from "./universe";
import type { OptionChainSnapshot } from "./types";

export function publicChainError(err: unknown): string {
  const raw = err instanceof Error ? err.message : "Chain unavailable";
  if (/curl|akamai|access denied|http \d|econn|blocked|timeout/i.test(raw)) {
    return "Chain unavailable";
  }
  return raw;
}

async function loadFresh(params: {
  symbol: string;
  expiry?: string;
  exchange?: string;
  segment?: string;
}): Promise<OptionChainSnapshot> {
  const instrument = await resolveInstrument(params.symbol, params.exchange, params.segment);
  if (!instrument) {
    throw new Error(`No listed contract for ${params.symbol}`);
  }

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

type ChainParams = { symbol: string; expiry?: string; exchange?: string; segment?: string };

/**
 * "No expiry" means the nearest live expiry. Once a load has listed the book's expiries, key the
 * request by that expiry, so the main stream and Custom share one cache entry and one in-flight load.
 */
function withNearestExpiry(params: ChainParams): ChainParams {
  if (params.expiry) return params;
  const nearest = upcomingExpiry(listedExpiries(chainCacheKey({ ...params, expiry: "" })), "");
  return nearest && isListedExpiryLive(nearest) ? { ...params, expiry: nearest } : params;
}

export async function loadOptionChain(requested: ChainParams): Promise<OptionChainSnapshot> {
  const params = withNearestExpiry(requested);
  const key = chainCacheKey(params);
  const cached = readChainCache(key);
  if (cached.hit === "fresh" && cached.value) return cached.value;
  return coalesceChain(key, async () => {
    try {
      const live = await loadFresh(params);
      if (live.notice) {
        // BSE refused. A real book this instance saw beats the bundled snapshot while its expiry trades.
        // The snapshot is never cached, so the next request tries BSE again.
        if (cached.value && isListedExpiryLive(cached.value.expiry)) {
          return {
            ...cached.value,
            stale: true,
            notice: `BSE live data unavailable — last live book from ${savedLabel(cached.value.timestamp)}`,
          };
        }
        return live;
      }
      writeChainCache(key, live);
      recordPcr(key, live.totals.pcr);
      rememberExpiries(chainCacheKey({ ...params, expiry: "" }), live.expiries);
      // A first "no expiry" load also fills its expiry's entry, which later requests are keyed by.
      if (!params.expiry && live.expiry) writeChainCache(chainCacheKey({ ...params, expiry: live.expiry }), live);
      return live;
    } catch (err) {
      if (cached.value) return { ...cached.value, stale: true };
      throw err;
    }
  });
}
