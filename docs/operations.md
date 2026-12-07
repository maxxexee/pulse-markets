# Operations

How the index publishes itself, and how to keep the signing key.

## The daily job

`.github/workflows/publish.yml` is the only publisher. It runs at 07:17 UTC and
on demand:

```
gh workflow run publish.yml
```

07:17 UTC is deliberate. A build publishes the previous UTC day, and the build
refuses to publish a day it cannot fully read, so the slot has to be late enough
that Wikipedia's daily pageview counts are final. Wikipedia and Hacker News
story counts for day D land during D+1; rebuilding a day after a failure is
safe because a published day is never overwritten.

One builder exists because two would sign the same UTC day with different bytes.
A local build starts from whatever days the checkout has, and a day rebuilt
after a source revision produces a different payload hash. Both records carry
the same signer, so only the chain can tell them apart, and a day built twice
breaks the link. On 2026-12-02 a local launchd copy did exactly that and blocked
the publish; the local job has been removed. Dispatch the workflow instead of
running `build` by hand when a published day is missing.

Each run:

- restores the signing key from the `INDEX_SIGNER_PEM` secret
- `node src/cli.ts build --catch-up N` fills missing days in the trailing window
- refreshes the display-only social panel, which cannot fail the job
- `verify-chain` stops the run when a trend epoch does not commit to its
  predecessor
- anchors each signed trend day that is not onchain yet, then runs
  `verify-anchor --all`; both steps are skipped until
  `PULSE_REGISTRY_PROGRAM_ID` is configured
- `health --max-age-days 2` stops the run when the newest index is stale
- exports the static site, deploys it to Brimble, and commits the signed days
  back to `main` so the next run starts from them

A published day is skipped unless `--force` is passed, so a rerun can never
replace a signed epoch.

`node src/cli.ts verify` is manual now. It rebuilds the newest published epoch
from the sources it names and compares every score against the signed record. A
difference usually means Wikipedia or Hacker News revised a daily figure after
publication, and the snapshot is already signed and cannot be rewritten.

## Deploying the registry

`programs/pulse-registry` is an Anchor program. The program ID is
`7KFSESroBqWMJrC3rAkCeoGCBwxWWsUSjDtxEywWPHCf`; the keypair that controls
upgrades is `<repo>/.keys/pulse-registry-program.json`, which is gitignored.
Back it up. The local validator test has anchored every published day; devnet
needs a funded program payer.

Build the SBF artifact after tests. A native test build can leave a host library
at the same path, and the loader rejects it:

```
cargo build-sbf --sbf-out-dir target/deploy
```

Deploy with a funded keypair, then initialize the registry. The initialization
signer becomes the publisher.

```
solana program deploy target/deploy/pulse_registry.so \
  --program-id .keys/pulse-registry-program.json \
  --url https://api.devnet.solana.com \
  --keypair /path/to/funded-deploy-keypair.json

cd index-service
PULSE_RPC_URL=https://api.devnet.solana.com \
PULSE_REGISTRY_PROGRAM_ID=7KFSESroBqWMJrC3rAkCeoGCBwxWWsUSjDtxEywWPHCf \
node src/cli.ts registry-init
```

The deploy costs about 1.3 SOL for the current program size. Each day account
costs about 0.0037 SOL of rent plus the transaction fee, paid by the publisher
key, so fund it with enough for the days you intend to anchor. Set the
`PULSE_REGISTRY_PROGRAM_ID` repository variable and the `PULSE_RPC_URL` secret.
The workflow skips both onchain steps while the variable is empty; once it is
set, an unanchored epoch fails the run before the deploy.

The anchored document is the signed trend epoch, and each epoch commits to the
index snapshot of its day: `trends.index` carries that snapshot's `epochDay`,
`payloadSha256` and signer. `discover` refuses to sign a day whose snapshot does
not verify, `verify-chain` compares the commitment with `snapshots/<day>.json`
before the day can be anchored, and the exported `api/trend-epoch/chain` repeats
the hash as `indexPayloadSha256`. That puts the index level under the same
onchain receipt as its day without a second account or a program upgrade. Days
anchored before 2026-12-07 carry no commitment, and because a day is signed once
they cannot gain one later.

