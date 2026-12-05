import { describe, expect, it } from "vitest";

import { createStreamHub, type BookParams, type HubDeps } from "./stream-hub";
import type { OptionTick } from "./nse-ws";
import type { OptionChainSnapshot } from "./types";

const quote = (lastPrice: number) => ({
  lastPrice,
  change: 0,
  pChange: 0,
  iv: 12,
  oi: 100,
  oiChg: 0,
  volume: 10,
  bid: lastPrice - 1,
  bidQty: 1,
  ask: lastPrice + 1,
  askQty: 1,
});

function book(n: number, marketOpen: boolean, exchange: "NSE" | "BSE" = "BSE"): OptionChainSnapshot {
  return {
    exchange,
    symbol: exchange === "BSE" ? "SENSEX" : "NIFTY",
    segment: "INDEX",
    expiry: "10 Dec 2026",
    expiryIso: "2026-12-10",
    expiries: ["10 Dec 2026"],
    spot: 80_000 + n,
    timestamp: `2026-12-07T10:00:${String(n % 60).padStart(2, "0")}+05:30`,
    rows: [{ strike: 80_000, ce: quote(100 + n), pe: quote(90) }],
    totals: { ceOi: 100, peOi: 100, ceVolume: 10, peVolume: 10, pcr: 1, maxPain: null, atm: 80_000 },
    latencyMs: 5,
    source: exchange === "BSE" ? "bse" : "nse",
    marketOpen,
    feed: "rest",
    stale: false,
  };
}

