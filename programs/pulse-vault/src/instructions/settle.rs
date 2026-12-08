use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

use crate::constants::{CONFIG_SEED, MARGIN_SEED, POSITION_SEED};
use crate::error::VaultError;
use crate::events::Settled;
use crate::math::{add, sub};
use crate::state::{MarginAccount, PositionLock, VaultConfig};

/// Closes one position's escrow.
///
/// `pnl` is the position's net result in collateral base units, signed. A gain
/// releases the receipt and credits the gain; a loss releases any remainder and
/// consumes at most the receipt's amount. A position can settle once: after
/// that the receipt is marked and a retry fails. That lets the desk retry a
/// transaction after a crash without crediting or charging the same position
/// twice.
#[derive(Accounts)]
#[instruction(key: u64)]
pub struct Settle<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = authority,
    )]
    pub config: Account<'info, VaultConfig>,

    /// CHECK: bound by the margin PDA seed; the address is the only thing read.
    pub owner: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [POSITION_SEED, owner.key().as_ref(), &key.to_le_bytes()],
        bump = position_lock.bump,
    )]
    pub position_lock: Account<'info, PositionLock>,

    #[account(
        mut,
        seeds = [MARGIN_SEED, owner.key().as_ref()],
        bump = margin.bump,
    )]
    pub margin: Account<'info, MarginAccount>,

    #[account(
        mut,
        constraint = vault_token.key() == config.vault_token @ VaultError::WrongVault,
        constraint = vault_token.mint == config.mint @ VaultError::WrongMint,
        constraint = vault_token.owner == config.key() @ VaultError::WrongOwner,
    )]
    pub vault_token: Account<'info, TokenAccount>,
}

pub fn handle_settle(ctx: Context<Settle>, key: u64, pnl: i64) -> Result<()> {
    let (lock_owner, settled, amount) = {
        let lock = &ctx.accounts.position_lock;
        (lock.owner, lock.settled, lock.amount)
    };
    require!(!settled, VaultError::AlreadySettled);
    require!(
        lock_owner == ctx.accounts.margin.owner,
        VaultError::WrongPositionOwner
    );
    require!(amount > 0, VaultError::ZeroAmount);

    let margin = &mut ctx.accounts.margin;
    let config = &mut ctx.accounts.config;
    let released = amount;

    if pnl >= 0 {
        let profit = u64::try_from(pnl).map_err(|_| VaultError::Math)?;
        margin.locked = sub(margin.locked, amount)?;
        margin.free = add(add(margin.free, amount)?, profit)?;
        config.total_credited = add(config.total_credited, profit)?;
        ctx.accounts.vault_token.reload()?;
        config.require_solvent(ctx.accounts.vault_token.amount)?;
    } else {
        let loss = pnl.unsigned_abs().min(amount);
        margin.locked = sub(margin.locked, amount)?;
        margin.free = add(margin.free, sub(amount, loss)?)?;
        config.total_credited = sub(config.total_credited, loss)?;
    }

    let lock = &mut ctx.accounts.position_lock;
    lock.pnl = pnl;
    lock.settled = true;
    lock.amount = 0;

    emit!(Settled {
        owner: margin.owner,
        key,
        amount: released,
        pnl,
        free: margin.free,
        locked: margin.locked,
        total_credited: config.total_credited,
    });
    Ok(())
}
