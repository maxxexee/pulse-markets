# pulse-vault

USDC custody for the PULSE attention perp. The program owns one token account
and one margin ledger per trader. It does not price, size, liquidate or compute
funding. The wallet service does those from signed tape ticks and calls this
program with the result.

## Trust boundary

The desk authority can:

- lock part of a trader's free balance as margin for one position
- settle a position at a signed PnL, releasing the margin and consuming a loss
  no larger than that position's receipt
- credit a profit, never more than the vault holds above all credited balances
- pause new locks

The desk authority cannot:

- move a trader's free balance, or any vault funds, to any account except the
  owner's own token account through `withdraw`
- lock more than the trader has free
- lock or settle the same position twice
- settle a loss larger than the position's receipt
- credit a profit the vault cannot cover

A trader can always withdraw their free balance, including while the vault is
paused. Locked margin can only be released or lost; it is never transferred out
on a lock or settle instruction.

## Solvency invariant

`total_credited` is the sum of every margin account's `free + locked`. The
vault token balance must stay at or above it. House equity is the difference.
The check runs after deposits, withdrawals and profit credits. Losses lower the
liability without moving tokens, so they increase house equity.

This is a delegated custody model, not a trustless perp. The desk decides PnL.
The program makes the custody rules auditable and prevents the most dangerous
failure: an operator moving user funds out of the vault, or crediting money
that does not exist.

## Instructions

| Instruction | Signer | Effect |
|---|---|---|
| `initialize` | payer, authority | creates config and the vault token account |
| `open_margin` | owner | creates the owner's margin ledger |
| `deposit` | owner | USDC to vault, credits free balance |
| `withdraw` | owner | free balance back to the owner, allowed while paused |
| `lock(key, amount)` | authority | free to locked under a receipt, blocked while paused |
| `settle(key, pnl)` | authority | release the receipt, consume a loss or credit a gain |
| `donate` | anyone | tops up house equity without crediting a trader |
| `close_margin` | owner | returns rent when free and locked are zero |
| `pause` / `unpause` | authority | stops new locks only |
| `propose_authority` | authority | starts a two-step key rotation |
| `accept_authority` | pending | completes the rotation |

## Integration seam

The wallet service should, in one transaction per action:

1. `open_margin` once, then `deposit` when the trader funds margin
2. insert the position row in `pending` state, then `lock(position_id, collateral)`
3. on close, `settle(position_id, net_pnl)` where net_pnl is the signed result
   after fees and funding. A positive value releases the collateral and credits
   the gain; a negative value consumes at most the collateral.
4. withdrawals are always the trader's own transaction

`lock` and `settle` are idempotent per position id: a receipt can be created
once and settled once. A crash between the chain call and the database write is
recovered by reading the receipt, not by guessing from aggregate balances.

That wiring is in `wallet-service/src/vault.ts` and is off unless
`PULSE_VAULT_AUTHORITY_KEY` is set. Positions, the mark and funding stay in
Postgres; the vault holds the money. The result passed to `settle` is computed by
the service, so the desk remains trusted for PnL. Deriving it on chain from a
verified publisher tick is the next program, not a change to this one.