`anchor --all` resumes from the registry tip, so a retry after a partial run
writes only the missing tail. `verify-anchor --all` compares every local epoch
with its account and the registry tip. The export also reads
`PULSE_REGISTRY_PROGRAM_ID`, so `api/trend-epoch/chain` names each day's account
once the program is configured.

## The index definition

`index-service/definitions/<id>.json` holds the published terms: the base day,
the calibration window, the weight cap, and each constituent's frozen anchor and
weight. `build` refuses to run without it, and every snapshot embeds the whole
object plus its SHA-256, so a reader can recompute a level from the file alone.

Do not edit it by hand. Regenerate it from source data:

```
cd index-service
node src/cli.ts calibrate --base-day 2026-11-16 --days 180
```

Calibration fetches the whole base period, which is why it walks it in 60-day
chunks: the Hacker News adapter refuses ranges over 62 days. Then publish the
base day once with `build --day 2026-11-16 --force`.

The published id is part of the contract. Changing the base day, the window, the
cap, an anchor or a weight defines a different index, so it needs a new id and a
new definition file; markets pin the digest, and a snapshot from old terms will
not settle a market that pins the new ones.

## Publishing the site

Live at <https://pulsemarkets.tech/>, the hero page, and at
<https://pulsemarkets.tech/index/> and
<https://pulsemarkets.tech/markets.html>.

The hero is also published at <https://pulsemarkets.tech/app/> for links that
still name that path. The export resolves the root copy's references from
`app/`, because the files it loads are published there, and both copies name
the root as their canonical.

The custom domain points at the Brimble project, so it serves the same directory
the deploy uploads. The built-in <https://pulse-markets.brimble.app/> answers
the same build and stays the host the post-deploy check reads, because it never
lags a DNS move.

`node src/cli.ts export --out DIR` writes the pages and every JSON route as
plain files, and the publish workflow deploys that directory with the Brimble
CLI. The index pages ask for `/api/...` and `/app/...`, so the same build works
served from this machine, from Brimble, and from any depth under the root.

The deploy follows a successful build, so the site follows the index. Asset URLs
are version-stamped with their content digest because Brimble caches them. The
workflow reads the live asset version and the live epoch back after the upload,
because the CLI routinely returns 504 after the files are already live; a
matching pair is what decides the deploy succeeded.

Two consequences worth knowing: the site is a copy from deploy time, so a failed
run leaves the live page showing the last successful epoch until the next one
lands, and `/api/health` exists on the local server but not on the static site.
Check freshness by reading `api/index/latest` and comparing its `epochDay`.

GitHub Pages is no longer a target. GitHub refuses to deactivate Pages for this
repository, so `gh-pages` now holds a single redirect to Brimble and nothing in
this repo writes to it. Do not publish an export there.

## Front end contract

`app/pulse-live.js` refreshes the landing page from one endpoint:

```
GET /api/trends?filter=all   ->   { "trends": [ Trend ] }

Trend {
  id: string, topic: string, hashtag: string,
  status: 'surging' | 'trending' | 'stable' | 'fading',
  momentum: number | null,     // percent, rendered with one decimal, dash when null
  sourceCount: number,
  sources: [{ source, volume, link }],
  imageUrl?: string,
  discovered?: boolean,        // true for a topic found by the daily ranking
  baseline?: number,           // discovered only: mean views over the window
  baselineDays?: number,       // discovered only
  context?: string             // discovered only: one generated sentence, absent when none was written
}
```

The basket part of the list is one trend per entity that scored in the epoch:
`momentum` is that entity's seven-day change in level, `status` is the band it
falls in, and each signal contributes its `volume` and a link a reader can open.
An entity the index cannot measure is left out rather than shown flat, and a
momentum with no reference epoch is `null`.

