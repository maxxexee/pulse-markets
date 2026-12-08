use anchor_lang::prelude::*;

use crate::error::VaultError;

/// One vault per deployment.
///
/// `total_credited` is the sum of every margin account's free and locked
/// balances. The token account must always hold at least that much, so the
/// operator can never credit a profit it does not have. House equity is the
/// difference between the token balance and this number.
#[account]
pub struct VaultConfig {
    pub authority: Pubkey,
    pub pending_authority: Pubkey,
    pub mint: Pubkey,
    pub vault_token: Pubkey,
    pub total_credited: u64,
    pub paused: bool,
    pub bump: u8,
    pub version: u8,
}

impl VaultConfig {
    /// Discriminator plus every field, in account order.
    pub const SPACE: usize = 8 + 32 + 32 + 32 + 32 + 8 + 1 + 1 + 1;

    /// The solvency invariant. Call after any credit, and after a transfer.
    pub fn require_solvent(&self, vault_amount: u64) -> Result<()> {
        require!(vault_amount >= self.total_credited, VaultError::Insolvent);
        Ok(())
    }
}

/// The on-chain record of one trader's USDC.
///
/// `free` can always be withdrawn by the owner, even while paused. `locked`
/// is margin behind an open position; the desk may only release it or consume
/// it as a loss, never move it to another account.
#[account]
pub struct MarginAccount {
    pub owner: Pubkey,
    pub free: u64,
    pub locked: u64,
    pub bump: u8,
}

impl MarginAccount {
    /// Discriminator plus owner, free, locked and bump.
    pub const SPACE: usize = 8 + 32 + 8 + 8 + 1;
}

/// The escrow receipt for one open position.
///
/// The desk cannot lock or settle the same position twice: `lock` initialises
/// this account and fails if it exists, and `settle` marks it settled. That is
/// what makes a crash between the chain call and the database write safe to
/// retry. `amount` is the margin this position owns inside `MarginAccount`'s
/// aggregate `locked` balance.
#[account]
pub struct PositionLock {
    pub owner: Pubkey,
    pub key: u64,
    pub amount: u64,
    /// The signed net result written at settlement. A retry reads it rather
    /// than recomputing a result at a later price.
    pub pnl: i64,
    pub settled: bool,
    pub bump: u8,
}

impl PositionLock {
    /// Discriminator plus owner, key, amount, pnl, settled and bump.
    pub const SPACE: usize = 8 + 32 + 8 + 8 + 8 + 1 + 1;
}
