import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearChainCache } from "./chain-cache";
import type { OptionChainSnapshot } from "./types";

const bse = vi.hoisted(() => ({ live: null as OptionChainSnapshot | null, error: null as Error | null }));

vi.mock("./universe", () => ({
  resolveInstrument: async () => ({ symbol: "SENSEX", label: "SENSEX", exchange: "BSE", segment: "INDEX", bseScrip: 1 }),
}));

vi.mock("./bse", () => {
  class BseBlockedError extends Error {}
  return {
    BseBlockedError,
    getBseOptionChain: async () => {
      if (bse.error) throw bse.error;
      return bse.live!;
    },
  };
});

const { loadOptionChain } = await import("./chain-service");

function liveBook(): OptionChainSnapshot {
  const quote = { lastPrice: 100, change: 1, pChange: 1, iv: 12, oi: 10, oiChg: 0, volume: 5, bid: 99, bidQty: 1, ask: 101, askQty: 1 };
  return {
    exchange: "BSE",
    symbol: "SENSEX",
    segment: "INDEX",
    expiry: "10 Dec 2026",
    expiryIso: "2026-12-10",
    expiries: ["10 Dec 2026", "17 Dec 2026"],
    spot: 83796.94,
    timestamp: "2026-12-04T20:24:00+05:30",
    rows: [{ strike: 83800, ce: quote, pe: quote }],
    totals: { ceOi: 10, peOi: 10, ceVolume: 5, peVolume: 5, pcr: 1, maxPain: null, atm: 83800 },
    latencyMs: 10,
    source: "bse",
    marketOpen: false,
    feed: "rest",
    stale: false,
  };
}

const params = { symbol: "SENSEX", exchange: "BSE", segment: "INDEX" };

describe("BSE chain service fallback", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-05T11:00:00+05:30"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    clearChainCache();
    bse.live = liveBook();
    bse.error = null;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("serves the live book with no notice when BSE answers", async () => {
    const book = await loadOptionChain(params);
    expect(book.stale).toBe(false);
    expect(book.notice).toBeUndefined();
    expect(book.rows).toHaveLength(1);
  });

  it("on a cold instance shows the snapshot state, with no expired expiry and no old prices", async () => {
    bse.error = new Error("breaker open for api.bseindia.com");
    const book = await loadOptionChain(params);
    expect(book.stale).toBe(true);
    expect(book.notice).toMatch(/^BSE live data unavailable — the snapshot from 23 Nov 2026/);
    expect(book.expiries).not.toContain("26 Nov 2026");
    expect(book.expiries).not.toContain("03 Dec 2026");
    expect(book.rows).toEqual([]);
    expect(book.spot).toBeNull();
  });

  it("prefers the last real book this instance saw over the snapshot", async () => {
    await loadOptionChain(params);
    vi.setSystemTime(new Date("2026-12-05T11:05:00+05:30"));
    bse.error = new Error("HTTP 403: Access Denied");
    const book = await loadOptionChain(params);
    expect(book.stale).toBe(true);
    expect(book.spot).toBe(83796.94);
    expect(book.rows).toHaveLength(1);
    expect(book.notice).toBe("BSE live data unavailable — last live book from 04 Dec 2026, 20:24 IST");
  });

  it("goes back to live data as soon as BSE answers again", async () => {
    bse.error = new Error("HTTP 429");
    expect((await loadOptionChain(params)).notice).toBeTruthy();
    bse.error = null;
    const book = await loadOptionChain(params);
    expect(book.notice).toBeUndefined();
    expect(book.stale).toBe(false);
  });
});
