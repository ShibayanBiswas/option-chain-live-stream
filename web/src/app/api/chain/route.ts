import { NextRequest, NextResponse } from "next/server";

import { ChainRequestError, loadOptionChain, publicChainError } from "@/lib/chain-service";
import { assertChainSnapshot } from "@/lib/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim().toUpperCase();
  const expiry = req.nextUrl.searchParams.get("expiry")?.trim() || undefined;
  const exchange = req.nextUrl.searchParams.get("exchange")?.trim() || undefined;
  const segment = req.nextUrl.searchParams.get("segment")?.trim() || undefined;

  if (!symbol) {
    return NextResponse.json({ error: "symbol is required" }, { status: 400 });
  }

  try {
    const snapshot = assertChainSnapshot(await loadOptionChain({ symbol, expiry, exchange, segment }));
    return NextResponse.json(snapshot, {
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    });
  } catch (err) {
    // An unknown name or unlisted expiry is the caller's; anything else is upstream.
    const status = err instanceof ChainRequestError ? 400 : 503;
    return NextResponse.json({ error: publicChainError(err) }, { status });
  }
}
