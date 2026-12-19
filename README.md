# PULSE

An attention index you can trade, published with the proof attached.

![The PULSE landing page: an attention index and a live market on it](docs/screenshots/hero.png)

## What it is

PULSE is a scoreboard for the internet's attention, and a place to trade on it.

Every day it counts how many times people read about seven tech names on
Wikipedia, in seven language editions, and how many stories about them ran on
Hacker News. The seven are Nvidia, OpenAI, Anthropic, Jensen Huang, Sam Altman,
Elon Musk and Solana. The counts become one number between 0 and 100: 50 is a
normal day for those names, 71 is busier, 30 is quiet. Each day is signed and
published, so everyone is reading the same score.

That number is the index. The seven names and their normal days stay the same, so
a 71 next week means what a 71 means today. A leaderboard changes with the news.
An index does not.

The market is where you take a side. A **pulse** is the short one: one name, one
day, one number to beat. The site calls the two sides RIDE, for above that number,
and FADE, for below it. Sell before the close if you change your mind, or hold it
to the end, and the side that is right is paid from the pot. The index has markets
of its own, on the score itself, for the longer view. Ride or Fade is the perp: a
position on a single name with no expiry, marked by the tape rather than by the
close of a day.

PULSE is a measurement product with a market attached, not a prediction market
with a data feed bolted on. The record is the product. A market is one way a
reader takes a position on it.

Devnet only. Nothing here handles real money.

## Built during this hackathon

The repository predates the hackathon. This is the baseline and the delta, so a
judge can score the work done in the window instead of the whole product:

- Baseline: commit `3ec5e45`, 2026-11-30 20:17 UTC. The index pipeline, the
  resolver and the first version of the markets app existed before it.
- Delta: every commit after that baseline, 2026-12-01 to 2026-12-08:
  <https://github.com/maxxexee/pulse-markets/compare/3ec5e45...main>

Built in the window:

- **Attention tape.** Signed ticks for 25 names, with a daily anchor, news,
  Google Trends and social tilts, source reweighting, staleness and divergence
  rules. X is read through a signed-in browser session, paced so the whole board
  is refreshed within four passes.
- **Ride or Fade perp.** vAMM mark and average fill, funding index, per-side
  open interest caps, liquidation sweep, 5x leverage and 10 bps fee. The ticket
  carries a price chart and the live anchor. The 18 names outside the index have
  their own signed 180-day anchors, so each one trades on a number a stranger
  can recompute.
- **`pulse-vault`.** An Anchor escrow program with one margin account per
  trader, one lock receipt per position and one idempotent settle. Loss is
  capped at the receipt, profit is capped by house equity, and pause stops new
  locks while withdraw and settle stay open. The LiteSVM suite covers double
  lock, double settle, both caps, pause and exit. Deployed and initialized on
  devnet.
- **Wallet and settlement.** Solana wallet sign-in, Circle devnet USDC
  settlement, constituent markets opened from a card, and redeemable settled
  wins.
- **Public book and FADE.** A market book readable without an account, and the
  FADE side wired through the same settlement path.
- **Onchain record.** The `pulse-registry` anchor chain and the verify page,
  which checks the payload hash and the Ed25519 signature in the browser.
- **Deploy integrity.** Hourly publishing, a build identity at
  `/api/build.json` checked on both hosts, and a required-day gate so a pending
  Wikipedia day cannot pass as a published epoch.
- **Dashboard.** Perps separated from the discovery board, signed perp anchors,
  positions, tape history, charts and the escrow lock in the ticket.

External components, not hackathon work:

- The binary market layer is **PREDICT's open-source pm-AMM**
  (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, `@pm-amm/sdk`), used
  unchanged under its own license.
- Infrastructure and data: Neon Postgres and Auth, Brimble hosting, Wikimedia,
  Hacker News, Bluesky, X and SerpApi as described below.

Not in this submission: the perp is escrowed, not trustless. The desk still
supplies the position result to the vault and prices the fill. Positions and the
mark move on chain in Phase 1, which is designed but not built. See "What you
are trusting".

## What is fixed, and what moves

Questions about this project usually start here, so the two halves are worth
separating.

| Layer | What it is | Fixed or live |
| --- | --- | --- |
| Index | A 0 to 100 attention score for seven subjects | Basket, sources and anchors fixed per definition version; the score is published daily |
| Board | The topics that trended on a given day | Rebuilt from that day's ranking, never hand edited |
| Pulse | One topic, one day, one number to beat | Terms fixed at creation and pinned before money moves |
| Market | The price of the two sides | Live for as long as trading is open |
| Ride or Fade | A live price on one of the seven, or on one of the eighteen perp names, no expiry | Mark moves with the tape and with open interest, every tick |
| Settlement | Which side takes the pot | Decided once, from the signed record |

