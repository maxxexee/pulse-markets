use anchor_lang::prelude::*;

use crate::constants::{CONFIG_SEED, MARGIN_SEED, POSITION_SEED};
use crate::error::VaultError;
use crate::events::Locked;
use crate::math::{add, sub};
use crate::state::{MarginAccount, PositionLock, VaultConfig};

#[derive(Accounts)]
pub struct OpenMargin<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, VaultConfig>,

    #[account(
        init,
        payer = owner,
        space = MarginAccount::SPACE,
        seeds = [MARGIN_SEED, owner.key().as_ref()],
        bump,
    )]
    pub margin: Account<'info, MarginAccount>,

    pub system_program: Program<'info, System>,
}

pub fn handle_open_margin(ctx: Context<OpenMargin>) -> Result<()> {
    let margin = &mut ctx.accounts.margin;
    margin.owner = ctx.accounts.owner.key();
    margin.free = 0;
    margin.locked = 0;
    margin.bump = ctx.bumps.margin;
    Ok(())
}

/// Locks margin for one position.
///
/// `key` is the desk's position id and is part of the receipt PDA. Anchor's
/// `init` refuses a key that already has a receipt, so a retried lock can never
/// escrow the same position twice. The owner does not sign: the desk moves
/// margin on the trader's behalf, and the PDA seed binds the receipt to the
/// owner address the caller names.
#[derive(Accounts)]
#[instruction(key: u64)]
pub struct Lock<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = authority,
    )]
    pub config: Account<'info, VaultConfig>,

    /// CHECK: bound by the margin PDA seed; the address is the only thing read.
    pub owner: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [MARGIN_SEED, owner.key().as_ref()],
        bump = margin.bump,
    )]
    pub margin: Account<'info, MarginAccount>,

    #[account(
        init,
        payer = authority,
        space = PositionLock::SPACE,
        seeds = [POSITION_SEED, owner.key().as_ref(), &key.to_le_bytes()],
        bump,
    )]
    pub position_lock: Account<'info, PositionLock>,

    pub system_program: Program<'info, System>,
}

pub fn handle_lock(ctx: Context<Lock>, key: u64, amount: u64) -> Result<()> {
    require!(!ctx.accounts.config.paused, VaultError::Paused);
    require!(amount > 0, VaultError::ZeroAmount);
    let margin = &mut ctx.accounts.margin;
    require!(margin.free >= amount, VaultError::InsufficientFree);
    margin.free = sub(margin.free, amount)?;
    margin.locked = add(margin.locked, amount)?;

    let lock = &mut ctx.accounts.position_lock;
    lock.owner = margin.owner;
    lock.key = key;
    lock.amount = amount;
    lock.pnl = 0;
    lock.settled = false;
    lock.bump = ctx.bumps.position_lock;

    emit!(Locked {
        owner: margin.owner,
        key,
        amount,
        locked: margin.locked,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CloseMargin<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        mut,
        close = owner,
        seeds = [MARGIN_SEED, owner.key().as_ref()],
        bump = margin.bump,
    )]
    pub margin: Account<'info, MarginAccount>,
}

pub fn handle_close_margin(ctx: Context<CloseMargin>) -> Result<()> {
    let margin = &ctx.accounts.margin;
    require!(
        margin.free == 0 && margin.locked == 0,
        VaultError::MarginNotEmpty
    );
    Ok(())
}
