import bundledCache from "@/data/bse-cache.json";

import { buildTotals } from "./analytics";
import { expiryIso, isListedExpiryLive, toIstIso } from "./expiry";
import { parseLooseNumber } from "./format";
import type { ChainRow, OptionChainSnapshot, OptionQuote } from "./types";

type CacheRow = Record<string, string | number | null | undefined>;

type CacheEntry = {
  symbol: string;
  scripCd: number;
  expiry: string;
  expiries: string[];
  spot: number;
  rows: CacheRow[];
  ason?: { DT_TM?: string };
  fetchedAt?: string;
};

function mapCe(row: CacheRow): OptionQuote {
  return {
    lastPrice: parseLooseNumber(row.C_Last_Trd_Price),
    change: parseLooseNumber(row.C_NetChange),
    pChange: null,
    iv: parseLooseNumber(row.C_IV),
    oi: parseLooseNumber(row.C_Open_Interest),
    oiChg: parseLooseNumber(row.C_Absolute_Change_OI),
    volume: parseLooseNumber(row.C_Vol_Traded),
    bid: parseLooseNumber(row.C_BidPrice),
    bidQty: parseLooseNumber(row.C_BIdQty),
    ask: parseLooseNumber(row.C_OfferPrice),
    askQty: parseLooseNumber(row.C_OfferQty),
  };
}

function mapPe(row: CacheRow): OptionQuote {
  return {
    lastPrice: parseLooseNumber(row.Last_Trd_Price),
    change: parseLooseNumber(row.NetChange),
    pChange: null,
    iv: parseLooseNumber(row.IV),
    oi: parseLooseNumber(row.Open_Interest),
    oiChg: parseLooseNumber(row.Absolute_Change_OI),
    volume: parseLooseNumber(row.Vol_Traded),
    bid: parseLooseNumber(row.BidPrice),
    bidQty: parseLooseNumber(row.BIdQty),
    ask: parseLooseNumber(row.OfferPrice),
    askQty: parseLooseNumber(row.OfferQty),
  };
}

function loadCache(): Record<string, CacheEntry> | null {
  return bundledCache as Record<string, CacheEntry>;
}

export function listCachedBse(): Array<{ symbol: string; scrip: number }> {
  const cache = loadCache();
  if (!cache) return [];
  return Object.values(cache)
    .map((entry) => ({
      symbol: entry.symbol,
      scrip: Number(entry.rows?.[0]?.ScriP_cd ?? entry.scripCd ?? 0),
    }))
    .filter((row) => row.symbol && row.scrip > 0);
}

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-23T20:41:00+05:30" → "23 Nov 2026, 20:41 IST" */
export function savedLabel(istIso: string): string {
  const m = istIso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return istIso;
  return `${m[3]} ${MONTH[Number(m[2]) - 1]} ${m[1]}, ${m[4]}:${m[5]} IST`;
}

/**
 * The bundled snapshot, served only when BSE refuses the live request.
 * Expiries that have stopped trading are dropped. The snapshot holds the strikes
 * of one expiry; they are shown only while that expiry still trades and is the
 * one asked for. Otherwise the book comes back empty, with no spot, and `notice`
 * says why — never old prices under a later expiry.
 */
export function getBseCachedChain(symbol: string, expiry?: string, now = new Date()): OptionChainSnapshot | null {
  const started = Date.now();
  const cache = loadCache();
  const entry = cache?.[symbol.toUpperCase()];
  if (!entry?.rows?.length) return null;

  const listed = entry.expiries?.length ? entry.expiries : [entry.expiry];
  const expiries = listed.filter((raw) => isListedExpiryLive(raw, now));
  const selected = expiry && expiries.includes(expiry) ? expiry : (expiries[0] ?? "");
  const hasBook = selected !== "" && selected === entry.expiry;

  const rows: ChainRow[] = hasBook
    ? entry.rows
        .map((row) => {
          const strike = parseLooseNumber(row.Strike_Price1 ?? row.Strike_Price);
          if (strike === null) return null;
          return { strike, ce: mapCe(row), pe: mapPe(row) };
        })
        .filter((r): r is ChainRow => r !== null)
        .sort((a, b) => a.strike - b.strike)
    : [];

  const spot = hasBook ? (parseLooseNumber(entry.spot) ?? parseLooseNumber(entry.rows[0]?.UlaValue)) : null;
  const savedAt = entry.ason?.DT_TM?.trim() || entry.fetchedAt || "";
  const timestamp = toIstIso(savedAt);
  const saved = savedLabel(timestamp);
  const notice = hasBook
    ? `BSE live data unavailable — snapshot from ${saved}`
    : selected
      ? `BSE live data unavailable — the snapshot from ${saved} has no strikes for ${selected}`
      : `BSE live data unavailable — the snapshot from ${saved} has no expiry left to trade`;

  return {
    exchange: "BSE",
    symbol: entry.symbol,
    segment: "INDEX",
    expiry: selected,
    expiryIso: selected ? expiryIso(selected) : null,
    expiries,
    spot,
    timestamp,
    rows,
    totals: buildTotals(rows, spot),
    latencyMs: Date.now() - started,
    source: "bse",
    marketOpen: false,
    stale: true,
    asOf: savedAt || null,
    feed: "rest",
    notice,
  };
}