After the basket, the payload appends the topics that trended on their own.
Those come from the daily Wikipedia ranking (`wikipedia-top-v1`), are compared
against their own seven-day average, and are gated by `minViews` (20,000) and
`minMomentum` (100 percent) in `snapshots/discovery/<day>.json`. The payload's
`discovery` header repeats those thresholds. The same entries are published as
a signed trend epoch at `snapshots/trends/<day>.json` and served at
`/api/trend-epoch/<day>`, which is what trend markets settle against. The
numbers stay outside the headline index: a trending topic never changes the
index score.

## Trending discovery

`build` runs `discover` for the newest published day once the epoch is written.
The command is also available on its own:

```
node src/cli.ts discover --day 2026-11-15
```

It fetches the day's top English Wikipedia articles, drops utility namespaces
and standing list pages, and measures the biggest unclaimed articles over the
seven days before the epoch. When `TWITTERAPI_IO_KEY` is set it also reads the
worldwide and US X trend lists, resolves each name to an article, and adds those
articles as candidates; a topic that reached the list through X is marked `via`.
X rank is never published as a number, only used to choose what to measure.

It then fetches lead images, writes `snapshots/discovery/<day>.json`, and signs
the entries into `snapshots/trends/<day>.json`. An image comes from the
Wikipedia lead, then the Wikidata P18 file, then `config/topic-images.ts`, then
a web image search when `SERPER_API_KEY` is set, then the card shows initials.
A searched image is recorded in the entry as `imageSource`, the page it was
found on. Without the key that step is skipped and nothing else changes. A
failure is logged and never blocks the epoch. Verify the signature with:

```
node src/cli.ts verify-trends --day 2026-11-15
```

Every epoch published from 2026-11-19 on commits to the payload hash of the one
before it, and the day after a gap in signing will not close that gap silently:

```
node src/cli.ts verify-chain
```

A day is signed once. Discovery run again for a day that already has a signed
epoch leaves it alone and logs that the day is already signed, because signing it
again would change the payload hash the next epoch commits to and break the chain
for every epoch after it.

The export writes the chain to `api/trend-epoch/chain`, the topic inventory to
`api/trend-coverage`, the thresholds and their digest to `api/methodology`, the
dated rule changes to `api/methodology-changelog`, and each day's dropped topics
to `api/trend-rejections/<day>`. Days published before the rejection ledger
existed have an empty `rejected` list; that is a gap in the record, not a day
where nothing failed. `docs/trend-settlement.md` is the contract an operator
implements against these files.

Pages that tell one story (an article and its filmography, or two people
sharing a surname) collapse to the most read page before the cards are capped,
so one family cannot fill the strip. The absorbed titles stay on the entry as
`alsoRanked` so a merge can be audited. They are recorded, not shown: the page
payload carries only the surviving topic.

### Context notes

Each discovered topic can carry one generated sentence saying what the page is
and, where its own article says so, why people would look it up. It is written at
build time, from the article's lead section plus the measured traffic, and stored
on the entry as `context { text, model, promptVersion, sourceUrl }`; the record's
`contextModel` names the model for the whole day.

The writer is off unless a key is configured:

```
PULSE_SUMMARY_API_KEY     required to turn notes on
PULSE_SUMMARY_API_BASE    default https://api.z.ai/api/paas/v4
PULSE_SUMMARY_MODEL       default glm-4.5-flash
```

The deployed build reads them from `index-service/.env.local`, which is ignored
by git; `ops/run-epoch-build.sh` sources that file when it exists, because
launchd starts the job with no environment. Any OpenAI compatible endpoint
works: this deployment points `PULSE_SUMMARY_API_BASE` at
`https://openrouter.ai/api/v1` with `google/gemini-2.5-flash`.

The API is OpenAI compatible. Prompt `trend-context-v1` asks for one sentence,
forbids inventing people, events, dates and causes, and any reply containing a
digit is discarded, because the numbers on the card come from the signed record
and a figure in the prose would not. A missing key, an unreadable article or a
failed call drops the note; the measured numbers are unaffected, and no part of
the signed epoch depends on this.

