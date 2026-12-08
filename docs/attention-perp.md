# Attention perp (Ride or Fade)

Status: tape, vAMM, HTTP tape route, perp ledger with a cumulative funding index
and a liquidation sweep, and the Ride/Fade sheet are implemented. Margin is
escrowed by `pulse-vault` on devnet; the desk still decides the mark and the
result. Devnet, experimental.

## The call

The perp's index is the live attention tape. It updates about every fifty
seconds, paced by the X session, from public social and edit activity across
twenty-five names. The signed daily index stays the verified product, but it is
not this market's settlement source. The perp is a separate experimental market,
capped and labeled.

This is the fast-first choice. The slow alternative was a perp anchored to the
daily epoch. It was rejected because the market would not move between epochs.

## Why the separation matters

`docs/attention-sources.md` sets the bar for the signed index: public,
reproducible, final, dense, and expensive to inflate. Social mention counts fail
it. They are not reproducible by a stranger and accounts are cheap.

The perp does not settle the signed index or the yes/no markets. It is its own
market with its own risk model. The tape can be fast and social because the
market is capped, devnet, and disclosed as experimental. The signed index and
the yes/no markets keep their admissible sources untouched.

## The tape

Sources:

- X search, read with the operator's signed-in browser session: the cookies in
  `.x-session.json` from `scripts/x-login.mjs`. One request every five seconds,
  twenty posts per page, so the run is paced from the response time, not the
  request start. The paced budget is seven names a pass, so the twenty-five are
  read on a rotation and each carries the age of its last reading. The TwexAPI
  adapter is kept as the fallback when no session exists.
- Bluesky search, `api.bsky.app`, no account and no key. Count posts whose
  `record.createdAt` falls in the window. Deduplicate by `uri`, count distinct
  authors, and weight by likes and reposts.
- Wikipedia recent changes, `en.wikipedia.org/w/api.php` with
  `list=recentchanges`, `rcshow=!bot|!minor`. Count edits in the window.

Two slower sources corroborate the tape without pricing it:

- Google News, `news.google.com/rss/search` with `when:1h`. Keyless, and it
  counts articles rather than posts, so somebody has to publish for the number
  to move. One reading is stored per clock hour, against a 24-hour baseline.
- Google Trends through SerpApi, `engine=google_trends`, one search per entity
  per day, key in `SERPAPI_KEY`. The series is a week of hourly points
  normalized to its own peak. A search costs one of 250 monthly calls on the
  free plan, so seven entities a day is about 210 a month; more often would not
  say anything new.

Window and score:

- Window: 5 minutes. Every entity is sampled in the same window.
- Cross-section: `zCross = (effective - median(basket)) / max(1.4826 * MAD, 1)`.
  This makes the first tick useful before any history exists.
- Temporal baseline: `zTemporal` uses the same robust scale over the entity's
  last 12 five-minute samples. It becomes active after 6 samples.
- Blend: `z = w * zTemporal + (1 - w) * zCross`, `w = min(1, samples / 12)`.
  Before 6 samples the tick is `warming`.
- Sample-size shrink: `zEffective = z * sqrt(n / (n + 20))`.
- `score = 100 / (1 + exp(-zEffective))`.
- `published = 0.7 * previous + 0.3 * raw`, clamped 0 to 100.
- Effective count: `min(observed, authors * 3)`. A page that fills before the
  window ends is rate-extrapolated, capped at 20x the observation.
- Weights: X 0.5, Bluesky 0.3, Wikipedia 0.2. A thin or degraded source gets
  weight 0, and the remaining weights are renormalised.
- Floors: X 12 posts, Bluesky 8 posts, Wikipedia 1 edit per 5 minutes.
- Divergence: if usable source scores span more than 20 points, the combined
  score is pulled halfway to 50 and the tick is `divergent`.
- Circuit breaker: a tick move above 10 points is clamped; a raw move above 15
  points is `volatile`.
- Status priority: `degraded`, `thin`, `divergent`, `volatile`, `warming`,
  `ok`. A `degraded` tick still publishes if another source can speak.

Every basket run (about 45 seconds in watch mode), publish a signed tick:

```json
{
  "schema": "pulse.attention-tick/1",
  "entityId": "elon-musk",
  "label": "Elon Musk",
  "at": "2026-12-06T02:47:53Z",
  "indexPrice": 104.64,
  "score": 52.32,
  "status": "warming",
  "sources": [
    { "source": "x", "status": "warming", "rawCount": 18,
      "effectiveCount": 18, "authors": 17, "z": 0.13,
      "score": 52.32, "appliedWeight": 0.5 },
    { "source": "bluesky", "status": "thin", "rawCount": 2,
      "effectiveCount": 2, "authors": 2, "z": 0.68,
      "score": 55.08, "appliedWeight": 0 }
  ],
  "policyHash": "..."
}
```

The tick is canonical JSON with sorted keys. The Ed25519 attestation is a
sibling of `tick` in the CLI output and covers the canonical tick. The UI and
the ledger verify it before use.

