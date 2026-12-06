# Architecture

Next.js 15 App Router desk in `web/`, deployed on Vercel as **option-chain-live-stream**.

## Layers

| Layer | Role |
| --- | --- |
| `src/components/terminal.tsx` | Header, sidebar, summary cards, range label |
| `src/components/custom-ltp-board.tsx` | Calls, strike and puts across every live expiry |
| `src/components/inward-chain.tsx` | Fixed strike, with the two sides scrolling toward it |
| `src/components/option-chain-table.tsx` | One expiry: calls, strike, puts |
| `src/hooks/use-option-stream.ts` | SSE client. Backs off, then polls, and pauses while the tab is hidden |
| `src/lib/universe.ts` | Keeps NIFTY and SENSEX. Equity is Anand Rathi Wealth only |
| `src/lib/chain-service.ts` | NSE or BSE snapshot, with a short in-memory cache |
| `src/lib/http.ts` | Pooled fetch, then curl if the exchange resets Node |
| `src/lib/stream-hub.ts` | One poller, and in market hours one NSE socket, per book per instance, shared by every stream of that book |
| `src/app/api/stream/route.ts` | One chain, then patches and heartbeats |

## Data path

1. The browser loads `/api/universe` and refreshes the session every 60 seconds.
2. `/api/stream` sends one `chain`. Later events are `patch` for changed strikes, `heartbeat` every 10 seconds, and `rotate` before the function limit.
3. A closed market does not refetch the book every few seconds.
4. NSE prices use the exchange websocket when it is sending frames. The chip then says WebSocket. Otherwise it says REST, Closed, Delayed, Waiting, Connecting, or Stale. It does not say Live. BSE stays on the chain API.
5. When BSE does not answer (blocked, rate-limited, breaker open or timed out), the desk shows the last real BSE book this function instance fetched while its expiry still trades. Failing that it falls back to `src/data/bse-cache.json`, a saved snapshot. Expiries that have stopped trading are dropped from it, and its strikes are shown only for its own expiry while that expiry still trades; otherwise the book is empty with no spot. Every such book is `stale` and carries a `notice`, such as "BSE live data unavailable — snapshot from 23 Nov 2026, 20:41 IST", which the desk shows above the cards. The fallback is never cached as a live book. It is replayed for 10 seconds, so outage traffic to BSE does not grow with viewers, and then BSE is tried again.
6. The chain cache and stream hub live in the function instance. A cold start clears them. The cache keeps at most 200 books, none older than 10 minutes. The hub keeps at most 64 books.
7. Streams of the same book (symbol, expiry, exchange, segment) share one upstream poller and one NSE socket in an instance, so exchange traffic does not grow with viewers. The poller stops when the last stream of that book closes. `/api/health` lists each shared book under `streams` with its viewers and upstream pulls.
8. Every request is resolved before any cache key is made: the name must be a listed book, exchange and segment take the exchange's own spelling, and an expiry must be one the exchange lists (matched by date, so `08 Dec 2026` finds `08-Dec-2026`). An unknown name or unlisted expiry is a 400 and opens no feed. A listed expiry that has stopped trading means the nearest live one. A cold instance learns the expiry list from one shared load of the nearest expiry.
9. A failed upstream attempt is replayed for 10 seconds to every caller of that book. An upstream error may fall back only to a book younger than a minute whose expiry still trades, marked stale; otherwise the caller gets the error. Errors are shown as `Chain unavailable`; only a request error keeps its own text.
10. `src/lib/http.ts` gives each exchange call one 12-second deadline across queueing and retries, refuses more than 24 calls waiting per host, and passes cookies to each curl call on the command line with a jar file of its own. `/api/health` reports `curl: true` when the runtime has a curl binary for the fallback.

## Chain

The chain header has a Calls and Puts row, then one column row with a single Strike heading. The strike sits flush against the call last price. A spot line sits between the two strikes that bracket the live price. There is no second Strike heading, no gold underline on a round strike, and no support or resistance badge.

Spot Focus is the 18 strikes below the at-the-money strike and the 18 above it. Custom uses that same window, shows the last price and the change for each live expiry, and offers every live expiry in the count menu. When the columns are wider than the screen, the strike stays fixed and the call and put columns scroll inward.
