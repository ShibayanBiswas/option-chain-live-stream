# Streaming

## Transport

`/api/stream` is server-sent events.

1. The first `heartbeat` is sent after the first snapshot, then again every 10 seconds. It carries the session from that snapshot. A heartbeat does not move the data-age clock.
2. The first book is `chain`.
3. A changed cell is a `patch` of `[strike, side, field, value]` tuples. An unchanged book sends nothing. A book that turns stale or live, or whose `notice` changes, is sent as a whole `chain`, because a patch does not carry those fields.
4. Custom view uses `/api/stream/multi` for the extra expiries. Each frame is last price and change only, then a cell patch. It does not poll `/api/chain`. The expiries asked for are checked first: an unlisted one is a 400, one that has stopped trading is dropped, and each is kept once. The first slices are pulled in parallel. At 15:30 on expiry day an expiry that rolls over is sent as a whole slice under the expiry it became, and the stream rotates to that one. A failed pull sends a `notice` with `Chain unavailable` and the stream carries on; after a failure the browser is asked to wait 10 seconds before reconnecting.
5. `rotate` fires before the 60 second function limit, and the client reconnects.
6. Event ids increase. The browser is told `retry: 3000`. A client ignores an id older than the last one it applied.
7. Every stream of the same book in a function instance subscribes to one shared poller (`src/lib/stream-hub.ts`). A stream that joins late gets the current book as its `chain`, then the same patches as the others. Event ids, heartbeats and `rotate` stay per connection. The poller, and its socket, stop when the last stream of the book closes. When the chain answers with another expiry, or the session closes, the poller closes the socket, goes back to the chain API and sends the whole book; frames from the old socket are dropped. A first load that fails sends `notice` and `retry: 10000`.

While the market is open the stream asks the exchange again every 500ms when the exchange timestamp moved, and waits 3 seconds when it did not. A chain younger than 400ms is reused. Callers that ask while a load is in flight wait for that one load, success or error. A request with no expiry is keyed by the nearest live expiry once a load has listed the book's expiries, so the main stream and Custom share one load. While the market is closed the server keeps the chain it already sent and checks the session about once a minute. BSE uses the same 09:15–15:30 IST derivatives session when its payload has no market-status field.

NSE prices use `wss://streamer.nseindia.com/streams/fo/mbp`, one socket per book per instance. On 25 Nov 2026, during market hours, that socket completed the handshake and sent a few hundred frames in about 12 seconds, with the timestamp moving every second. A frame carries the last price, change, bid, ask and volume. It does not carry open interest or IV, so those still come from the option-chain API about every 30 seconds. If the socket sends nothing, the stream falls back to that API and tries the socket again about every 50 seconds while the market is open. BSE has no equivalent socket here, so SENSEX stays on the BSE chain API. The chip says WebSocket only after a frame has updated the book.

## Client

`use-option-stream.ts` retries SSE at 1, 2 and 5 seconds, then every 10 seconds. After the third failure it polls at 1.5s, then 3s, then 6s. A chain, patch, or heartbeat resets the failure count and stops the poll. Ten seconds without a stream event sets the status to error and the desk shows "Connection lost · retrying". A hidden tab pauses the stream; showing it again refetches the chain and reconnects. Twenty seconds without a heartbeat marks the chip Stale. A heartbeat does not change the data-age clock.

## Latency

Spot Focus on an index keeps strikes 100 apart. An equity book, including Anand Rathi Wealth, keeps the strikes the exchange listed. A tick recomputes percent change from the last price and the change. The book timestamp never moves backwards, and a chain or patch older than the one on screen is dropped. Max pain is blank until at least three strikes have open interest. Greeks use the time left until 15:30 IST, with a one-minute floor, and they hide after that close. Yahoo spots in the rail are labelled Delayed 15 min. The selected name uses the chain spot, the same number as the header.

`latencyMs` is the exchange request time. It stays in the chip tooltip and in `/api/health`. The chip itself shows the exchange time and how long ago that snapshot was. It says REST, Closed, Delayed, Waiting, Connecting, or Stale. It never says Live, and a cached BSE book shows Delayed. `/api/health` also returns `commit`, the Vercel git sha when the deployment has one.
