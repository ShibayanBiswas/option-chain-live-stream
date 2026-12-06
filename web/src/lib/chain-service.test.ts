import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearChainCache } from "./chain-cache";
import type { OptionChainSnapshot } from "./types";

const bse = vi.hoisted(() => ({
  live: null as OptionChainSnapshot | null,
  error: null as Error | null,
  calls: [] as Array<string | undefined>,
  gate: null as Promise<void> | null,
}));
const nse = vi.hoisted(() => ({
  live: null as OptionChainSnapshot | null,
  calls: 0,
  gate: null as Promise<void> | null,
  error: null as Error | null,
}));

vi.mock("./universe", () => ({
  resolveInstrument: async (symbol: string) =>
    symbol === "NIFTY"
      ? { symbol: "NIFTY", label: "NIFTY 50", exchange: "NSE", segment: "INDEX", nseType: "Indices" }
      : symbol === "SENSEX"
        ? { symbol: "SENSEX", label: "SENSEX", exchange: "BSE", segment: "INDEX", bseScrip: 1 }
        : undefined,
}));

// Like the exchange: no expiry asked, or one that has stopped trading, means the nearest one that still trades.
const answerFor = (live: OptionChainSnapshot, asked?: string) => {
  const open = (raw: string) => Date.parse(`${raw.replace(/-/g, " ")} 15:30 GMT+0530`) > Date.now();
  return { ...live, expiry: asked && open(asked) ? asked : live.expiries.find(open)! };
};

vi.mock("./bse", () => {
  class BseBlockedError extends Error {}
  return {
    BseBlockedError,
    getBseOptionChain: async (p: { expiry?: string }) => {
      bse.calls.push(p.expiry);
      if (bse.gate) await bse.gate;
      if (bse.error) throw bse.error;
      return answerFor(bse.live!, p.expiry);
    },
  };
});

vi.mock("./nse", () => ({
  getNseOptionChain: async (p: { expiry?: string }) => {
    nse.calls += 1;
    if (nse.gate) await nse.gate;
    if (nse.error) throw nse.error;
    if (!nse.live) throw new Error("no NSE book in this test");
    return answerFor(nse.live, p.expiry);
  },
}));

const { ChainRequestError, loadOptionChain, resolveChainParams, resolveExpiryList } = await import("./chain-service");

const quote = { lastPrice: 100, change: 1, pChange: 1, iv: 12, oi: 10, oiChg: 0, volume: 5, bid: 99, bidQty: 1, ask: 101, askQty: 1 };

function liveBook(): OptionChainSnapshot {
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

function niftyBook(): OptionChainSnapshot {
  return {
    ...liveBook(),
    exchange: "NSE",
    symbol: "NIFTY",
    expiry: "08-Dec-2026",
    expiryIso: "2026-12-08",
    expiries: ["08-Dec-2026", "15-Dec-2026"],
    spot: 25698.9,
    source: "nse",
  };
}

const params = { symbol: "SENSEX", exchange: "BSE", segment: "INDEX" };
const nifty = { symbol: "NIFTY", exchange: "NSE", segment: "INDEX" };

function reset() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-05T11:00:00+05:30"));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  clearChainCache();
  bse.live = liveBook();
  bse.error = null;
  bse.calls = [];
  bse.gate = null;
  nse.live = null;
  nse.calls = 0;
  nse.gate = null;
  nse.error = null;
}

function restore() {
  vi.useRealTimers();
  vi.restoreAllMocks();
}

const later = (iso: string) => vi.setSystemTime(new Date(iso));

