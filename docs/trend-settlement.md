# Trend market settlement

A trend market asks one question: did topic T appear on PULSE for day D, and did
it clear a momentum bar. This document is the contract an operator implements. It
is deliberately small, because a settlement source that needs a meeting to
integrate is not a settlement source.

Index markets settle from a signed snapshot under `docs/resolution-rules.md`. This
document covers the trend record, which is a separate artifact with its own
signer, its own digest and its own thresholds.

## Artifacts

| Path | What it is |
| --- | --- |
| `api/trend-epoch/<day>` | The signed document for one day. This is the evidence. |
| `api/trend-epoch/latest` | The newest signed document. |
| `api/trend-epoch/chain` | Every published day, its payload hash, the hash it commits to, and the onchain account when the registry is configured. |
| `api/methodology` | Thresholds in force, definition digest, changelog hash. |
| `api/methodology-changelog` | Dated rule changes. |
| `api/trend-rejections/<day>` | Topics measured and dropped by a threshold, with numbers. |
| `api/trend-coverage` | Every topic with an attested day, so markets can be chosen from the inventory. |

Nothing here is computed per request. These are files, published daily by
`.github/workflows/publish.yml`, and the same bytes serve from the local server
and from the file host.

## Fields a market must pin

| Field | Meaning |
| --- | --- |
| `definitionId` | `discovery-v1`. |
| `definitionSha256` | Digest of the method and settings. A market that omits it is settling under "whatever the rules were that day". |
| `signer` | Base58 Ed25519 key. Currently `BDFyypNLd5eGdxSjtCUGasgjZm1MFU6WBAbpt1c6ncmc`. |
| `epochDay` | UTC day being settled. |
| `topic` | The article name, e.g. `Manni_L._Perez`. Match on `article`, not on the displayed label: labels change with the title. |
| `threshold` | The bar, in published momentum percent. `comparison` is `above` or `below`. |

## Settlement, in order

1. Read `api/trend-epoch/<epochDay>`. It must parse and contain `trends` and
   `attestation`; anything else is a rejection, not a crash.
2. Recompute the payload hash from `trends` with canonical JSON: keys sorted
   recursively, no insignificant whitespace, UTF-8. It must equal
   `attestation.payloadSha256`. Verify the Ed25519 signature over the same bytes
   against `attestation.publicKey`, and require that key to equal the market's
   `signer`.
3. Require `trends.definitionId` and `trends.definitionSha256` to equal the
   market's pins, and `trends.epochDay` to equal the market's day.
4. Check the chain: `api/trend-epoch/chain` must list `epochDay`, and the day must
   carry a `prevDigest` that matches its predecessor's `payloadSha256`. A day that
   is present but unchained is evidence of a number and not of a date.
5. Resolve YES when `trends.entries` contains an entry with the market's
   `article` and the `comparison` holds strictly: `momentum > threshold` for
   `above`, `momentum < threshold` for `below`. An exact tie resolves NO, the same
   tie policy the index markets use. Resolve NO when the article is absent from
   `entries`.
6. Record the payload hash, the signer, the momentum, the outcome and the time.
   The payload hash is what a dispute cites.

The onchain registry is the independent anchor for step 4. For a day to be
fully auditable, the Solana account at `[b"day", epochDay]` under
`7KFSESroBqWMJrC3rAkCeoGCBwxWWsUSjDtxEywWPHCf` must carry the same payload
hash, prev digest and signature. The resolver currently reads the signed epoch
and does not fetch the account; wiring that check is the next trust-minimization
step, not a claim this document makes today.

An epoch for the day that does not exist yet is not a NO. Wait, or void the
market by its own terms. Resolving NO because a file is missing rewards whoever
noticed first.

## Reading a NO

Two NOs are not the same, and the record says which one happened:

- The topic is in `api/trend-rejections/<day>` with a `reason`. It was measured and
  failed a named bar: `views-below-floor`, `too-few-baseline-days`,
  `baseline-below-floor`, `momentum-below-floor`, or `no-views`.
