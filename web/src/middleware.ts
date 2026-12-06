import { NextResponse, type NextRequest } from "next/server";

import { moduleGate } from "@/lib/sp-module-gate";

/**
 * SP Workstation module gate (owner decision, 6 Dec 2026): this app opens only inside the signed-in Workstation, as
 * "option-chain-live-stream" (its sidebar entry). Off until SP_MODULE_GATE_SECRET is set; see src/lib/sp-module-gate.ts.
 * The stream's EventSource is same-origin, so it carries the gate cookie like any other request.
 */
export async function middleware(request: NextRequest) {
  return (await moduleGate(request, { secret: process.env.SP_MODULE_GATE_SECRET, moduleId: "option-chain-live-stream" })) ?? NextResponse.next();
}

export const config = {
  // Every route but Next build files, the image optimizer, Vercel's scripts, and image and font files.
  matcher: ["/((?!_next/static|_next/image|_vercel|favicon\\.ico|.*\\.(?:png|jpe?g|gif|svg|ico|webp|avif|bmp|woff2?|ttf|otf|eot)$).*)"],
};