The index is fixed on purpose. If the basket could be reshuffled after the fact,
a score would mean nothing and a market could never settle on the definition it
traded under. Changing the rules means a new definition id and a new digest, so
an old pulse still settles under the terms it pinned.

The trading is live on purpose. Once a pulse opens, its price is whatever the
next trade makes it, not a number the operator prints. A position can be sold
before the close, so nobody is locked in until the day ends. Only the payout is
binary, because the bar was either cleared or it was not. The position itself has
a price the whole way and an exit at any time before the close.

## Why the index

Crypto gave people a way to hold a position in something they think will matter,
and to change that position whenever they want. Attention is the same kind of
asset, and it is the input every internet business already pays for. PULSE turns
it into a number, and the index is the part built to be held.

The seven subjects are the blue chips. Nvidia, OpenAI, Anthropic, Jensen Huang,
Sam Altman, Elon Musk, Solana. Each one has a page people read, a product cycle
and someone who posts. Their attention does not fire once and stop. It comes back
on launches, earnings, arguments and accidents, which is what makes them worth
following every day instead of once.

A post like Musk's quantum computing argument from a few days ago is the shape of
event the index is built for. It does not resolve on the day it happens and it is
not about one article. A pulse can put a bar on one topic for one day and close
the book tomorrow. The index keeps measuring Musk against his own baseline after
the thread is dead, and a position on that keeps existing with it.

| | Pulse | Index |
| --- | --- | --- |
| Horizon | one day | as long as the position runs |
| Question | did this clear a bar today | is attention to the basket above normal |
| Settles on | that day's signed board | the signed snapshot for a named day |
| Reads like | a trade on a news cycle | a position in a theme |

The mechanics are the same in both: pick a side, let the crowd price it, sell
before the close if you change your mind. What changes is the clock. A pulse is
built for the day a story breaks. The index is built for the view you hold across
many days, the way you hold a token you believe in instead of scalping it.

That is also why the basket is small and fixed. Seven names describe where tech
attention is going and few enough that one person can follow all of them. Adding
a name is a new definition version, not a quiet edit, so a position opened today
means the same thing in March.

The index never expires. It publishes a score every day, for as long as the
record exists, and it is the same seven names in March as it was in November.
What expires is the position: a pulse names a day, its market closes, and the
payout lands. So the honest shape of this product is a perpetual measurement with
finite positions, not a perpetual position. If you want to stay in a name after
the close, you open the next pulse on it and the measurement is already running.

Today the index exists as a published daily number and as threshold markets the
resolver settles from it, on the basket or on one constituent. A constituent
market settles on that entity's own level score in the signed snapshot for the
day it names, so a position on Musk alone uses the same mechanism as a position
on the index. The perp below is the fast instrument on the same seven names, and
it also lists eighteen names the index does not measure; the longer windows on
the index itself are still ahead.

### Ride or Fade: the attention perp

The perp is the fast market. It runs on twenty-five names: the seven index
constituents and eighteen names that trade on attention alone, from Trump and
Taylor Swift to Messi and Beyonce. No expiry, and instead of a bar to clear you
hold a position on how loud the internet is about one name right now. RIDE is
long attention, FADE is short.

It is not the index and it settles nothing. It is marked by the tape: X posts
through a signed-in browser session, Bluesky posts with no account or key, and
Wikipedia recent changes, read over a five minute window. X is the paced source,
so one pass reads the name you asked for and a rotating six more; the rest carry
their last reading and the tick says how old it is. A pass takes about fifty
seconds and publishes one signed tick per name, so every one of the twenty-five
has a current reading within four passes.

Turning counts into a score:

- Every name is read in the same window, so the first comparison is against the
  rest of the board: `zCross = (effective - median) / max(1.4826 * MAD, 1)`. That
  makes the very first tick usable, before any history exists.
- After six windows a name is also compared with its own last hour, using the
  same robust scale, and the two are blended in proportion to how much history
  there is.
- The blend is shrunk for sample size, `z * sqrt(n / (n + 20))`, pushed through
  `score = 100 / (1 + exp(-z))`, then smoothed at 70 percent previous and 30
  percent new.
- A count is `min(posts, authors * 3)`, so a thousand posts from ten accounts
  reads as thirty. A thin or failing source gets weight 0 and the others are
  renormalised. If two sources disagree by more than 20 points the score is
  pulled halfway to 50, and a tick that moves more than 10 points is clamped.

So 50 is not "no attention". It is the basket's normal, and the score says where
a name sits against that normal and against its own last hour.

How that becomes a price:

