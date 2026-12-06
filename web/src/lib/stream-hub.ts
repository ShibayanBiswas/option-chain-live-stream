import { loadOptionChain, publicChainError } from "./chain-service";
import { nextStreamEvent } from "./diff";
import { applyOptionTick, openNseOptionSocket, overlayContractFields, socketShouldStay, type OptionTick } from "./nse-ws";
import type { OptionChainSnapshot } from "./types";

/**
 * One upstream poller, and in market hours one NSE socket, per book per function instance.
 * Every `/api/stream` connection for the same symbol, expiry, exchange and segment subscribes
 * to it. A subscriber first gets the current book as `chain`, then the same `patch`, `socket`
 * and `notice` events every other subscriber gets. The poller stops when the last one leaves.
 * Callers pass resolved params (src/lib/chain-service.ts resolveChainParams), so keys are canonical.
 */

export type BookParams = { symbol: string; expiry?: string; exchange?: string; segment?: string };
type Send = (event: string, data: unknown) => void;
type SocketState = "open" | "closed" | "error";
type Socket = { readyState: number; close(): void };

export type HubDeps = {
  load: (params: BookParams) => Promise<OptionChainSnapshot>;
  openSocket: (
    symbol: string,
    expiry: string,
    onTick: (tick: OptionTick) => void,
    onStatus: (state: SocketState) => void,
  ) => Socket;
  publicError: (err: unknown) => string;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

type Subscriber = { send: Send; onFail: (err: unknown) => void; joined: boolean };

type Feed = {
  key: string;
  params: BookParams;
  subscribers: Set<Subscriber>;
  snapshot: OptionChainSnapshot | null;
  marketOpen: boolean;
  socket: Socket | null;
  socketState: SocketState | null;
  pulls: number;
  stopped: boolean;
  halt: AbortController;
};

export type Subscription = {
  state: () => { marketOpen: boolean; latencyMs: number | null };
  unsubscribe: () => void;
};

/** A socket that sends nothing is closed after this wait, then tried again on the next window. */
const SOCKET_GRACE_MS = 2_500;
const SOCKET_RETRY_MS = 50_000;
const CONTRACT_PULL_MS = 30_000;
const SESSION_CHECK_MS = 60_000;
/** Feeds are per listed book and expiry, so this is only a guard. */
const MAX_FEEDS = 64;

export function bookKey(params: BookParams): string {
  return [params.exchange ?? "", params.segment ?? "", params.symbol, params.expiry ?? ""].join("|").toUpperCase();
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function createStreamHub(deps: HubDeps) {
  const feeds = new Map<string, Feed>();
  const sleep = deps.sleep ?? abortableSleep;

  const deliver = (sub: Subscriber, event: string, data: unknown) => {
    try {
      sub.send(event, data);
    } catch {
      /* a closed connection must not stop the others */
    }
  };

  const broadcast = (feed: Feed, event: string, data: unknown) => {
    for (const sub of feed.subscribers) if (sub.joined) deliver(sub, event, data);
  };

  const join = (feed: Feed, sub: Subscriber) => {
    if (sub.joined || !feed.snapshot) return;
    sub.joined = true;
    deliver(sub, "chain", feed.snapshot);
    if (feed.socket && feed.socketState) deliver(sub, "socket", { state: feed.socketState });
  };

  const stop = (feed: Feed) => {
    feed.stopped = true;
    feed.halt.abort();
    if (feeds.get(feed.key) === feed) feeds.delete(feed.key);
    feed.socket?.close();
    feed.socket = null;
  };

  async function run(feed: Feed) {
    const nse = (feed.params.exchange ?? "NSE").toUpperCase() !== "BSE";
    const pause = (ms: number) => sleep(ms, feed.halt.signal);
    let usingSocket = false;
    let stamp = "";
    let lastSessionCheck = 0;
    let lastSocketTry = 0;
    let lastContractPull = 0;

    const load = () => {
      feed.pulls += 1;
      return deps.load(feed.params);
    };

    /** Back to the chain API: the socket's expiry is no longer the book's, or the session closed. */
    const leaveSocket = () => {
      usingSocket = false;
      const socket = feed.socket;
      feed.socket = null;
      feed.socketState = null;
      socket?.close();
    };

    const show = (current: OptionChainSnapshot | null, next: OptionChainSnapshot) => {
      const event = nextStreamEvent(current, next, false);
      feed.snapshot = next;
      stamp = next.timestamp;
      if (!current) return;
      if (event.type === "chain") broadcast(feed, "chain", event.snapshot);
      if (event.type === "patch") broadcast(feed, "patch", event.patch);
    };

    /** A chain refresh. While the socket drives the book, only open interest and IV are taken from it. */
    const refresh = (current: OptionChainSnapshot | null, loaded: OptionChainSnapshot) => {
      feed.marketOpen = loaded.marketOpen;
      const sameBook = current != null && current.expiry === loaded.expiry && loaded.marketOpen;
      if (usingSocket && current?.feed === "websocket" && sameBook) {
        show(current, { ...overlayContractFields(current, loaded), feed: "websocket" });
        return;
      }
      if (usingSocket || feed.socket) {
        if (!sameBook) leaveSocket();
      }
      show(current, { ...loaded, feed: "polling" });
    };

    const trySocket = async () => {
      lastSocketTry = Date.now();
      const expiry = feed.snapshot?.expiry ?? feed.params.expiry ?? "";
      const socket = deps.openSocket(
        feed.params.symbol,
        expiry,
        (tick) => {
          // Frames from a socket that was replaced, or for an expiry the book has left, are dropped.
          if (feed.stopped || feed.socket !== socket || !feed.snapshot || feed.snapshot.expiry !== expiry) return;
          const applied = applyOptionTick(feed.snapshot, tick);
          if (!applied) return;
          usingSocket = true;
          feed.snapshot = applied.snapshot;
          stamp = applied.snapshot.timestamp;
          broadcast(feed, "patch", {
            symbol: applied.snapshot.symbol,
            expiry: applied.snapshot.expiry,
            spot: applied.snapshot.spot,
            timestamp: applied.snapshot.timestamp,
            latencyMs: applied.snapshot.latencyMs,
            feed: "websocket" as const,
            totals: applied.snapshot.totals,
            cells: applied.cells,
          });
        },
        (state) => {
          const current = feed.socket === socket;
          if (current) feed.socketState = state;
          // Viewers hear the close of a socket the feed has just left too, so their chip stops saying WebSocket.
          broadcast(feed, "socket", { state });
          if (current && (state === "error" || state === "closed")) {
            usingSocket = false;
            feed.socket = null;
            feed.socketState = null;
          }
        },
      );
      feed.socket = socket;
      await pause(SOCKET_GRACE_MS);
      if (feed.socket === socket && (feed.stopped || !socketShouldStay(socket.readyState, usingSocket))) {
        leaveSocket();
      }
    };

    try {
      refresh(null, await load());
    } catch (err) {
      for (const sub of [...feed.subscribers]) {
        if (sub.joined) continue;
        feed.subscribers.delete(sub);
        sub.onFail(err);
      }
      stop(feed);
      return;
    }
    for (const sub of feed.subscribers) join(feed, sub);
    lastSessionCheck = Date.now();
    if (nse && feed.marketOpen && !feed.stopped) await trySocket();
    lastContractPull = Date.now();

    while (!feed.stopped) {
      if (usingSocket && feed.snapshot) {
        if (Date.now() - lastContractPull >= CONTRACT_PULL_MS) {
          const fresh = await load().catch(() => null);
          if (fresh && feed.snapshot && !feed.stopped) refresh(feed.snapshot, fresh);
          lastContractPull = Date.now();
        }
        await pause(500);
        continue;
      }
      if (nse && feed.marketOpen && !feed.socket && Date.now() - lastSocketTry >= SOCKET_RETRY_MS) {
        await trySocket();
        lastContractPull = Date.now();
        continue;
      }
      const previousStamp = stamp;
      if (!feed.marketOpen && Date.now() - lastSessionCheck < SESSION_CHECK_MS) {
        await pause(10_000);
        continue;
      }
      if (feed.stopped) break;
      try {
        const loaded = await load();
        if (!feed.stopped) refresh(feed.snapshot, loaded);
      } catch (err) {
        broadcast(feed, "notice", { message: deps.publicError(err) });
      }
      lastSessionCheck = Date.now();
      const unchanged = previousStamp !== "" && stamp === previousStamp;
      await pause(feed.marketOpen ? (unchanged ? 3_000 : 500) : 10_000);
    }
  }

  function subscribe(params: BookParams, send: Send, onFail: (err: unknown) => void): Subscription {
    const key = bookKey(params);
    let feed = feeds.get(key);
    if (!feed && feeds.size >= MAX_FEEDS) {
      queueMicrotask(() => onFail(new Error("too many books streaming in this instance")));
      return { state: () => ({ marketOpen: false, latencyMs: null }), unsubscribe: () => undefined };
    }
    if (!feed) {
      feed = {
        key,
        params,
        subscribers: new Set(),
        snapshot: null,
        marketOpen: false,
        socket: null,
        socketState: null,
        pulls: 0,
        stopped: false,
        halt: new AbortController(),
      };
      feeds.set(key, feed);
      const started = feed;
      run(started).catch((err) => {
        // Unexpected (e.g. the socket constructor threw): tell everyone and let the next stream start afresh.
        broadcast(started, "notice", { message: deps.publicError(err) });
        for (const sub of started.subscribers) if (!sub.joined) sub.onFail(err);
        stop(started);
      });
    }
    const mine = feed;
    const sub: Subscriber = { send, onFail, joined: false };
    mine.subscribers.add(sub);
    join(mine, sub);
    return {
      state: () => ({ marketOpen: mine.marketOpen, latencyMs: mine.snapshot?.latencyMs ?? null }),
      unsubscribe: () => {
        mine.subscribers.delete(sub);
        if (mine.subscribers.size === 0 && !mine.stopped) stop(mine);
      },
    };
  }

  function stats() {
    return [...feeds.values()].map((feed) => ({
      key: feed.key,
      subscribers: feed.subscribers.size,
      pulls: feed.pulls,
      socket: feed.socketState,
    }));
  }

  return { subscribe, stats };
}

export type StreamHub = ReturnType<typeof createStreamHub>;

const holder = globalThis as typeof globalThis & { __oclsStreamHub?: StreamHub };

/** The instance-wide hub. Kept on globalThis so every route bundle shares one. */
export function streamHub(): StreamHub {
  holder.__oclsStreamHub ??= createStreamHub({
    load: loadOptionChain,
    openSocket: openNseOptionSocket,
    publicError: publicChainError,
  });
  return holder.__oclsStreamHub;
}