describe("BSE chain service fallback", () => {
  beforeEach(reset);
  afterEach(restore);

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
    later("2026-12-05T11:05:00+05:30");
    bse.error = new Error("HTTP 403: Access Denied");
    const book = await loadOptionChain(params);
    expect(book.stale).toBe(true);
    expect(book.spot).toBe(83796.94);
    expect(book.rows).toHaveLength(1);
    expect(book.notice).toBe("BSE live data unavailable — last live book from 04 Dec 2026, 20:24 IST");
  });

  it("replays a refusal for a few seconds, then goes back to live data", async () => {
    bse.error = new Error("HTTP 429");
    expect((await loadOptionChain(params)).notice).toBeTruthy();
    bse.error = null;
    // Within the replay window every viewer gets the same answer without another BSE call.
    expect((await loadOptionChain(params)).notice).toBeTruthy();
    expect(bse.calls).toHaveLength(1);
    later("2026-12-05T11:00:11+05:30");
    const book = await loadOptionChain(params);
    expect(book.notice).toBeUndefined();
    expect(book.stale).toBe(false);
    expect(bse.calls).toHaveLength(2);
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
  beforeEach(reset);
  afterEach(restore);

  it("sends one upstream request for many callers once the cache has expired", async () => {
    await loadOptionChain(params);
    expect(bse.calls).toHaveLength(1);
    later("2026-12-05T11:01:00+05:30"); // past the 30 s a closed-market book stays fresh
    const gate = deferred();
    bse.gate = gate.promise;
    const waiters = Array.from({ length: 6 }, () => loadOptionChain(params));
    gate.release();
    const books = await Promise.all(waiters);
    expect(bse.calls).toHaveLength(2);
    expect(new Set(books).size).toBe(1);
  });

  it("hands one rejection to every waiter, replays it briefly, then tries again", async () => {
    const gate = deferred();
    nse.gate = gate.promise;
    nse.error = new Error("HTTP 403: Access Denied");
    const waiters = Array.from({ length: 5 }, () => loadOptionChain(nifty));
    gate.release();
    const results = await Promise.allSettled(waiters);
    expect(nse.calls).toBe(1);
    expect(results.every((r) => r.status === "rejected" && /403/.test(String(r.reason)))).toBe(true);
    nse.gate = null;
    await expect(loadOptionChain(nifty)).rejects.toThrow(/403/);
    expect(nse.calls).toBe(1);
    later("2026-12-05T11:00:11+05:30");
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
    // A cold instance learns the expiry list from one nearest load before it trusts an expiry.
    await loadOptionChain({ ...params, expiry: "10 Dec 2026" });
    later("2026-12-05T11:01:00+05:30");
    const gate = deferred();
    bse.gate = gate.promise;
    const both = [loadOptionChain(params), loadOptionChain({ ...params, expiry: "10 Dec 2026" })];
    gate.release();
    await Promise.all(both);
    expect(bse.calls).toEqual([undefined, "10 Dec 2026"]);
  });

  it('moves "no expiry" to the next expiry once the nearest stops trading', async () => {
    await loadOptionChain(params);
    later("2026-12-10T15:31:00+05:30");
    const book = await loadOptionChain(params);
    expect(bse.calls).toEqual([undefined, "17 Dec 2026"]);
    expect(book.expiry).toBe("17 Dec 2026");
  });
});

describe("request validation and canonical keys", () => {
  beforeEach(reset);
  afterEach(restore);

  it("refuses an unknown name before any upstream call", async () => {
    await expect(loadOptionChain({ symbol: "NOPE" })).rejects.toBeInstanceOf(ChainRequestError);
    expect(bse.calls).toEqual([]);
  });

  it("refuses an unlisted expiry, and junk costs no load of its own", async () => {
    await expect(loadOptionChain({ ...params, expiry: "01 Jan 2099" })).rejects.toBeInstanceOf(ChainRequestError);
    await expect(loadOptionChain({ ...params, expiry: "garbage" })).rejects.toThrow(/not a listed expiry/);
    await expect(loadOptionChain({ ...params, expiry: "02 Jan 2099" })).rejects.toBeInstanceOf(ChainRequestError);
    // One nearest load learned the list; the junk values shared it.
    expect(bse.calls).toEqual([undefined]);
  });

  it("keys a request by the exchange's names and the listed spelling of the expiry", async () => {
    await loadOptionChain(params);
    const odd = await resolveChainParams({ symbol: "SENSEX", exchange: "bse", segment: "index", expiry: "10-dec-2026" });
    expect(odd).toEqual({ symbol: "SENSEX", exchange: "BSE", segment: "INDEX", expiry: "10 Dec 2026" });
    await loadOptionChain({ symbol: "SENSEX", exchange: "bse", segment: "index", expiry: "10-Dec-2026" });
    expect(bse.calls).toEqual([undefined]);
  });

  it("maps a listed expiry that has stopped trading to the nearest live one", async () => {
    await loadOptionChain(params);
    later("2026-12-10T16:00:00+05:30");
    expect((await resolveChainParams({ ...params, expiry: "10 Dec 2026" })).expiry).toBe("17 Dec 2026");
  });

  it("Custom: drops expiries that stopped trading, keeps each once, refuses unlisted ones", async () => {
    await loadOptionChain(params);
    later("2026-12-10T16:00:00+05:30");
    const list = await resolveExpiryList(params, ["10 Dec 2026", "17 Dec 2026", "17-Dec-2026"]);
    expect(list.expiries).toEqual(["17 Dec 2026"]);
    await expect(resolveExpiryList(params, ["17 Dec 2026", "31 Dec 2099"])).rejects.toBeInstanceOf(ChainRequestError);
  });
});

describe("stale fallback after an upstream error", () => {
  beforeEach(reset);
  afterEach(restore);

  it("stands in with a recent book for an expiry that still trades, marked stale", async () => {
    nse.live = niftyBook();
    await loadOptionChain(nifty);
    later("2026-12-05T11:00:40+05:30");
    nse.error = new Error("ECONNRESET");
    const book = await loadOptionChain(nifty);
    expect(book.stale).toBe(true);
    expect(book.expiry).toBe("08-Dec-2026");
  });

  it("never serves a book older than a minute", async () => {
    nse.live = niftyBook();
    await loadOptionChain(nifty);
    later("2026-12-05T11:02:00+05:30");
    nse.error = new Error("ECONNRESET");
    await expect(loadOptionChain(nifty)).rejects.toThrow(/ECONNRESET/);
  });
});
