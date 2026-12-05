import { describe, expect, it } from "vitest";

import { getBseCachedChain } from "./bse-cache";
import { nextStreamEvent } from "./diff";

const at = (iso: string) => new Date(iso);

describe("bundled BSE snapshot", () => {
  it("serves its strikes while that expiry still trades", () => {
    const book = getBseCachedChain("SENSEX", undefined, at("2026-11-24T10:00:00+05:30"))!;
    expect(book.expiry).toBe("26 Nov 2026");
    expect(book.expiries[0]).toBe("26 Nov 2026");
    expect(book.rows.length).toBeGreaterThan(0);
    expect(book.spot).toBe(82435.99);
    expect(book.stale).toBe(true);
    expect(book.notice).toBe("BSE live data unavailable — snapshot from 23 Nov 2026, 20:41 IST");
  });

  it("never shows its strikes under another expiry", () => {
    const book = getBseCachedChain("SENSEX", "03 Dec 2026", at("2026-11-24T10:00:00+05:30"))!;
    expect(book.expiry).toBe("03 Dec 2026");
    expect(book.rows).toEqual([]);
    expect(book.spot).toBeNull();
    expect(book.notice).toContain("has no strikes for 03 Dec 2026");
  });

  it("drops expiries that have stopped trading and shows no old prices", () => {
    const book = getBseCachedChain("SENSEX", "26 Nov 2026", at("2026-12-05T11:00:00+05:30"))!;
    expect(book.expiries).not.toContain("26 Nov 2026");
    expect(book.expiries).not.toContain("03 Dec 2026");
    expect(book.expiry).toBe("10 Dec 2026");
    expect(book.rows).toEqual([]);
    expect(book.spot).toBeNull();
    expect(book.totals.pcr).toBeNull();
    expect(book.notice).toBe(
      "BSE live data unavailable — the snapshot from 23 Nov 2026, 20:41 IST has no strikes for 10 Dec 2026",
    );
  });

  it("treats an expiry as past from 15:30 IST on expiry day", () => {
    expect(getBseCachedChain("SENSEX", undefined, at("2026-11-26T15:29:00+05:30"))!.expiry).toBe("26 Nov 2026");
    const after = getBseCachedChain("SENSEX", undefined, at("2026-11-26T15:30:00+05:30"))!;
    expect(after.expiry).toBe("03 Dec 2026");
    expect(after.rows).toEqual([]);
  });

  it("says so when no expiry is left", () => {
    const book = getBseCachedChain("SENSEX", undefined, at("2031-07-01T10:00:00+05:30"))!;
    expect(book.expiries).toEqual([]);
    expect(book.expiry).toBe("");
    expect(book.rows).toEqual([]);
    expect(book.spot).toBeNull();
    expect(book.notice).toBe("BSE live data unavailable — the snapshot from 23 Nov 2026, 20:41 IST has no expiry left to trade");
  });

  it("returns nothing for a name the snapshot does not hold", () => {
    expect(getBseCachedChain("NOPE")).toBeNull();
  });

  it("sends the whole book when it falls back or goes live again", () => {
    const fallback = getBseCachedChain("SENSEX", undefined, at("2026-11-24T10:00:00+05:30"))!;
    const live = { ...fallback, stale: false, notice: null };
    expect(nextStreamEvent(live, fallback, false).type).toBe("chain");
    expect(nextStreamEvent(fallback, live, false).type).toBe("chain");
    expect(nextStreamEvent(fallback, fallback, false).type).toBe("idle");
  });
});
