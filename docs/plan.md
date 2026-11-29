# Plan and handoff

Living document. It states where the product is, what is proven, what is still
invented, and what happens next. Update it when the state changes rather than
adding a second copy.

Last updated: 2026-11-30.

## What the product is

An attention index is published and signed every day. Users take a position on
whether a topic's momentum will close above or below a bar. Settlement is the
signed epoch, not an opinion.

It is not a perpetual and not a classic yes/no ticket. It is a stake pool with a
live market on top: the crowd's stakes set the opening price, and winners are
paid `pot * stake / winning stake total`. A binary ticket caps the win at
`1 / entry price`, so a trend that keeps running stops being tradeable. The pot
does not have that ceiling, and it cannot promise more than it holds.

## What is proven

Verified on devnet on 2026-11-29, end to end, through `resolver/src/cli.ts`:

| Step | Result |
| --- | --- |
| `vault-open` | vault `7q1FnvySyY1mDGQQD2Kpqx2YwS6MtVaNEhxTWqiKHKx` |
| `vault-bet` yes 5 | `5XYmpj7UtuM1sGTVsq5NWDrDLgdK5PMxrXRMEdLFeKLUnoxN6XS6RUPyjTxgk553PJ6vPmYcgBvPC5GCLgqquLm6` |
| `vault-bet` no 20 | `W3oCs6YX6hVwaB8zXpwzrzYcacgDTy7XwtaUsRFk2qTTmz48tkzbMzAs2dfWe3ZQL6mUtN2Sh6QJ2qKPMGsEhuP` |
| `vault-launch` | market `gZBGKW1pf42xXSqEGZKQVbGWkAtNTJw2P6oAxHpzKbY`, opened at 0.20 |
| `vault-resolve` yes | `cizKvK56DFVkVzTeFkHFXo6LvYGtMJvx66kR7mFK6gH4CkkQ8qi5hTJLe13fDRBumkEEhbbyM7nT3KtuUx9esev` |
| `vault-settle` | `2YCSQQAFu4JJYPgpgcBKuUMdHubBYC6d3oM1CmA1pdmxGWcaqUZQeBSENLqbb7cJU8L8hGbuVa5v4GWeGR15MDoJ` |
| `vault-claim` yes | `2H9CeZt7CacACN4DhuUZ8RbAnWkgocZ6xPyAdm3Kqdk353W2xJ4wYwWPo7Mpi28GdDdRzKUN9xWBZ7ZtEEECwBjX` |
| `vault-claim` no | `vMccgtUJG3GUD2MpLfeGiSTf7fqLJfxavHEmqqHoNr3pszLRgL6T7X1jEtq7yKdRFvemb7ezWMsWS3HTF3ar9Lc` |

The 5 stake was paid 25 from a 25 pot. The 20 stake was paid 0. Balances before
and after confirm both, so the payout formula is measured, not assumed.

The opening price was 0.20 because the stakes split 5 to 20. Nothing set that
price by hand.

## Program limits found the hard way

All three come from the deployed pm-AMM program, not from this repo:

- Stake window: 60 seconds to 7 days (`InvalidCommitDuration`, 6034).
- Market: creation accepts 5 minutes to 30 days (`InvalidMarketDuration`, 6035),
  but `launch_bet_vault` rejects anything under an hour (`InvalidDuration`, 6012).
- Resolution only after the market's `end_ts` (`MarketNotExpired`, 6003).

Consequence for scheduling: the stake window has to close about an hour before
the epoch day ends, or the payout lands after the day it settles.

A vault that stakes past `minTotal` but cannot launch keeps those stakes until
its void grace expires. The adapter now refuses such windows before building a
transaction, but any vault already in that state is stuck for the grace period.

## Not proven

- `vault-resolve --spec ... --trends ...` settles from the signed snapshot and
  reuses the same decision as `resolve`. It typechecks and the decision function
  is covered by tests, but it has not been run against a chain. The devnet run
  used `--side yes`.
- No real USDC anywhere. The devnet run used a test mint created for the purpose,
  `DAmJXCEBFggX9cKkpYTseaLtrsbnecJ8gZoCGGucfKCJ`, because the published devnet
  mUSDC mint's authority is not ours.
- The dashboard does not touch any of this yet.

## What is still fake or stale

- `app/dashboard/index.html` invents PnL with `(Math.random() - 0.47) * stake * 0.004`
  every 3 seconds and quotes a payout of `100 / score`. Both must go.
- `app/dashboard/pulse-data.js` on disk trails the published snapshots. It is
  generated; regenerate rather than hand-edit.
- Local regenerated snapshot files can disagree with the published chain for the
  same day (seen on 2026-11-22 through 2026-11-28). The published files are
  canonical because `prevDigest` chains them. Do not overwrite published days
  with a local re-run; the chain breaks.
- `index-service/snapshots` has no published file for 2026-11-20. The chain skips
  that day and 2026-11-21 links to 2026-11-19.
- A leftover devnet test vault from the fast-loop attempt holds 5 yes and 20 no
  and can never launch. Test tokens only, refundable after its 7 day grace.

## Next steps, in order

1. Wire the dashboard to real vaults. Read the vault and market PDAs over RPC for
   pot, sides, opening price and mark. Replace the random PnL with the live
   position, and show why a position is or is not tradeable yet.
2. Prove `vault-resolve --spec --trends` on devnet. One vault, one day, no
   `--side`. This is the only step in the loop not yet observed.
3. Put the rungs in. Three markets per topic per day at 100, 250 and 500 percent,
   each its own vault. Without rungs, a saturated top market is dead for the rest
   of the day.
4. Handle the two resolution trust gaps before real money: an independent
   challenge window or a multisig resolver. pm-AMM resolution is an admin action
   with no dispute path, and this design makes that explicit rather than hidden.
5. Empty-pool policy. Below `minTotal` a vault does not launch. The UI must show
   that as "no market yet" and never as a bet.

## Rules that already bind this work

- No attribution of any kind in commits, code comments or docs.
- Never name the reference site this product was compared against.
- Devnet only. Nothing in the repo handles real funds.
