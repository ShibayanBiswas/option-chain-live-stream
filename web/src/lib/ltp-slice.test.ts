import { describe, expect, it } from "vitest";

import { nextSliceEvent, type LtpSlice } from "./ltp-slice";

const slice = (expiry: string, ceLtp: number): LtpSlice => ({
  symbol: "NIFTY",
  expiry,
  timestamp: "2026-12-08T15:20:00+05:30",
  spot: 25_700,
  rows: [{ strike: 25_700, ceLtp, ceChg: 1, ceVol: 10, peLtp: 90, peChg: -1, peVol: 12 }],
});

describe("Custom view slice events", () => {
  it("sends the first slice of an expiry whole", () => {
    expect(nextSliceEvent(null, slice("08-Dec-2026", 100)).type).toBe("slice");
  });

  it("patches a change on the same expiry and stays quiet when nothing moved", () => {
    const event = nextSliceEvent(slice("08-Dec-2026", 100), slice("08-Dec-2026", 101));
    expect(event.type).toBe("patch");
    expect(event.type === "patch" && event.patch.cells).toEqual([[25_700, "ce", "ltp", 101]]);
    expect(nextSliceEvent(slice("08-Dec-2026", 100), slice("08-Dec-2026", 100)).type).toBe("idle");
  });

  it("sends a whole slice when the expiry changed under it, so the column neither freezes nor keeps the old label", () => {
    const event = nextSliceEvent(slice("08-Dec-2026", 100), slice("15-Dec-2026", 100));
    expect(event.type).toBe("slice");
    expect(event.type === "slice" && event.slice.expiry).toBe("15-Dec-2026");
  });
});
