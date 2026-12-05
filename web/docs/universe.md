# Universe

Two groups: **Indices** and **Equity**.

## Indices

`DESK_SCOPE` in `src/lib/config.ts` controls discovery. `all` (the default) makes `/api/universe` list every NSE and BSE index option book. `core` keeps only NIFTY and SENSEX.

The desk itself shows only NIFTY 50 under NSE and SENSEX under BSE, whatever the scope. The sidebar, Ctrl/Cmd+K search, and the remembered last contract all use that same list. Do not bring the other indices back to the desk.

If BSE discovery fails, the index list from the saved snapshot (`src/data/bse-cache.json`, names and contract codes only) is served and the universe is marked stale. There is no hard-coded SENSEX contract code.

## Equity

Anand Rathi Wealth only (`ANANDRATHI`), on NSE and on BSE when BSE lists stock options for it. Every other equity is dropped.

## Expiry

The server selects the nearest contract that is still live in Asia/Kolkata, with a 15:30 cutoff on expiry day. Past expiries stay out of the menu.

## Session

`/api/universe` includes the NSE market status: open, pre-open, closed, or holiday when the exchange text says so. A weekend, a trade date from a previous day, or a leftover Open outside 09:15–15:30 IST is closed. Pre-open stays Pre-Open. The client polls this every 60 seconds.