- The tape's score is a tilt, not a level. It moves the signed daily anchor by at
  most its band: 10 percent for the seven index names, 50 percent for the
  eighteen perp-only names, whose anchor is a guardrail rather than the price.
  A tick names the anchor, the tilt and the band, so anyone can recompute it.
- `indexPrice = 2 * score`, so 50 is $100 and 78.5 is $157.
- `mark = indexPrice * (1 + clamp(skew / depth, -0.5, 0.5))`, with `skew` the long
  minus short open interest and `depth` $2,500 per name. Net open interest is
  capped at half the depth, so the mark stops moving at $1,250 of skew.
- A $100 long at zero skew moves the mark about 4 percent, and the fill is the
  average mark. The ticket shows entry, mark after fill, fee and liquidation
  before you commit.
- 0.1 percent fee on notional, up to 5x leverage, 5 percent maintenance margin,
  and a liquidation price at the mark on the ticket. Cross it and the next
  sweep closes the position at that tick's price.
- Funding is `rate = clamp(premium * 24, -0.005, 0.005)` per hour held, where
  `premium` is the mark over the index. Each market adds up the rate it has
  charged, so a position pays for the hours it held instead of paying at
  whatever rate the closing moment happens to show. The side that is heavy pays
  the other, which is the incentive to take the other side. It does not
  mechanically hold the mark near the index.

The perp is capped, devnet and labeled experimental. Margin is devnet USDC held
by `pulse-vault`, the escrow program: the trader's wallet signs deposits and
withdrawals, the desk locks a position's collateral on open and settles it on
close, and the program refuses a lock or settle of a position it has already
seen. Positions and the mark still live in the wallet service's ledger; the vault
holds the money and enforces the custody rules.

The tape is this market's index and only this market's: the signed daily epoch
still settles every pulse and threshold market, and none of its sources changed.

### What you are trusting

The perp is escrowed, not trustless, and no other section should read as if it
were. What holds today:

- The vault cannot be drained to anyone but a margin account's own owner, cannot
  lock more than that account holds free, cannot pay a profit the vault does not
  have above all credited balances, and cannot settle a loss larger than the
  position's own receipt.
- The mark comes from a tick signed by the publisher key, and the wallet service
  re-verifies that signature and the anchor's age before it prices a fill.

What still depends on the operator:

- The desk supplies the position's result in the settle call. The program bounds
  it and makes it idempotent, but it cannot derive it from a price, because the
  position, the market and the funding live off chain. A desk key that is stolen
  can settle a winning position as a loss and take that collateral, up to what
  the vault holds.
- The desk key sits in the wallet service's environment, so a host compromise is
  that key.

Closing the first gap means moving the position and the market onto the vault
program, verifying the publisher tick on chain and computing the payout there.
That is a new program, not a patch, and it is the next step only after the tape
is worth trusting at size. See `programs/pulse-vault/README.md` for the exact
boundary the program enforces today.

## What we read, and with what

The table below is the whole data surface. Every row says what it is allowed to
do.