Pagination: X returns twenty tweets per page and Bluesky returns up to a
hundred. V1 does not paginate either. A page that fills before the window ends
is extrapolated and marked `capped`; the count is then a lower bound.

## The level and the tilt

The tick's price is the signed daily level moved by a bounded tilt, not the
social score alone.

- Level: the newest signed snapshot score for the entity, read from `snapshots/`
  or from the published `/api/index/latest` when the local file is more than a
  day old. The tick carries the day, age, signal count and signer, so a reader
  can check the level without trusting the tick's own claim. Past 48 hours the
  publisher marks the anchor stale and the wallet refuses to open.
- Tilt: a weighted mean of three readings, each in [-1, 1], applied at no more
  than 10% of the level. News hour count against its own 24-hour baseline
  (weight 0.5), Google Trends' last day against the rest of the week (0.2), and
  the social tape's deviation from neutral (0.3).
- A source with nothing to say is left out and the rest reweight. A missing
  source is not a vote for the level, so a failed feed cannot pull the price
  back to the anchor.
- No readable snapshot means no anchor: the tape score is the price for that
  tick, and the tick says so by omitting `anchor`.

## The market

- `indexPrice = 2 * score` (score 50 = $100, score 78.5 = $157).
- `skew = longOpenInterest - shortOpenInterest` in USDC.
- `mark = indexPrice * (1 + clamp(skew / depth, -0.5, 0.5))`.
- Demo depth: $2,500 per entity. The skew is capped at half of it, so net open
  interest is $1,250. A separate per-side cap of $5,000 open notional
  (`PULSE_PERP_MAX_OI`) stops one side from filling both directions.
- A $100 long at zero skew moves the mark from $157 to $163.28 (4.0%). The fill
  is the average mark, $160.14.
- Fee: 0.1% of notional.
- Funding: `premium = (mark - indexPrice) / indexPrice`;
  `rate = clamp(premium * 24, -0.005, 0.005)` per hour. Longs pay shorts when the
  mark is above the index. Each market keeps a cumulative funding index: every
  ledger operation adds `rate * hours` since the last one, and a position owes
  `size * mark * (index now - index at entry)`. Funding therefore follows the
  hours a position held, not the rate at the moment it closes. A gap longer
  than 24 hours is treated as downtime rather than market time.
- Max leverage: 5x. Maintenance margin: 5% of notional. A position under
  maintenance is closed at the vAMM fill by the sweep, on the next verified tick
  the account polls with.
- P&L: `(mark - entry) * size`, minus fee and funding. Size is signed.
- Perpetual: close anytime. No daily settlement.

The trade impact is the demo. A $100 trade at $2,500 depth moves the mark 4% on
entry. At 5x, the immediate mark P&L is about $1.96, roughly 10% of the $20
collateral. The fill is the average mark, so an immediate close gives the impact
back: about -$0.24 after fees and funding. The UI shows both the mark P&L and the
close quote, and the demo does not claim the round trip is free.

## The noise answer

The X "Latest" tab shows that posts exist every few seconds. That is volume, not
signal. A steady stream is the baseline. The tape trades deviation from that
baseline, not recency.

What filters noise:

- A cross-section across the seven, so an entity is measured against the basket
  from the first tick.
- A 60-minute temporal baseline once six five-minute samples exist, so the
  entity is also measured against its own normal.
- Three sources: X, Bluesky and Wikipedia edits.
- Effective counts that collapse when many posts come from few authors, so a
  bot storm reads as a small sample.
- A volume floor, smoothing and a circuit breaker, so a quiet entity holds and a
  violent jump is clamped.

The tape is still gameable. That is why the market is capped, devnet, and
labeled experimental. Do not claim it is manipulation-proof.

## The page

Ride or Fade is the dashboard's existing `#tx` sheet, not a new screen. RIDE is
long attention, FADE is short. Clicking RIDE/FADE on a PULSE 7 entity opens the
perp ticket in that sheet; threshold market keys (`t--…`) and trend topic keys
(`g--…`) keep the old vault ticket in the same sheet. There is one trade surface,
not a fourth page.

- Ticket: live tape line, verified daily index badge, RIDE/FADE, collateral,
  leverage, entry, mark after fill, fee, liquidation, and available demo margin.
- Tape line: the signed score, index price, source counts, tick age and status.
  A missing or `stale` tick disables the button.
- Position rows: perp positions sit in the existing Active positions list, with
  side, leverage, margin, entry, liquidation and live mark P&L. The row flashes
  when a new signed tick arrives.
- Position sheet: the same `#pos` sheet; shows mark, tape index, entry, size,
  liquidation, funding, equity and a close button.
- Detail page: the live tape line sits beside RIDE/FADE, and the verified daily
  index (`epochDay · score`) is shown as a separate product.

The old yes/no pm-AMM flow stays available where it already lives: threshold
market pages and trend topic pages. It has not been removed or repointed.

## The ledger

- `GET /api/tape/latest` (index-service) serves the newest signed tick per entity
  from the JSONL `pulse tape --out` writes. `pulse tape` writes all seven entities
  each run and prints only the requested one.
