//! USDC custody for the PULSE attention perp.
//!
//! The program owns one vault token account and one margin ledger per trader.
//! It does not price, size, liquidate or compute funding; the desk does that
//! from signed tape ticks and calls `lock`, `release` and `settle_*` with the
//! results. The program enforces the custody rules that make that delegation
//! survivable:
//!
//! - a trader can always withdraw their free balance, even while paused
//! - a position locks once, under a receipt the desk cannot reuse
//! - a locked balance can only be released back or consumed as a loss it covers
//! - a profit credit fails unless the vault actually holds the money
//! - no instruction can send vault funds to anyone except the owner's token
//!   account on withdraw
//!
//! See `programs/pulse-vault/README.md` for the trust boundary.

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("7jvFxZZrSctxbJuk8keUmNe8KDiPGGkeS8CpGeR2dChQ");

#[program]
pub mod pulse_vault {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        instructions::initialize::handle_initialize(ctx)
    }

    pub fn open_margin(ctx: Context<OpenMargin>) -> Result<()> {
        instructions::margin::handle_open_margin(ctx)
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        instructions::funding::handle_deposit(ctx, amount)
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        instructions::funding::handle_withdraw(ctx, amount)
    }

    pub fn donate(ctx: Context<Donate>, amount: u64) -> Result<()> {
        instructions::funding::handle_donate(ctx, amount)
    }

    /// Escrow margin for one position. The key is the desk's position id.
    pub fn lock(ctx: Context<Lock>, key: u64, amount: u64) -> Result<()> {
        instructions::margin::handle_lock(ctx, key, amount)
    }

    /// Close one position's escrow. Positive pnl credits, negative consumes.
    pub fn settle(ctx: Context<Settle>, key: u64, pnl: i64) -> Result<()> {
        instructions::settle::handle_settle(ctx, key, pnl)
    }

    /// Close an empty ledger and return its rent to the owner.
    pub fn close_margin(ctx: Context<CloseMargin>) -> Result<()> {
        instructions::margin::handle_close_margin(ctx)
    }

    /// Stop new locks. Withdrawals and releases stay open.
    pub fn pause(ctx: Context<AuthorityOnly>) -> Result<()> {
        instructions::admin::handle_pause(ctx, true)
    }

    /// Allow new locks again.
    pub fn unpause(ctx: Context<AuthorityOnly>) -> Result<()> {
        instructions::admin::handle_pause(ctx, false)
    }

    /// Start a two-step authority rotation. `Pubkey::default()` cancels it.
    pub fn propose_authority(ctx: Context<AuthorityOnly>, next: Pubkey) -> Result<()> {
        instructions::admin::handle_propose_authority(ctx, next)
    }

    /// Complete a rotation. Only the pending authority can call this.
    pub fn accept_authority(ctx: Context<AcceptAuthority>) -> Result<()> {
        instructions::admin::handle_accept_authority(ctx)
    }
}