## History and definition changes

`GET /api/index/history` returns one row per published epoch with `day`, `index`,
`momentum`, `coverageRatio`, `seriesScored`, `seriesExpected`, `definitionId`
and `definitionSha256`. Days signed before definitions were embedded report a
`definitionId` with a `null` digest. The markets page draws one line per run of
identical terms, so a definition change appears as a break rather than a jump:
levels computed under different anchors and formulas are not comparable, and the
chart says so instead of implying a trend across the boundary.

`verify` reports such a day as `legacy` and exits 1: the signature is checked and
valid, but there is nothing in the record to rebuild the number from.

## Verifying a published epoch

```
node src/cli.ts verify --day 2026-11-16
```

The command reads the signed snapshot, checks its payload hash and signature,
rebuilds the day from the sources named in the snapshot under the definition
embedded in it, and compares the headline, every signal index, every entity
score, and the coverage counts. It exits 1 on any difference and prints each one
with the published and recomputed value.

A difference is not automatically a bug: Wikipedia and Hacker News both revise
daily figures after publication, and a rebuild reads today's version. It does
mean the published number can no longer be reproduced from the source as it
stands, which is exactly what a reader checking the index needs to know.

## Checking it works

```
gh run list --workflow=publish.yml --limit 5
gh run view <run-id> --log-failed
gh workflow run publish.yml
```

A healthy run ends with the deploy step matching the live epoch and asset to the
build, and a fresh `snapshots/<day>.json` committed back to `main`. A run that
fails before the deploy leaves the previous snapshot serving, which is correct
but silent, so check the run or ask the index itself:

```
node src/cli.ts health                    # exits 1 unless the latest snapshot is current
curl -s localhost:8080/api/health         # 200 current, 503 missing, unverified or stale
```

One day of lag is healthy, because today's build has not run at the time you ask.
Two days is a miss. Verification outranks freshness: a fresh snapshot that does
not check out is reported as `unverified`, never `ok`.

## Publish lag and anchor age

The perp prices against the newest signed epoch, so how late a publish lands is
now a trading parameter, not only a display annoyance. Measured on 2026-12-07:
the workflow asks for five daily runs (`17 7,10,13,16,19`), and the runs that
actually happened were 2026-12-05 16:25Z, 2026-12-06 00:59Z, 2026-12-07 01:14Z.
Nothing fired at 07:17, 10:17 or 13:17 that day. The newest epoch at 14:43Z was
2026-12-05, which put the newest observation 38.7 hours old.

Age is measured from the end of the epoch day, not from `generatedAt`. An epoch
for day D holds observations up to D+1T00:00Z, and a rerun can refresh
`generatedAt` without adding a single observation. The perp refuses a tick whose
anchor is more than 48 hours past that instant, which tolerates one missed daily
publish (31 hours by the next morning) and pauses new risk after two (55 hours).

A 24 hour bound would pause the market on ordinary mornings at the current
publish rate, including during judging, so 48 is the operational number until
the schedule is reliable. When a publish lands on time, normal age is 7 to 8
hours and 24 becomes safe. The tick records `anchor.day`, `anchor.ageHours` and
`anchor.stale`, so the age is visible rather than inferred.

## The tape watcher

`pulse tape --watch --out data/tape.jsonl` is the only writer of the tick the
perp reads. Two vendor keys change what it can see, and both are optional:

- `TWEXAPI_KEY`, X search. Metered at five credits per post returned, about 700
  credits per basket tick, so a 45 second cadence exhausts a 20,000 credit trial
  in about twenty minutes. Without the key the tape runs on Bluesky and
  Wikipedia edits, and the scorer drops the X weight.
- `SERPAPI_KEY`, Google Trends. One search per entity per day, 250 free calls a
  month, which is about 210 for the basket. Without the key the trends tilt is
  reported `disabled` and the remaining tilts reweight.

