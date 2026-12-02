# Plan and handoff

Living document. It states where the product is, what is proven, what is still
invented, and what happens next. Update it when the state changes rather than
adding a second copy.

Last updated: 2026-12-02.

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

That same vault is what the dashboard now shows. `resolver vault-state` reads the
registered vaults over RPC, writes `markets/vault-state.json`, and the export
carries it to the page as `window.PULSE_VAULTS`. The read comes back 5 yes / 20
no, opened at 0.20, settled yes, 25.00 pool, which is the run above. The file
keeps a `checkedAt` because a page that shows a chain number has to say when it
looked.

The dashboard renders those rows as they are: pot, both sides, opening odds, and
a phase with the sentence that explains it (staking, no market yet, launch
pending, trading, resolving, settled, voided). The live mark is not shown and is
not invented: pm-AMM stores reserves, not a price, and inverting its curve on the
page would put an approximation where a measured figure belongs.

The page has no create flow. Opening a pulse is `resolver vault-open`, which
signs with a keypair, and the dashboard only reads the result. A browser button
cannot do that without a wallet and the program client, so the fabricated create
flow was removed instead of faked.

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
- The dashboard reads vault state but sends no transaction.

## What is still fake or stale

- The wallet modal has no wallet. The deposit pane no longer prints an address
  (it used to print an invented one under "Send only SOL to this address"), and
  withdrawal is disabled. The balance header shows staked total, not a balance.
- `markets/vault-state.json` is a read, not a subscription. It is only as fresh
  as the last `resolver vault-state` run, and the page prints `checkedAt` for
  that reason. Nothing refreshes it on a schedule yet.
- `app/dashboard/pulse-data.js` on disk trails the published snapshots until the
  next export. It is generated; regenerate rather than hand-edit.
- The local launchd publisher signed 2026-11-29 with different bytes than the
  CI build, and the merge that kept both left 2026-11-30 committing to a payload
  that was no longer published. The 2026-11-30 trend epoch was re-signed against
  the published 11-29 payload on 2026-12-02 and the local job was removed.
  `.github/workflows/publish.yml` is the only builder now.
- A leftover devnet test vault from the fast-loop attempt holds 5 yes and 20 no
  and can never launch. Test tokens only, refundable after its 7 day grace.

## Next steps, in order

1. ~~Wire the dashboard to real vaults.~~ Done for the rows: `resolver vault-state`
   reads pot, sides, opening odds and phase from the vault account. Still missing
   the live mark (deliberate: pm-AMM stores reserves, not a price) and any
   refresh schedule for `vault-state.json`.
2. Prove `vault-resolve --spec --trends` on devnet. One vault, one day, no
   `--side`. This is the only step in the loop not yet observed.
3. Put the rungs in. Three markets per topic per day at 100, 250 and 500 percent,
   each its own vault. Without rungs, a saturated top market is dead for the rest
   of the day.
4. Handle the two resolution trust gaps before real money: an independent
   challenge window or a multisig resolver. pm-AMM resolution is an admin action
   with no dispute path, and this design makes that explicit rather than hidden.

## Rules that already bind this work

- No attribution of any kind in commits, code comments or docs.
- Never name the reference site this product was compared against.
- Devnet only. Nothing in the repo handles real funds.