- The topic appears nowhere. It was not a candidate that day: not in the top 24 by
  views, or excluded as a list or roundup page. There is nothing to measure.
- The topic cleared every threshold and was cut by the six-topic cap. The cap is
  applied after the rules, so the topic is in neither the entries nor
  `api/trend-rejections/<day>`. It still resolves NO, because settlement reads
  `entries`.

The ledger starts on 2026-11-19. Days before it have the file with an empty
`rejected` list, which is a gap in the record and not a day where nothing failed.

## Choosing markets

`api/trend-coverage` lists each topic with the days it appeared, its momentum on
each of them, and that day's payload hash. A topic that appeared once on a thin
margin is a bad first market. One that appears on most days has a rule behind it
that already survived the thresholds.

## Integration recipe

```js
const base = 'https://maxxexee.github.io/pulse-markets';
const [epoch, chain] = await Promise.all([
  fetch(`${base}/api/trend-epoch/2026-11-18`).then((r) => r.json()),
  fetch(`${base}/api/trend-epoch/chain`).then((r) => r.json()),
]);

const day = chain.days.find((entry) => entry.day === epoch.trends.epochDay);
if (!day || day.payloadSha256 !== epoch.attestation.payloadSha256) {
  throw new Error('this day is not in the published chain');
}

const entry = epoch.trends.entries.find((item) => item.article === 'Manni_L._Perez');
const comparison = market.comparison === 'above'
  ? entry && entry.momentum > market.threshold
  : entry && entry.momentum < market.threshold;
const outcome = comparison ? 'yes' : 'no';
```

Signature verification uses the same canonical JSON as the publisher, which is
`canonicalJson` in `packages/index-core/src/snapshot.ts`. Import it; reimplementing
it is how two implementations drift.

## What this contract does not promise

- That the sources will not revise. A source can revise a figure after the day is
  signed. The published epoch does not move, which is the point; the index
  `verify` command reports the disagreement separately.
- That a topic will be found. Discovery covers the top of the daily ranking plus
  resolved X trends. A topic nobody looked up on Wikipedia that day has no signal
  here, and no amount of methodology changes that.

## Settlement on chain

A trend market is settled through a pm-AMM bet vault. Stakes decide the opening
price, the epoch decides the winner, and the pot pays itself.

```bash
node src/cli.ts vault-open --name "PULSE GTA VI above 300 on 2026-12-01" \
  --commit-secs 3600 --market-secs 86400 --min-total 20 --lp-bps 5000
node src/cli.ts vault-bet --vault <betVault> --side yes --amount 5
node src/cli.ts vault-launch --vault <betVault>
node src/cli.ts vault-resolve --vault <betVault> --kind trend \
  --spec market.json --trends snapshots/trends/2026-12-01.json
node src/cli.ts vault-settle --vault <betVault>
node src/cli.ts vault-claim --vault <betVault>
```

`yes` is riding the trend, `no` is fading it. Each side pays
`pot * stake / winning stake total`, so a side holding a small, cheap share of the
pot is paid at a long multiple and the pot is never paid out twice. Winning and
losing both pay out of the same frozen pot, which is why the index being below
what a winner hoped for is a small payout and never a shortfall.

`vault-resolve` with `--spec` and `--trends` settles from the signed snapshot and
uses the same decision as `resolve`, so the chain outcome and the record cannot
drift apart.

Window bounds the deployed program enforces, checked before a transaction is
built: stake window 1 minute to 7 days, market 1 hour to 30 days. The market floor
is the launch one. `initialize_bet_vault` accepts 5 minutes, but
`launch_bet_vault` then rejects anything under an hour, and a vault that cannot
launch locks every stake until its void grace expires.

Verified on devnet, 2026-11-29: stakes 5 yes and 20 no launched at 0.20, resolved
yes, and the 5 stake claimed 25 of the 25 pot while the 20 stake claimed nothing.
