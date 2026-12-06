# Testing

From `web/`:

```bash
npm test
npm run lint
npm run typecheck
npm run build
```

Unit tests cover column sets, expiry cutoff, session text, the Anand Rathi filter, Greeks, the stream rule that an unchanged book sends no second chain, and the BSE fallback: no expired expiry from the snapshot, no old prices under another expiry, the last live book preferred over the snapshot, and live data again as soon as BSE answers. The chain cache tests check that many callers on an expired cache send one upstream request, that one rejection reaches every waiter and clears the entry, and that a request with no expiry shares the nearest expiry's load. The stream hub tests check that several viewers of one book share one upstream loop and one NSE socket, that a late viewer gets the current book without another pull, and that the loop stops with the last viewer, and that an expiry change closes the socket, sends the whole book and drops the old socket's frames. Request tests check that an unknown name or unlisted expiry is refused before any upstream call, that odd spellings share the canonical key, that Custom drops expired expiries and keeps each once, that a refusal or error is replayed for a few seconds, and that the stale fallback never serves a book older than a minute. Slice tests check that a rolled-over expiry is sent whole.

## API

Start the app, then:

```bash
npm run test:api
npm run verify:accuracy
```

`test:api` checks health, an index list of exactly NSE NIFTY and BSE SENSEX, equities limited to Anand Rathi Wealth, a NIFTY chain with an unexpired expiry and an IST timestamp, the Anand Rathi Wealth chain, and SENSEX when BSE answers. When BSE does not, it checks that the fallback is stale and has no expired expiry.

`verify:accuracy` compares the desk with the exchange for the contracts it can reach. A BSE block is reported with the desk's notice, not as a live print, and the fallback must carry no expired expiry.

## Browser

```bash
npm run build
npm run start
npm run test:e2e
```

Projects: desktop 1440, laptop 1280, tablet 768, phone 390, phone-narrow 360.

The chain test checks the Calls and Puts labels, one Strike heading, no gap between the call last price and the strike, the spot line, the header Updates button, and no strike badges. Clicking a strike must show Calls and Puts. Custom must list every live expiry, and Jump to spot must bring the at-the-money strike into view. On a phone the header controls stay inside the screen, and a wide Custom or All Columns book keeps the strike fixed while the sides scroll.