| Input | Tool and endpoint | Role |
| --- | --- | --- |
| English Wikipedia pageviews | Wikimedia Pageviews API, `wikimedia.org/api/rest_v1/metrics/pageviews`, keyless | The number a topic pulse settles on; 60 percent of the index |
| Six non-English editions | Same API, German, French, Spanish, Japanese, Russian and Chinese | 15 percent of the index |
| Hacker News stories | Algolia HN Search API, `hn.algolia.com/api/v1/search`, stories only, counts only | 25 percent of the index, so it settles index markets |
| Wikipedia daily top | Same pageviews API, `top/en.wikipedia/all-access` | Nominates up to 24 candidates for the day's board |
| X trends | `api.blipbird.com` (opt-in) or legacy `api.twitterapi.io`, worldwide and US lists (a third party API, not X's own) | Nominates up to 12 candidates; never supplies a number |
| Wikipedia search | `en.wikipedia.org/w/api.php` | Turns a trend phrase into an article |
| Wikidata | `wikidata.org/w/api.php` | Resolves the non-English titles once, at calibration |
| X posts | x.com latest search, read with the operator's signed-in browser session | Tape signal behind the perp mark; social strip on the page |
| Wikipedia recent changes | `en.wikipedia.org/w/api.php` recent changes, non-bot edits only | Tape signal behind the perp mark |
| Bluesky posts | `api.bsky.app` AppView search | Tape signal behind the perp mark; social strip on the page |
| Lead image | Serper image search, Wikimedia Commons | Display only |
| One-line context | A model completion, falling back to Wikipedia's own lead | Display only |

To enable the optional X trends and `social` searches after the TwitterAPI.io
shutdown, set `BLIPBIRD_API_KEY` in the index service environment. This selects
paid reads for both paths, including per-topic searches. Keep it server-side.
Unset it to restore the legacy `TWITTERAPI_IO_KEY` selection, or leave both
unset to skip these reads. Bluesky works independently.

A topic pulse settles on English pageviews alone. An index market settles on the
index score, which is 60 percent English pageviews, 15 percent the six non-English
editions and 25 percent Hacker News stories. Nothing else in that table can move
a pulse or index payout; the perp mark is the exception and is described below.

The pageview count is the tape, not the product. It is used because it is public,
keyless and expensive to inflate: there is no account to register and no
promotion to buy that changes how many times a page was read. Every count that
settles ships with its provenance in the signed epoch: the public URL it was read
from, when it was read, and a SHA-256 of the response. Refetch the URL and you get
the same number, or you have found a lie.

X, Bluesky and Wikipedia edits are excluded from pulse and index settlement on
purpose. Their counts sit behind an authenticated API, they change after
publication and they can be bought, and a source that can be bought is not a
settlement source for a market that resolves once. They still earn their place on
the page: X trends are how a story Wikipedia has not ranked yet gets nominated at
all, and the social strips show what people are posting beside the number. The
panel is published with `settlementWeight: 0` so nothing downstream can mistake
it for an input.

The perp is the exception, and it is the reason it is labeled experimental. A
perp is marked continuously rather than settled once, so its mark uses X,
Bluesky and Wikipedia edits, and a slower Monid social reading when that key is
set. That signal is cheap at this size. The index and every pulse still settle on
pageviews, which is the number this project is willing to stand behind.

## The oracle problem

Every prediction market has one hard dependency: something has to say what
happened.

A Solana program cannot read a web page. It can only be handed accounts and
bytes. So a market on chain either trusts a person to type the outcome in, trusts
a committee to sign it, or trusts a token vote. Each of those brings back the
party the market was supposed to remove: someone whose word is the result. That
is the oracle problem, and it is why most markets on real world events turn out
to be markets on an operator.

PULSE makes the outcome a record that can be checked instead of a statement that
has to be believed.

- The numbers are published daily, before the market they will settle has closed.
- The document is canonicalised, hashed with SHA-256, and signed with an Ed25519
  key that is also a Solana address.
- Each day commits to the hash of the day before it, so the past cannot be
  quietly edited.
- A market pins the signer, the definition digest, the day and the bar at
  creation.
- Settlement recomputes the hash, verifies the signature, checks every pin, and
  refuses the payout if any of them disagree.

What is left is authorship. The signature proves which key published these bytes,
and the pinned digest proves the terms did not move after the trade. It does not
prove that every pageview was counted correctly, which is why the source URLs and
response hashes ship inside the record: anyone can refetch them and check the
arithmetic.

That is also why PULSE is not a prediction market with a nice chart. The record
is the product, and a market is one consumer of it. Any program can read the same
day through `@pulse/index-core`, verify it locally, and settle its own contract
against it, without asking PULSE for permission.

## The loop

1. A topic trends on the board: it showed up with real momentum on a signed day.
2. You open or join a pulse and pick a side.
3. The stake window is short. If the pulse reaches its minimum, trading opens by
   itself. If it does not, it never opens and the stakes come back through the
   void path.
4. Trading runs until the market end time. Buy, sell, or hold.
5. The resolver reads the signed epoch for that day and settles. Winners claim
   from the pot, and anyone holding winning market tokens redeems them at    one USDC each. The payout lands in the same wallet the balance card reads.

## Why the record holds up

The numbers are published before the outcome matters, and they are signed. Each
day has a canonical document, a SHA-256 fingerprint of that document, and an
Ed25519 signature over the same bytes. The signing key is a Solana address, not a
certificate authority, so the proof is something you can check on a laptop, in a
library, or on chain later.

The settlement path does not accept a number typed by a person. It loads the
signed epoch, recomputes the fingerprint, verifies the signature, checks that the
signer and the terms digest match what the market pinned, and only then compares
momentum against the threshold. A pulse also cannot be settled early: the
program refuses resolve before the market end with `MarketNotExpired` (6003).

The details are below. Skip to [How it works](#how-it-works) if you want the
mechanism, or [Verify it yourself](#verify-it-yourself) if you want to check
today's published numbers in a minute.

## How it works

### Why Solana

The market that settles on these records is a Solana program. The collateral is
USDC on Solana, the wallets are Solana wallets, and the daily chain is anchored
in a Solana account. That is the product reason for the chain: the number, the
timestamp and the settlement live on one ledger instead of a database and an
API.

The anchor does not make the publisher key trustless. It makes what the key
signed immutable and order-enforced. A reader can recompute the epoch from the
source URLs the record names, compare it with the account, and see the same
bytes the market settled on.

### Two signed records

PULSE publishes two documents. Both use the same canonicalisation, the same
fingerprint rule and the same signature scheme.

| Record | Schema | What it is | Used by |
| --- | --- | --- | --- |
| Index snapshot | `pulse.index.snapshot/4` | A score for a fixed basket of seven entities, built from English pageviews, six non-English editions and Hacker News story counts | Index threshold markets |
| Trend epoch | `pulse-trends/1` | The day's discovered topics with views, baseline, momentum, thresholds and source URLs | Pulses on a trending topic |

A pulse settles on the trend epoch. The index score is a separate product, and
mixing the two would let a market settle on a number it did not name.

### Fingerprints and signatures

A fingerprint is a SHA-256 hash. It is computed over the document after
canonicalisation, so the same numbers always produce the same hash, whatever
order a JSON library decides to print keys in.

```
document
  -> canonical JSON (keys sorted recursively, no insignificant whitespace, UTF-8)
  -> SHA-256
  -> fingerprint, written as attestation.payloadSha256
  -> Ed25519 signature over those exact bytes, written as attestation.signature
```

Four fields travel with every signed document:

| Field | Meaning |
| --- | --- |
| `alg` | Always `ed25519` |
| `publicKey` | Base58 Ed25519 key. 32 bytes, so it is a valid Solana address |
| `signature` | Base64 signature over the canonical bytes |
| `payloadSha256` | Hex SHA-256 of the same bytes, so the signed payload can be identified without re-signing |
| `canonicalization` | `json-sorted-keys-v1`. The rule is named so it cannot drift silently |

Verification is defined once, in `packages/index-core/src/attestation.ts`, and
both documents use it:

1. Recompute `SHA-256(canonicalJson(document))` and require it to equal
   `payloadSha256`.
2. Require `alg` to be `ed25519`.
3. Rebuild the public key from the base58 bytes and verify the signature over the
   same canonical bytes.

A trend epoch has one extra check. Its `definitionSha256` must equal the digest
of its own `method` and `settings`. Without that, a publisher could sign a valid
document whose stated thresholds were not the thresholds it measured under, and
every market pinning the old digest would settle under rules it never agreed to.

Change one digit in the document and both the fingerprint and the signature
change. A fingerprint is what a dispute cites: it names exactly one set of
numbers.

### The chain of days

Each epoch may carry `prevDigest`, the payload hash of the most recent earlier
epoch. The first chained day carries `genesis` instead. There is no third state,
so a day cannot be inserted into the middle of the record later without breaking
a link, and a day that is present but unchained is evidence of a number, not of a
date.

### The chain on Solana

The JSON stays at its published URL; Solana holds the commitment to it.
`programs/pulse-registry` keeps one account per day at `[b"day", epochDay]`
under the registry program, plus a registry account that stores the publisher
and the chain tip.

Each day account stores:

| Field | Meaning |
| --- | --- |
| `day` | `YYYY-MM-DD` |
| `payload_sha256` | The same fingerprint as `attestation.payloadSha256` |
| `prev_digest` | The fingerprint of the previous published day, or none for the first |
| `signature` | The Ed25519 attestation over the canonical JSON |
| `signer` | The publisher that wrote the day |
| `uri` | Where the JSON is served |
| `slot` | When the account was written |

`anchor_day` refuses a write unless the signer is the registry publisher and
`prev_digest` equals the registry tip, so the program enforces the order that
`verify-chain` checks offchain. A day that is already written cannot be replaced.

The program authenticates the writer by the transaction signature. It stores the
epoch signature so a reader can verify the JSON at `uri`; it cannot verify that
signature itself without the JSON bytes.

The document anchored here is the trend epoch. Since 2026-12-07 each epoch also
commits to its index day: `trends.index` holds that snapshot's day, payload hash
and signer, and `api/trend-epoch/chain` repeats the hash as
`indexPayloadSha256`. `verify-chain` compares the commitment with
`snapshots/<day>.json` before the day can be anchored, so an index level is
covered by the same onchain receipt as its day. Days signed before that date
carry no commitment, and a day is signed once, so they cannot be filled later.

Program ID: `7KFSESroBqWMJrC3rAkCeoGCBwxWWsUSjDtxEywWPHCf`. The local validator
end-to-end test anchors every published day and verifies it. Deploying to devnet
is the one-time step in [operations](docs/operations.md#deploying-the-registry);
it needs a funded program payer and a publisher with SOL for the day accounts.

The trust boundary is still the publisher key. The registry makes its output
immutable and auditable; it does not make one oracle key decentralized. Moving
the publisher to a multisig or a threshold of independent signers is the next
step, not something the account layout solves.

### What a pulse pins

When a pulse is created, it names the terms it will settle under:

| Field | Meaning |
| --- | --- |
| `signer` | The publisher address. Today `BDFyypNLd5eGdxSjtCUGasgjZm1MFU6WBAbpt1c6ncmc` |
| `definitionId` | `discovery-v1` |
| `definitionSha256` | Digest of the discovery method and settings |
| `epochDay` | The UTC day being settled |
| `article` | The Wikipedia article id, matched on `article`, not on the display label |
| `threshold` | The momentum bar, in percent |
| `comparison` | `above` or `below` |

Settlement refuses the epoch when any of these disagree. The resolver code that
enforces it is `evidenceError` in `resolver/src/domain/trend-resolution.ts`: it
rejects an unverified signature, an untrusted signer, a different definition
digest, and a different day before it computes anything.

Ties resolve NO, and a topic that is absent from the epoch resolves NO. Both are
written into the terms, because a settlement source that needs a meeting to
explain a missing row is not a settlement source.

### Momentum

Discovery is deliberately boring:

- Candidates are the top 24 English Wikipedia articles by views on the day, plus
  up to 12 article names resolved from the worldwide and US X trend lists. List
  pages, deaths lists, timelines and indexes are excluded. The X list only
  nominates: every number below is measured on pageviews, whatever put the
  article forward.
- A candidate needs at least 20,000 views on the day, at least 3 days of prior
  history, and a prior-week baseline of at least 1,000 mean daily views.
- `momentum = (views - baseline) / baseline * 100`, rounded to one decimal.
- A candidate needs momentum of at least 100 percent to be listed.
- The six highest-momentum topics are published. A topic that clears every bar
  but ranks seventh is measured and not listed: the cap is not a rule failure,
  so it is not in the rejection record, and a pulse on it resolves NO because
  settlement reads the published entries.
- Every accepted topic carries its pageview URLs, retrieval time and response
  hash into the signed epoch, and every rejected topic is published with the
  reason it failed: `views-below-floor`, `too-few-baseline-days`,
  `baseline-below-floor`, `momentum-below-floor`, or `no-views`.

The thresholds live in `settings`, and `settings` is inside the digest that a
pulse pins. Lowering a bar later produces a different digest and cannot settle an
older market.

### From open to payout

A pulse is a pm-AMM **bet vault**, plus a market on top of it once trading opens.

| Phase | What happens | Who can move it |
| --- | --- | --- |
| Staking | Both sides take stakes. The pot is the sum | Anyone |
| Launched | Trading opens at the price the stakes set | Anyone |
| Trading | Positions buy and sell against the market reserves | Anyone |
| Resolving | The winning side is recorded from the signed epoch | Resolver only |
| Settled | The pot is frozen and the payout pool fixed | Resolver only |
| Claimed | Each holder pulls `pot * stake / winning stake` | Position holder |

The program enforces the window bounds before a transaction is built: stake
windows from 1 minute to 7 days, markets from 1 hour to 30 days. A vault that
never reaches its minimum cannot launch, and its stakes come back only through
the void path, so the app refuses to buy into a pulse that never opened.

The opening price is not set by anyone. A pulse that takes 5 on yes and 20 on no
opens at 0.20, because 5 of the 25 in the pot is on yes. Winners are paid from
the frozen pot by share of the winning side, so the pot is never paid twice and a
payout can never exceed what it holds.

Measured on devnet, 2026-11-29: 5 yes against 20 no opened at 0.20, resolved yes,
the 5 claimed the full 25 pot, and the 20 claimed nothing. The transactions are
on devnet under the vault, so any reader can replay them.

Once trading is open, the vault is a regular pm-AMM market: you buy and sell
tokens against reserves. pm-AMM stores reserves, not a price, so the app does not
print a live mark. A number that looks like a price and is not one is worse than
no number.

### Who holds which key

| Key | Held by | Can do | Cannot do |
| --- | --- | --- | --- |
| Publisher key | The publish job, from a secret | Sign index snapshots and trend epochs | Move funds, resolve a vault, or change a signed day after the fact |
| Resolver key `HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP` | The resolver environment only | Record the winning side and settle a vault it opened | Claim other people's positions or change a market's terms |
| Per-account wallet key | The wallet service, server side | Build and sign a user's stakes, trades, claims and withdrawals | Touch another account's wallet, or send more than its own balance |
| Vault desk key | The wallet service environment | Lock a position's margin and settle it at a result it supplies, and pause new locks | Withdraw anyone's free balance, or credit a profit the vault does not hold |

Sign-in is either a Neon Auth account (email or Google) or a Solana wallet. A
wallet sign-in is a signed message, not a transaction: the page asks the wallet
service for a single-use challenge, the wallet signs it, and the service returns
a 24 hour session that every other route accepts. The session names the account
`solana:<address>`, and trading runs through the custodial devnet wallet PULSE
provisions for that account, because the browser never signs a transaction. The
key for that wallet is held by the wallet service, so an email, Google or wallet
account is custodial in the same way.

The browser never holds a key and never builds a transaction. It sends an intent
(a vault, a side, an amount) to the wallet service, which builds and signs the
transaction and returns the signature. Instruction encoding lives in
`packages/pm-amm-tx`, and `resolver/test/pulse-tx.test.ts` compares its bytes,
account lists and PDA derivations against the SDK, so the two paths cannot drift
apart unnoticed.

### The page's own rules

Before a wallet is asked to open a pulse, the page runs the same creation check
the service runs, bundled from `packages/index-core/src/pulse-creation.ts`:

- The article must be a real Wikipedia article id.
- The settle day must be a closed day: a day that is already signed cannot trade.
- The topic must appear on a signed discovery board, or the pulse could never
  settle.
- A basket constituent is refused, because the index already measures it.
- A duplicate pulse on the same topic and day is refused, and so is the same
  story under a different title, matched on surname rather than exact label.

The rule ids are stable (`basket-member`, `not-published`, `duplicate-pulse`,
`same-story`) so the UI can explain the refusal without inventing a message.

## Technical reference

### Repo layout

```
programs/
  pulse-registry/ onchain registry: one account per signed trend day
  pulse-vault/    escrow for perp margin: margin ledgers and position receipts
packages/
  index-core/     canonical JSON, fingerprints, signatures, scoring, discovery,
                  pulse creation rules, and the client used to read a published day
  pm-amm-tx/      instruction encoders for vault and market transactions
  vault-tx/       instruction encoders for pulse-vault margin and receipts
  perp-core/      mark, fill, funding, liquidation and close math for Ride or Fade
index-service/    index computation, signed epochs, the public pages and JSON API
wallet-service/   custodial devnet wallets, stakes, trades, claims, agent account
app/              landing page and the markets dashboard
resolver/         market factory, settlement engine and the vault CLI
markets/          published market specs and the on-chain vault registry
ops/              headless checks of the published cards
docs/             index definition, resolution rules, operations, handover state
```

Install once at the root: `npm install`. Workspaces link `@pulse/index-core` into
the services, so a change to the terms or the verification code reaches the index
service and the resolver together.

Each row of the source table is one adapter under
`index-service/src/adapters/`: `wikipedia-pageviews.ts`, `wikipedia-global.ts`,
`hacker-news.ts`, `wikipedia-top.ts`, `wikipedia-search.ts`, `x-trends.ts`,
`twitter.ts`, `bluesky.ts`, `wikimedia-titles.ts`, `image-search.ts`, and the
model client in `chat-completion.ts`.

Reading a published day from another program uses the same package and does not
trust the host:

```ts
import { readLatest, readHistory } from '@pulse/index-core';

const { snapshot, verified } = await readLatest({ baseUrl: 'https://pulsemarkets.tech' });
if (verified) console.log(snapshot.epochDay, snapshot.index.score);

for (const day of await readHistory({ baseUrl: 'https://pulsemarkets.tech' })) {
  console.log(day.day, day.index);
}
```

### The index: `pulse-attention-v6`

A fixed basket of seven entities, each pinned to one English Wikipedia article,
six non-English editions and one Hacker News query. Every constituent has a
frozen anchor: its daily volume over the 180-day base period ending 2026-11-17.
Anchors do not move inside a definition version. New terms mean a new version and
a new id.

| Signal | Unit | Weight | Scoring |
| --- | --- | --- | --- |
| English pageviews | views | 0.60 | `pulse-level-v1`, median anchor |
| Non-English pageviews | views | 0.15 | `pulse-level-v1`, six editions |
| Hacker News stories | stories | 0.25 | `pulse-level-counts-v1`, smoothed mean anchor, floor of 3 |

Score per entity: `clamp(50 + 12.5 * log2(value / anchor), 0, 100)`. Constituent
weights are base-period volume shares, capped at 25 percent and redistributed,
because measured 30-day shares are lopsided enough that one entity would set the
series. The headline score is the weighted mean of the signals that scored,
renormalised over what scored, with a published coverage ratio beside it. A 71
from 2 of 21 series is not the same claim as a 71 from 21, and the record says
which one it is.

Momentum on the index is the change against the snapshot 7 days earlier. Missing
history publishes `null`, never a guess.

### Verify it yourself

The verify page loads the signed day and checks the fingerprint and the Ed25519
signature in your browser, with no command line:
[pulsemarkets.tech/verify](https://pulsemarkets.tech/verify/).

![The verify page: one fingerprint for the day, the epoch it covers and the key that signed it](docs/screenshots/verify.png)

To check the whole document:

```sh
cd index-service
node src/cli.ts verify    # recompute the latest epoch from its sources and compare
node src/cli.ts health    # exits 1 unless the latest signed day is current
```

To check a settlement decision without touching the chain:

```sh
cd resolver
node src/cli.ts resolve --kind trend --spec market.json \
  --trends ../index-service/snapshots/trends/2026-12-01.json
```

### Settling a pulse

```sh
cd resolver
node src/cli.ts vault-resolve --vault <vault> --side yes
node src/cli.ts vault-settle  --vault <vault>
```

`vault-resolve` also accepts `--spec <market.json> --trends <epoch.json>` and reads
the outcome from the signed epoch, so the chain outcome cannot disagree with the
published record. `--side` exists for operators who already hold the verified
outcome and is the same decision written down.

A holder collects from the site: a settled position on the winning side shows
CLAIM, the wallet service signs `claimBet` for that account, and the payout lands
in the wallet the balance card reads, so both move together.

### Publishing

```sh
cd index-service
node src/cli.ts build     # compute, sign and publish the previous UTC day
node src/cli.ts export --out .site
node src/cli.ts serve     # public pages and JSON API on :8080
```

```sh
gh workflow run publish.yml   # publish and deploy now; also runs daily at 07:17 UTC
```

A published day is never overwritten, a day read from less than half the basket is
refused, and a missed day is caught up on the next run. Signing key custody and
failure handling are in [`docs/operations.md`](docs/operations.md).

### Addresses

- pm-AMM program: `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`
- pulse-vault program: `7jvFxZZrSctxbJuk8keUmNe8KDiPGGkeS8CpGeR2dChQ`
- Collateral mint on devnet: `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`
  (Circle devnet USDC, 6 decimals; test money, not real USDC)
- Publisher key: `BDFyypNLd5eGdxSjtCUGasgjZm1MFU6WBAbpt1c6ncmc`
- Resolver key: `HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP`

### Status

Devnet only, and the loop closes: signed daily epochs, vault open, stake, launch,
trade, resolve, settle and claim. Measured through the CLI end to end: 5 yes
against 20 no opened at 0.20, resolved yes, and the 5 claimed the full 25 pot. The
dashboard sends the same instructions through the wallet service, which holds each
account's key server side.

Vaults opened before the USDC switch stay pinned to the old test mint and are
refused by the stake route; new vaults use Circle devnet USDC.

Ride or Fade is in the repo and runs against the live tape: the tape watcher
writes signed ticks for twenty-five names, the wallet service verifies each one
before it prices a fill, and the dashboard opens the ticket in its existing trade
sheet. Its margin is escrowed by `pulse-vault` on devnet, which is off unless a
desk key is configured; the price and the result are still decided by the desk,
as the section above says. The tape is read during publish and its ticks are
exported into the site as files, so the deployed board carries the marks from the
last run with their true age: up to an hour old between runs, and the ticket
refuses a reading older than three minutes.

Not in this build: a mainnet path. A wallet
can send its devnet USDC to any Solana address its owner names; SOL stays behind
to pay network fees. New wallets get SOL for fees only, not USDC: the Circle
faucet gives 10 devnet USDC per address every 24 hours, and the Add funds tab
links to it. A settled market's winning tokens are redeemed from the dashboard
at one USDC each; a stake in the pot is claimed separately. The verify page
checks the fingerprint and the Ed25519 signature in the browser itself and shows
the latest day anchored on chain; the same checks also run in the library, the
CLI and the settlement path.

Sign-in, hosting and key custody: [`docs/operations.md`](docs/operations.md).

Index definition, sources, tie policy and the settlement contract in full:
[`docs/resolution-rules.md`](docs/resolution-rules.md) and
[`docs/trend-settlement.md`](docs/trend-settlement.md). Perp tape, market math and
caps: [`docs/attention-perp.md`](docs/attention-perp.md). Running the desk and
the deployment: [`docs/operations.md`](docs/operations.md) and
[`programs/pulse-vault/README.md`](programs/pulse-vault/README.md).

---

Live: [app](https://pulsemarkets.tech/) | [index](https://pulsemarkets.tech/index/) | [verify](https://pulsemarkets.tech/verify/) | [markets](https://pulsemarkets.tech/markets.html)
