import { publicChainError } from "@/lib/chain-service";
import { streamHub, type Subscription } from "@/lib/stream-hub";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * NSE prices come from wss://streamer.nseindia.com/streams/fo/mbp when that socket sends frames.
 * Open interest and IV still come from the option-chain API. BSE stays on that API.
 * Every connection to the same book shares one poller and one socket in this function instance
 * (src/lib/stream-hub.ts). Each connection keeps its own event ids, heartbeat and rotate.
 */

const ROTATE_AFTER_MS = 50_000;

export async function GET(req: Request) {
  const url = new URL(req.url);
  const symbol = url.searchParams.get("symbol")?.trim().toUpperCase();
  const expiry = url.searchParams.get("expiry")?.trim() || undefined;
  const exchange = url.searchParams.get("exchange")?.trim() || undefined;
  const segment = url.searchParams.get("segment")?.trim() || undefined;

  if (!symbol) {
    return new Response(JSON.stringify({ error: "symbol is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const encoder = new TextEncoder();
  let closed = false;
  let id = Number(req.headers.get("last-event-id") || "0") || 0;
  let finish = () => {};

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return;
        id += 1;
        controller.enqueue(
          encoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
        );
      };

      const started = Date.now();
      let subscription: Subscription | null = null;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let beating = false;
      let failed = false;
      const done = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ROTATE_AFTER_MS);
        finish = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      const beat = () => {
        const state = subscription?.state();
        send("heartbeat", {
          ts: new Date().toISOString(),
          session: state?.marketOpen ? "open" : "closed",
          latencyMs: state?.latencyMs ?? null,
        });
      };

      controller.enqueue(encoder.encode("retry: 3000\n\n"));
      subscription = streamHub().subscribe(
        { symbol, expiry, exchange, segment },
        (event, data) => {
          send(event, data);
          // The first heartbeat follows the first book, then one every 10 seconds.
          // A book already on hand arrives inside subscribe(), so beat once it has returned.
          if (event === "chain" && !beating) {
            beating = true;
            queueMicrotask(() => {
              if (closed) return;
              beat();
              heartbeat = setInterval(beat, 10_000);
            });
          }
        },
        (err) => {
          failed = true;
          send("notice", { message: publicChainError(err) });
          finish();
        },
      );

      try {
        await done;
        if (!failed) send("rotate", { reason: "maxDuration", afterMs: Date.now() - started });
      } finally {
        subscription.unsubscribe();
        if (heartbeat) clearInterval(heartbeat);
        if (!closed) {
          closed = true;
          controller.close();
        }
      }
    },
    cancel() {
      closed = true;
      finish();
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
