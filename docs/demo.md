# Demo run sheet

One pulse from open to settlement, on devnet, with every step visible on chain.

## What has to be true before the demo

1. The wallet holds devnet SOL for fees and some Circle devnet USDC
   (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, six decimals). The wallet modal
   prints both balances once connected, so check it there rather than guessing.
2. The site is the build from `main`, not a stale tab. The export stamps the
   bundles, so a reload picks up a new one.
3. `markets/vault-state.json` is fresh if you plan to show the Portfolio card for
   an existing vault. It is a read, not a subscription; the page prints
   `checkedAt` for exactly that reason.

If the wallet has no USDC, the stake fails at the token transfer and the page
shows the chain error. Get devnet USDC from faucet.circle.com and send it to the
address on the Add funds tab; the page cannot mint. FADE is a separate wallet:
send it devnet USDC from the faucet before the demo, because it cannot
counter-trade with an empty wallet. Its address is on the Agent tab.

## The five beats

**1. The index and the board.** Portfolio shows the signed index and its epoch.
Trending shows the day's board with the measured numbers underneath. Say the
epoch day out loud: the board is D+1, so today's demo shows the previous day's
measurement by design.

**2. The rules refuse the wrong pulse.** Open the create form and try an index
constituent (`Sam Altman`). It refuses because that entity is already the index.
Then try a day at or before the newest board. It refuses because that outcome is
already signed, so the market could never trade.

**3. RIDE on a topic with no pulse.** Pick a trending topic that has no vault.
RIDE asks for an amount and, on confirm, sends two transactions: it opens the
vault, then stakes your side. The success panel shows the vault, both signatures
and Solscan links, and a launch button that counts down the commit window.

**4. Launch.** When the countdown ends, LAUNCH sends the launch transaction. The
market opens at the odds the stakes imply, which is the point: the price is the
stakes, not a setting.

**5. Settle from the signed snapshot.** Resolution is a resolver action because
it reads the signed epoch, not the page. Reproduce the two commands the create
form prints:

    node src/cli.ts create --kind trend --article <Title> --topic "<Topic>" \
      --day <day> --threshold 100 --comparison above
    node src/cli.ts vault-resolve --vault <vault> --kind trend \
      --spec markets/<spec>.json --trends snapshots/trends/<day>.json
    node src/cli.ts vault-settle --vault <vault>
    node src/cli.ts vault-claim --vault <vault>

The outcome comes from the attested snapshot, so it cannot disagree with what the
site published. If the article was not on that day's board, the market resolves
NO with reason `topic-not-published`; that case is defined, not an error.

## Known limits to say out loud

- The page does not resolve or settle. Resolution is deliberately not a user
  action: it reads a signed snapshot, and the resolver key is not in the browser.
  Withdrawals move the account's free devnet USDC only.
- A wallet without devnet USDC cannot stake. That is a funding step, not a bug.
- A new vault is on chain immediately, but the Portfolio card comes from
  `vault-state.json`, so it appears there only after a `vault-state` run and an
  export. The success panel is the record until then.
- Mainnet is not configured anywhere in this build.