- `wallet-service` exposes `GET /perp`, `POST /perp/quote`, `POST /perp/open`,
  `POST /perp/close` and `POST /perp/sweep`. Every route authenticates the
  account in the token. The sweep takes the signed ticks the browser already
  holds and liquidates whatever they put under maintenance; the caller names no
  price and no position. The sweep therefore runs while that account has the
  dashboard open, and a position held with the tab closed waits for the next
  poll instead of being closed on a server timer.
- The browser relays the signed tick. The service pins the publisher key, checks
  the canonical payload hash and Ed25519 signature, checks the entity and a
  180-second freshness window, and only then prices a fill. The browser never
  supplies an index price.
- `pulse_perp_accounts`, `pulse_perp_markets`, `pulse_perp_positions` and
  `pulse_perp_fills` hold the ledger. Global skew is locked with
  `SELECT … FOR UPDATE` in the same transaction as the position and fill.
- Margin is devnet USDC in `pulse-vault`. The owner signs deposit and withdraw;
  the desk signs lock on open and settle on close, and the receipt is the
  idempotency key. Positions and the mark stay in Postgres.

## Listing

- Eligible: the PULSE 7, plus a board topic after three consecutive days on the
  board, a clear name, and at least 20 Bluesky posts per 5 minutes.
- Launch with the top three by tape volume. The rest are visible but disabled
  with a `thin` badge.
- Delist rule: below the volume floor for 24 hours moves the market to
  close-only. Existing positions close at the mark.

This answers the seven-versus-hot question: the seven are eligible because they
are the index, and the board feeds new listings when the volume is real. It is a
published policy, not favoritism.

## The demo

1. Index: show the badge and read its epoch day and score aloud. Say it is the
   verified daily product, separate from the perp.
2. Ride/Fade: open an entity and read the live tape line, with its score, source
   counts and age. The score is relative to the basket, so a mid-fifties reading
   is not a failure. Any of the seven can be traded; the demo does not depend on
   one name being hot.
3. Explain the noise: "This is a cross-sectional and temporal deviation, not raw
   tweets."
4. RIDE 100 USDC at 5x. The ticket shows entry, mark after fill, fee and
   liquidation. The fill is the index price plus half the impact, and the mark
   P&L updates on the next signed tick.
5. Wait about 45 seconds for a new tape tick. If the score moves, the index
   moves. If it does not, the trade impact is still visible.
6. Close. Show the mark P&L, the close quote and funding separately.
7. Markets: the old yes/no pm-AMM still works as the fallback.
8. Verify: the signed daily epoch is separate and unchanged.

## Risk boundary

- The perp math and tape are new modules. The signed index, resolver, pm-AMM,
  and wallet custody are untouched.
- If the tape is missing or stale, the ticket disables opening and names the
  reason. If the ledger refuses, the toast carries its message. The old markets
  remain reachable on their own pages.
- Devnet. Caps: $250 collateral per trade, $5,000 open interest per side, 5x
  leverage. Margin is devnet USDC escrowed by `pulse-vault`, not a demo column.
- Disclose: "Experimental. The tape is this market's index, not the signed daily
  index. Caps apply."

## Built

- Deterministic tape scorer in `index-service/src/tape/score.ts`: cross-sectional
  and temporal robust z, effective counts, source floors, divergence penalty,
  smoothing and circuit breaker.
- X adapter (`adapters/x-session.ts`, falling back to `adapters/twex.ts`),
  Bluesky latest (`adapters/bluesky.ts`) and Wikipedia recent changes
  (`adapters/wikipedia-recent-changes.ts`).
- Signed tick builder (`tape/tick.ts`) and the `pulse tape` CLI.
- `packages/perp-core` vAMM with tests for mark, fill, funding, liquidation,
  equity and close.
- `GET /api/tape/latest` and entity lookup, with tail reading, last-tick-wins,
  signature passthrough and staleness.
- `pulse tape --out` writes all seven signed ticks per run, so one watcher feeds
  every listed perp.
- `wallet-service/src/perp.ts`: pinned Ed25519 tick verification, demo margin,
  transactional open/close, cumulative funding index, liquidation sweep,
  per-side open interest cap, global skew and fill audit.
- `POST /perp/quote`, `/perp/open`, `/perp/close` and `GET /perp`; tables in
  `schema.sql` and `ensureSchema`.
- Dashboard `#tx` perp ticket, live position rows and perp position sheet, with
  the signed daily index badge.

## Next

- Listing policy for board topics.
- Demo rehearsal with a warm tape.
- On-chain margin if the perp graduates from the demo.
- Closed-fill history in the wallet activity tab.

## Open

- Bluesky density for each of the seven. If a name is thin, list Elon plus the
  hottest board topic instead.
- Server-side ledger for v1, or a new Anchor program. The shipped v1 is
  server-side with signed ticks and an internal demo margin; moving the margin
  on chain is the next step if the market graduates.
- Depth per entity. The demo uses $2,500.
- The X source is a signed-in browser session, so it is bounded by one account
  and can be expired by X at any time. It is fast enough for the experimental
  tape and not a settlement oracle. Re-run `scripts/x-login.mjs` when the
  session expires.