const until = async (cond: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

function harness(opts: { marketOpen?: boolean; exchange?: "NSE" | "BSE"; fail?: boolean } = {}) {
  const calls: BookParams[] = [];
  const sockets: Array<{ readyState: number; closed: boolean; tick: (t: OptionTick) => void; close(): void }> = [];
  const deps: HubDeps = {
    load: async (params) => {
      calls.push(params);
      if (opts.fail) throw new Error("HTTP 403: Access Denied");
      return book(calls.length, opts.marketOpen ?? true, opts.exchange);
    },
    openSocket: (_symbol, _expiry, onTick, onStatus) => {
      const socket = {
        readyState: 1,
        closed: false,
        tick: onTick,
        close() {
          if (this.closed) return;
          this.closed = true;
          onStatus("closed");
        },
      };
      sockets.push(socket);
      queueMicrotask(() => onStatus("open"));
      return socket;
    },
    publicError: (err) => (err instanceof Error ? err.message : "Chain unavailable"),
    sleep: () => new Promise((resolve) => setTimeout(resolve, 3)),
  };
  return { hub: createStreamHub(deps), calls, sockets };
}

function viewer() {
  const events: Array<{ event: string; data: unknown }> = [];
  const failures: unknown[] = [];
  return {
    events,
    failures,
    send: (event: string, data: unknown) => events.push({ event, data }),
    onFail: (err: unknown) => failures.push(err),
    count: (event: string) => events.filter((item) => item.event === event).length,
  };
}

const SENSEX = { symbol: "SENSEX", exchange: "BSE", segment: "INDEX" };

describe("shared stream hub", () => {
  it("serves several viewers of one book from one upstream loop", async () => {
    const { hub, calls } = harness();
    const viewers = [viewer(), viewer(), viewer(), viewer()];
    const subs = viewers.map((v) => hub.subscribe(SENSEX, v.send, v.onFail));
    await until(() => viewers.every((v) => v.count("patch") >= 5));
    subs.forEach((s) => s.unsubscribe());
    const pulls = calls.length;
    for (const v of viewers) {
      expect(v.count("chain")).toBe(1);
      expect(v.events[0]!.event).toBe("chain");
    }
    // Every pull after the first became one patch for every viewer: the loop did not run per viewer.
    const patches = viewers[0]!.count("patch");
    expect(pulls).toBeGreaterThanOrEqual(patches + 1);
    expect(pulls).toBeLessThanOrEqual(patches + 2);
    for (const v of viewers.slice(1)) expect(v.events.slice(0, patches + 1)).toEqual(viewers[0]!.events.slice(0, patches + 1));
  });

  it("gives a late viewer the current book without another pull, then the shared patches", async () => {
    const { hub, calls } = harness({ marketOpen: false });
    const first = viewer();
    const a = hub.subscribe(SENSEX, first.send, first.onFail);
    await until(() => first.count("chain") === 1);
    const late = viewer();
    const b = hub.subscribe(SENSEX, late.send, late.onFail);
    expect(late.count("chain")).toBe(1);
    expect(late.events[0]!.data).toEqual(first.events[0]!.data);
    expect(calls).toHaveLength(1);
    expect(hub.stats()).toEqual([{ key: "BSE|INDEX|SENSEX|", subscribers: 2, pulls: 1, socket: null }]);
    a.unsubscribe();
    b.unsubscribe();
  });

  it("stops when the last viewer leaves and starts afresh for the next", async () => {
    const { hub, calls } = harness({ marketOpen: false });
    const v1 = viewer();
    const s1 = hub.subscribe(SENSEX, v1.send, v1.onFail);
    await until(() => v1.count("chain") === 1);
    s1.unsubscribe();
    expect(hub.stats()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toHaveLength(1);
    const v2 = viewer();
    const s2 = hub.subscribe(SENSEX, v2.send, v2.onFail);
    await until(() => v2.count("chain") === 1);
    expect(calls).toHaveLength(2);
    s2.unsubscribe();
  });

  it("keeps one loop per book", async () => {
    const { hub } = harness({ marketOpen: false });
    const v = viewer();
    const subs = [
      hub.subscribe(SENSEX, v.send, v.onFail),
      hub.subscribe({ ...SENSEX, expiry: "17 Dec 2026" }, v.send, v.onFail),
      hub.subscribe(SENSEX, v.send, v.onFail),
    ];
    await until(() => v.count("chain") === 3);
    expect(hub.stats().map((row) => [row.key, row.subscribers])).toEqual([
      ["BSE|INDEX|SENSEX|", 2],
      ["BSE|INDEX|SENSEX|17 DEC 2026", 1],
    ]);
    subs.forEach((s) => s.unsubscribe());
    expect(hub.stats()).toEqual([]);
  });

  it("tells every waiting viewer when the first book fails, and keeps nothing running", async () => {
    const { hub } = harness({ fail: true });
    const a = viewer();
    const b = viewer();
    hub.subscribe(SENSEX, a.send, a.onFail);
    hub.subscribe(SENSEX, b.send, b.onFail);
    await until(() => a.failures.length === 1 && b.failures.length === 1);
    expect(a.events).toEqual([]);
    expect(hub.stats()).toEqual([]);
  });

  it("opens one NSE socket for every viewer and fans its ticks out", async () => {
    const { hub, sockets } = harness({ exchange: "NSE" });
    const NIFTY = { symbol: "NIFTY", exchange: "NSE", segment: "INDEX" };
    const viewers = [viewer(), viewer(), viewer()];
    const subs = viewers.map((v) => hub.subscribe(NIFTY, v.send, v.onFail));
    await until(() => sockets.length === 1 && viewers.every((v) => v.count("socket") === 1));
    sockets[0]!.tick({ strike: 80_000, timestamp: "2026-12-07T10:00:59+05:30", ce: { lastPrice: 555 } });
    for (const v of viewers) {
      const tick = v.events.filter((e) => e.event === "patch").find((e) => (e.data as { feed: string }).feed === "websocket");
      expect(tick).toBeTruthy();
    }
    const late = viewer();
    const s = hub.subscribe(NIFTY, late.send, late.onFail);
    expect(late.events.map((e) => e.event)).toEqual(["chain", "socket"]);
    expect(sockets).toHaveLength(1);
    subs.forEach((x) => x.unsubscribe());
    expect(sockets[0]!.closed).toBe(false);
    s.unsubscribe();
    expect(sockets[0]!.closed).toBe(true);
  });
});
