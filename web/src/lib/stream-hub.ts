import { loadOptionChain, publicChainError } from "./chain-service";
import { nextStreamEvent } from "./diff";
import { applyOptionTick, openNseOptionSocket, overlayContractFields, socketShouldStay, type OptionTick } from "./nse-ws";
import type { OptionChainSnapshot } from "./types";

/**
 * One upstream poller, and in market hours one NSE socket, per book per function instance.
 * Every `/api/stream` connection for the same symbol, expiry, exchange and segment subscribes
 * to it. A subscriber first gets the current book as `chain`, then the same `patch`, `socket`
 * and `notice` events every other subscriber gets. The poller stops when the last one leaves.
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
  sleep?: (ms: number) => Promise<void>;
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

export function bookKey(params: BookParams): string {
  return [params.exchange ?? "", params.segment ?? "", params.symbol, params.expiry ?? ""].join("|").toUpperCase();
}

export function createStreamHub(deps: HubDeps) {
  const feeds = new Map<string, Feed>();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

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
    if (feeds.get(feed.key) === feed) feeds.delete(feed.key);
    feed.socket?.close();
    feed.socket = null;
  };

  async function run(feed: Feed) {
    const nse = (feed.params.exchange ?? "NSE").toUpperCase() !== "BSE";
    let usingSocket = false;
    let stamp = "";
    let lastSessionCheck = 0;
    let lastSocketTry = 0;
    let lastContractPull = 0;

    const load = () => {
      feed.pulls += 1;
      return deps.load(feed.params);
    };

    const pull = async () => {
      const loaded = await load();
      const current = feed.snapshot;
      const live = usingSocket && current?.feed === "websocket";
      const next: OptionChainSnapshot =
        live && current
          ? { ...overlayContractFields(current, loaded), feed: "websocket" }
          : { ...loaded, feed: "polling" };
      feed.marketOpen = loaded.marketOpen;
      const event = nextStreamEvent(current, next, false);
      feed.snapshot = next;
      stamp = next.timestamp;
      if (current) {
        if (event.type === "chain") broadcast(feed, "chain", event.snapshot);
        if (event.type === "patch") broadcast(feed, "patch", event.patch);
      }
    };

    const trySocket = async () => {
      lastSocketTry = Date.now();
      const expiry = feed.snapshot?.expiry ?? feed.params.expiry ?? "";
      const socket = deps.openSocket(
        feed.params.symbol,
        expiry,
        (tick) => {
          if (feed.stopped || !feed.snapshot) return;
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
          if (feed.socket === socket) feed.socketState = state;
          broadcast(feed, "socket", { state });
          if (state === "error" || state === "closed") {
            usingSocket = false;
            if (feed.socket === socket) {
              feed.socket = null;
              feed.socketState = null;
            }
          }
        },
      );
      feed.socket = socket;
      await sleep(SOCKET_GRACE_MS);
      if (feed.socket === socket && (feed.stopped || !socketShouldStay(socket.readyState, usingSocket))) {
        socket.close();
        feed.socket = null;
        feed.socketState = null;
      }
    };

    try {
      await pull();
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
          if (fresh && feed.snapshot && !feed.stopped) {
            const merged: OptionChainSnapshot = { ...overlayContractFields(feed.snapshot, fresh), feed: "websocket" };
            const event = nextStreamEvent(feed.snapshot, merged, false);
            feed.snapshot = merged;
            feed.marketOpen = fresh.marketOpen;
            if (event.type === "patch") broadcast(feed, "patch", event.patch);
          }
          lastContractPull = Date.now();
        }
        await sleep(500);
        continue;
      }
      if (nse && feed.marketOpen && !feed.socket && Date.now() - lastSocketTry >= SOCKET_RETRY_MS) {
        await trySocket();
        lastContractPull = Date.now();
        continue;
      }
      const previousStamp = stamp;
      if (!feed.marketOpen && Date.now() - lastSessionCheck < SESSION_CHECK_MS) {
        await sleep(10_000);
        continue;
      }
      if (feed.stopped) break;
      await pull().catch((err) => broadcast(feed, "notice", { message: deps.publicError(err) }));
      lastSessionCheck = Date.now();
      const unchanged = previousStamp !== "" && stamp === previousStamp;
      await sleep(feed.marketOpen ? (unchanged ? 3_000 : 500) : 10_000);
    }
  }

  function subscribe(params: BookParams, send: Send, onFail: (err: unknown) => void): Subscription {
    const key = bookKey(params);
    let feed = feeds.get(key);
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