The news tape needs no key. Its hourly buckets live in
`index-service/data/news-buckets.jsonl` and the trends readings in
`index-service/data/trends.jsonl`; both survive a restart, so a restart neither
resets a baseline nor spends a search.

## The signing key

`index-service/.keys/index-signer.pem` is the index identity. It is created on
first build, mode `0600`, and ignored by git. It is not a wallet and never holds
funds, but it is the thing markets name as their trusted signer, so losing it
means previously published snapshots can no longer be extended under the same
address.

Custody rules:

- Never commit it, never paste it into an issue, a chat, or a build log.
- Back it up outside this machine before the first market exists on it:
  an encrypted archive of the file plus the public key printed beside it.
  The backup must be usable with no other context, so record the public key and
  the date it was created in the same archive.
- Keep one offline copy. The key is small and static; a password manager entry
  or a hardware token holding the PEM text is enough. Losing the machine with no
  backup means a new signer and every existing market pointing at a dead one.
- Only the publish workflow needs read access. It lives in the
  `INDEX_SIGNER_PEM` repository secret and is written to
  `index-service/.keys/index-signer.pem` inside the job, then discarded with the
  runner. Do not add it to any other workflow, a container image, or a deploy
  bundle.
- On a shared machine its parent directory should be `0700` as well as the file
  being `0600`.

Rotation, if the key is ever compromised:

1. Generate a fresh key by moving the key aside first, then letting the next
   build create one:
   `mv index-service/.keys index-service/.keys.retired-$(date -u +%F)`.
2. Note the new public key from the build output.
3. Markets already created against the old address keep publishing their
   recorded `snapshotSigner` and payload hash, so their resolution stays
   auditable, but no new market may name the old signer.

## Pageview revisions

Wikimedia revises a day's counts after it closes, so rebuilding an old day can
produce a slightly different score than the snapshot already on disk: a rebuild
of 2026-11-08 came back 60.21 where the day's first build recorded 60.2. This is
why a published day is never overwritten and why a scheduled run rebuilds only
missing days. Momentum is derived from the snapshot files on disk, so a day
published before its reference was published carries null momentum, and a
reference that was later revised is still the reference the snapshot names.
Markets settle on the index score, not on momentum, so this cannot change an
outcome.

## Accounts and sign-in

Sign-in is Neon Managed Better Auth on the `production` branch, or a Solana
wallet. A wallet signs a message the wallet function issued, not a transaction;
the function spends the challenge once and returns a 24 hour session token. The
account is `solana:<address>`, and its devnet trading wallet is still the
custodial one the function provisions, so both sign-in paths reach the same
routes.

Allowed origins are configured in Neon for the auth server and in
`PULSE_ALLOWED_ORIGINS` (defaults in `wallet-service/src/config.ts`) for the
wallet function, so a new hostname needs both entries.

Google uses Neon's shared development credentials, which means the consent screen
shows Neon's name rather than the project's. A production deployment needs its own
OAuth client and its own verified origin.

## Failure modes

| Symptom | Meaning | Action |
| --- | --- | --- |
| `epoch <day> already published, leaving it untouched` | rerun of a day that is on disk | nothing; use `--force` only to repair a bad snapshot |
| `HTTP 429` / `HTTP 403` from a source | upstream throttling | the job retries; if a full day is missed, `--catch-up 7` recovers it |
| exit 1 with a source and entity named | a series could not be read | previous snapshot stays published; retry later |
| `nothing to build: every day up to <day> is published` | the job ran and had work already done | nothing |
| no run at the scheduled time | schedules are disabled after 60 days without repository activity, or the workflow was turned off | `gh run list --workflow=publish.yml`, then `gh workflow run publish.yml` |
| `chain broken` | a day commits to a payload that is no longer published | re-sign or remove the day, never deploy past the check |
| `refusing to publish <day>: coverage ... below the 0.5 floor` | a source had not posted that day yet | nothing; the next run fills it, and `--catch-up 7` keeps it in the window |
