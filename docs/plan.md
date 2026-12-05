# Plan and handoff

Living document. It states where the product is, what is proven, what is still
invented, and what happens next. Update it when the state changes rather than
adding a second copy.

Last updated: 2026-12-05.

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

The page builds vault creation, stakes and launch itself: the three
instructions are encoded against the published IDL in
`index-service/src/app/pulse-tx.ts`, because the SDK cannot be bundled for a
browser, and `resolver/test/pulse-tx.test.ts` compares those bytes, the account
list and every PDA against the SDK. A wallet signs them. The page resolves
nothing, settles nothing and moves no funds out. Opening from the page names
`HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP` as the resolver.

### Proven on 2026-12-02: settlement from the signed trend epoch

The step left open below ran on devnet through the same CLI, with a test mint
created for it, `FLPyUfeBk3fviNUYm1GvZXqEZrPap1DMbKpVaZThiznc` (6 decimals,
100.00 held by the wallet):

| Step | Result |
| --- | --- |
| `vault-open` | vault `7H9iVcGmYjSXhkqycUeSbf9ZFmRcmcm6QWKK3hFwiVVF`, 240s stake window, 3600s market, min 20 |
| `vault-bet` yes 5 | `2d6JYu2QKV8WJDGS2kknENWnuuxnBTqHhBjLyd9gGbeNm3RTWtW34YFsd9Zcj9R8mMvLD4G9vV1uy1sqUps7DTjY` |
| `vault-bet` no 20 | `2evgyiuGHKvDVfCG4s88caHYhUwiv8GTz24EtsEojqdSfnHZGchWhNgAwB6hxPMyqfzxwYuGonwmrG9CH1Cx9ke3` |
| `vault-launch` | market `4Wm4oJLZPz14uhum3K3wwQHoeHxpUVtTBSe71uX7SDfu`, opened at 0.20 |
| `vault-resolve` before `end_ts` | refused, `MarketNotExpired` 6003 |
| `vault-resolve --kind trend --spec ... --trends ...` | yes, `4G7L1AcYtoejx58RL9ms8XRPkAWKMQZjasKdJBtMwu3jFp1AmfV1v1n5ZqThJbXydm8MiTj7MhnJZweR1YwAUhPW` |
| `vault-settle` | `4awGrchzV5b1KvfpsGXMHoBJT6Xyk3narVUZEw6URavTvg8mJvPbZKS3uHkvatNMiZSFjMmBrf5xa3FXMF9H66Tp` |
| `vault-claim` | `5n2vxYErHkhfkbHHphRmaHqXSqcyEDwigFExbqgCQDj4LhgmpWyiyQA3EUPiYJfEpLs62upDUM7AcAQcza4fdoJV` |

No `--side` was passed. The terms were
`markets/trend-michael-caine-above-20000-2026-12-01.json`: Michael Caine above
20000 percent momentum on 2026-12-01, pinned to the `discovery-v1` digest and
the signer `BDFyypNLd5eGdxSjtCUGasgjZm1MFU6WBAbpt1c6ncmc`. The outcome was
computed from `index-service/snapshots/trends/2026-12-01.json`, which lists
2,148,566 views over 7 baseline days and a momentum of 29252.6, above 20000.

Before and after read back from the vault: yes 5 against no 20, opened at
0.20, `winningSide` 1, settled, pool 25.00, paid out 25.00. The wallet's
token balance was 100.00 before the stakes, 75.00 while the market ran, and
100.00 after the claim, so the pot paid and the losing 20.00 was kept.

The first `vault-open` in this run went to the default collateral mint
`3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` because
`PULSE_USDC_MINT` was not set. This wallet holds none of that mint, so the
stake failed with insufficient funds. That vault,
`53qgvAda353WMxdkxVa7aKPBmfuyPYUXqirrtMxLFWsH`, holds no stake and cannot
be staked into from this wallet.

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

