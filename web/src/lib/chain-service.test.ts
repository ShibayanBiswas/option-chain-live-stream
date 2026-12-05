import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearChainCache } from "./chain-cache";
import type { OptionChainSnapshot } from "./types";

const bse = vi.hoisted(() => ({
  live: null as OptionChainSnapshot | null,
  error: null as Error | null,
  calls: [] as Array<string | undefined>,
  gate: null as Promise<void> | null,
}));
const nse = vi.hoisted(() => ({ calls: 0, gate: null as Promise<void> | null, error: null as Error | null }));

vi.mock("./universe", () => ({
  resolveInstrument: async (symbol: string) =>
    symbol === "NIFTY"
      ? { symbol: "NIFTY", label: "NIFTY 50", exchange: "NSE", segment: "INDEX", nseType: "Indices" }
      : { symbol: "SENSEX", label: "SENSEX", exchange: "BSE", segment: "INDEX", bseScrip: 1 },
}));

vi.mock("./bse", () => {
  class BseBlockedError extends Error {}
  return {
    BseBlockedError,
    // Like the exchange: no expiry asked means the nearest one that still trades.
    getBseOptionChain: async (p: { expiry?: string }) => {
      bse.calls.push(p.expiry);
      if (bse.gate) await bse.gate;
      if (bse.error) throw bse.error;
      const live = bse.live!;
      const expiry = p.expiry ?? live.expiries.find((raw) => Date.parse(`${raw} 15:30 GMT+0530`) > Date.now())!;
      return { ...live, expiry };
    },
  };
});

vi.mock("./nse", () => ({
  getNseOptionChain: async () => {
    nse.calls += 1;
    if (nse.gate) await nse.gate;
    if (nse.error) throw nse.error;
    throw new Error("no NSE book in this test");
  },
}));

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
    bse.calls = [];
    bse.gate = null;
    nse.calls = 0;
    nse.gate = null;
    nse.error = null;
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

function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("chain cache: one upstream load per book", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-05T11:00:00+05:30"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    clearChainCache();
    bse.live = liveBook();
    bse.error = null;
    bse.calls = [];
    bse.gate = null;
    nse.calls = 0;
    nse.gate = null;
    nse.error = null;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends one upstream request for many callers once the cache has expired", async () => {
    await loadOptionChain(params);
    expect(bse.calls).toHaveLength(1);
    vi.setSystemTime(new Date("2026-12-05T11:01:00+05:30")); // past the 30 s a closed-market book stays fresh
    const gate = deferred();
    bse.gate = gate.promise;
    const waiters = Array.from({ length: 6 }, () => loadOptionChain(params));
    gate.release();
    const books = await Promise.all(waiters);
    expect(bse.calls).toHaveLength(2);
    expect(new Set(books).size).toBe(1);
  });

  it("hands one rejection to every waiter and clears the entry", async () => {
    const gate = deferred();
    nse.gate = gate.promise;
    nse.error = new Error("HTTP 403: Access Denied");
    const nifty = { symbol: "NIFTY", exchange: "NSE", segment: "INDEX" };
    const waiters = Array.from({ length: 5 }, () => loadOptionChain(nifty));
    gate.release();
    const results = await Promise.allSettled(waiters);
    expect(nse.calls).toBe(1);
    expect(results.every((r) => r.status === "rejected" && /403/.test(String(r.reason)))).toBe(true);
    nse.gate = null;
    await expect(loadOptionChain(nifty)).rejects.toThrow(/403/);
    expect(nse.calls).toBe(2);
  });

  it('keys "no expiry" by the nearest expiry, so the main stream and Custom share a load', async () => {
    await loadOptionChain(params);
    await loadOptionChain({ ...params, expiry: "10 Dec 2026" });
    await loadOptionChain(params);
    expect(bse.calls).toEqual([undefined]);
  });

  it("shares in the other order too, and in flight", async () => {
    await loadOptionChain({ ...params, expiry: "10 Dec 2026" });
    vi.setSystemTime(new Date("2026-12-05T11:01:00+05:30"));
    const gate = deferred();
    bse.gate = gate.promise;
    const both = [loadOptionChain(params), loadOptionChain({ ...params, expiry: "10 Dec 2026" })];
    gate.release();
    await Promise.all(both);
    expect(bse.calls).toEqual(["10 Dec 2026", "10 Dec 2026"]);
  });

  it('moves "no expiry" to the next expiry once the nearest stops trading', async () => {
    await loadOptionChain(params);
    vi.setSystemTime(new Date("2026-12-10T15:31:00+05:30"));
    const book = await loadOptionChain(params);
    expect(bse.calls).toEqual([undefined, "17 Dec 2026"]);
    expect(book.expiry).toBe("17 Dec 2026");
  });
});
