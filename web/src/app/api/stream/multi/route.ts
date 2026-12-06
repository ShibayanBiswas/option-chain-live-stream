import { ChainRequestError, loadOptionChain, publicChainError, resolveExpiryList } from "@/lib/chain-service";
import { nextSliceEvent, toLtpSlice, type LtpSlice } from "@/lib/ltp-slice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * One stream for Custom view. Each expiry is a last-price slice, then a cell patch.
 * The client no longer polls a full chain per expiry. Pulls go through the shared chain cache,
 * which serves one upstream load per book per instance however many viewers ask.
 * Expiries are checked first: an unlisted one is a 400, one that has stopped trading is dropped.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const symbol = url.searchParams.get("symbol")?.trim().toUpperCase();
  const exchange = url.searchParams.get("exchange")?.trim() || undefined;
  const segment = url.searchParams.get("segment")?.trim() || undefined;
  const asked = (url.searchParams.get("expiries") ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 32);

  const reject = (error: string) =>
    new Response(JSON.stringify({ error }), { status: 400, headers: { "Content-Type": "application/json" } });
  if (!symbol || asked.length === 0) return reject("symbol and expiries are required");

  let resolved: Awaited<ReturnType<typeof resolveExpiryList>> | null = null;
  let setupError: unknown = null;
  try {
    resolved = await resolveExpiryList({ symbol, exchange, segment }, asked);
  } catch (err) {
    if (err instanceof ChainRequestError) return reject(err.message);
    setupError = err;
  }
  if (resolved && resolved.expiries.length === 0) return reject("none of the expiries asked for still trades");

  const encoder = new TextEncoder();
  let closed = false;
  let id = Number(req.headers.get("last-event-id") || "0") || 0;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return;
        id += 1;
        controller.enqueue(encoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      const hint = (ms: number) => {
        if (!closed) controller.enqueue(encoder.encode(`retry: ${ms}\n\n`));
      };
      /** Slices on screen, by the expiry each one shows. */
      const books = new Map<string, LtpSlice>();
      const started = Date.now();
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let failures = 0;

      const book = resolved?.book;
      /** The expiries this stream rotates through. One that rolls over is replaced by the expiry it became. */
      const rotation = [...(resolved?.expiries ?? [])];

      const pull = async (expiry: string) => {
        if (!book) return;
        const next = toLtpSlice(await loadOptionChain({ ...book, expiry }));
        if (next.expiry !== expiry) {
          // 15:30 on expiry day: the exchange now answers with the next expiry. Rotate to it once.
          const at = rotation.indexOf(expiry);
          if (at >= 0) {
            if (rotation.includes(next.expiry)) rotation.splice(at, 1);
            else rotation[at] = next.expiry;
          }
        }
        const event = nextSliceEvent(books.get(next.expiry) ?? null, next);
        books.set(next.expiry, next);
        if (event.type === "slice") send("slice", event.slice);
        if (event.type === "patch") send("patch", event.patch);
      };

      const pullSafely = (expiry: string) =>
        pull(expiry).catch((err) => {
          failures += 1;
          send("notice", { expiry, message: publicChainError(err) });
        });

      try {
        if (!book) {
          // The book could not be resolved (upstream down): say so and ask the browser to wait.
          hint(10_000);
          send("notice", { message: publicChainError(setupError) });
        } else {
          hint(3_000);
          // In parallel: the chain cache coalesces anything another viewer is already loading.
          await Promise.all(rotation.map((expiry) => pullSafely(expiry)));
          send("heartbeat", { ts: new Date().toISOString() });
          heartbeat = setInterval(() => send("heartbeat", { ts: new Date().toISOString() }), 10_000);
          let cursor = 0;
          while (!closed && rotation.length > 0 && Date.now() - started < 50_000) {
            await new Promise((resolve) => setTimeout(resolve, 3_000));
            if (closed) break;
            const expiry = rotation[cursor % rotation.length]!;
            cursor += 1;
            await pullSafely(expiry);
          }
          // After a failure, ask the browser to wait longer before it reconnects.
          if (failures > 0) hint(10_000);
        }
        send("rotate", { reason: "maxDuration" });
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        if (!closed) {
          closed = true;
          controller.close();
        }
      }
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