- No real USDC anywhere. Each devnet run used a test mint created for the
  purpose: `DAmJXCEBFggX9cKkpYTseaLtrsbnecJ8gZoCGGucfKCJ` for the 2026-11-29
  run and `FLPyUfeBk3fviNUYm1GvZXqEZrPap1DMbKpVaZThiznc` for the 2026-12-02
  one. The wallet that owns the 11-29 vault and mint,
  `AQ3T2eBduTxP4efJEJ6dASnFj3REBVyZEKLdT58xCatr`, is not on this machine.
  The current devnet config points at Circle's devnet USDC
  (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`), which is test money;
  no real USDC has been used.
- A market created before its settlement day ends and resolved after it. The
  2026-12-02 run created the terms after 2026-12-01 had closed, because that
  was the only signed trend epoch available. The settlement path is proven;
  that ordering is not.
- A pulse opened from the page and resolved by its named resolver,
  `HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP`. No key for that address is
  in this repo, so that path has not been run end to end.

## Wallet service

A signed-in account gets a devnet wallet without installing anything: the
`wallet` Neon Function provisions a keypair on first view, seals the secret with
AES-256-GCM bound to the account id, and signs creation, stakes and launch
server-side. The page sends `{vault, side, amount}` or `{vault}`; it cannot send
a transaction or a key. CORS is an allow-list, and the Neon Auth JWT is checked
against the branch's JWKS before any row is read.

The 2026-12-02 run through the real handler, store and chain, on devnet:

- two accounts provisioned and funded from the sponsor (0.05 SOL and 50 test
  collateral each),
- pulse `GNobggFdUrBnih7o7rwmbRn7FV3Q73CLqDxXwug5dczo` created, both sides staked
  5, then launch
  `3m18ZBzALBNNHgCZEuE8BQVFZuVL7EKwrZpKUyfxD8f9YAg8j26hepcPnreH4C2iBxA6HrvVYhk3d4UGSViWJsLR`,
  market `8pjYKsEUj7YCTWu4FoiqxLUjw7fZxyz1z2LPLoFeTrLB`, `launched` true,
  `priceBps` 5000.

Deploy with the wallet secrets in the environment:

```
PULSE_WALLET_KEY=<32 random bytes, base64>
PULSE_SPONSOR_KEY=<sponsor secret key, base64>
neon deploy --env .env.local
```

Keep `PULSE_WALLET_KEY` stable: it seals every stored secret, so rotating it
makes the existing wallets unreadable. `neon.ts` declares the function and pins
Circle devnet USDC and the resolver. New wallets are funded with 0.01 SOL for
fees, not collateral; the Add funds tab links to the Circle faucet, and
`/wallet` returns the mint and the faucet URL for the page. The export
writes `PULSE_WALLET_URL` into `dashboard/wallet-config.js`; until that variable
is set, the site publishes without a wallet and says so instead of failing the
index. The JWT check has not been run against a real Neon Auth token: the Neon
CLI is not signed in on this machine, so no function is deployed yet.

## What is still fake or stale

- The dashboard wallet is custodial: a Neon Function holds the key of each
  signed-in account's devnet wallet and signs creation, stakes, launch and a
  withdrawal to an address the account names. The page only sends intents. The
  wallet holds devnet USDC only, which is test money.
- Vaults in `markets/vault-state.json` were opened against the old test mint
  (`FLPyUfeBk3fviNUYm1GvZXqEZrPap1DMbKpVaZThiznc`). The stake route now refuses
  them because the config names USDC; open new vaults for the demo. The old
  ones are still readable.
- Mainnet has not been run. The pm-AMM program is executable at the same
  address on mainnet (checked 2026-12-05), but no mainnet transaction exists,
  and the resolver and sponsor keys hold nothing there.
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
2. ~~Prove `vault-resolve --spec --trends` on devnet.~~ Done 2026-12-02, see
   the run above: one vault, one day, no `--side`.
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
