use anchor_lang::prelude::*;

use crate::constants::CONFIG_SEED;
use crate::error::VaultError;
use crate::events::{AuthorityAccepted, AuthorityProposed, PausedChanged};
use crate::state::VaultConfig;

#[derive(Accounts)]
pub struct AuthorityOnly<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = authority,
    )]
    pub config: Account<'info, VaultConfig>,
}

pub fn handle_pause(ctx: Context<AuthorityOnly>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    emit!(PausedChanged { paused });
    Ok(())
}

/// `next == Pubkey::default()` cancels a pending rotation. A real successor
/// must differ from the current authority, so a typo cannot silently keep the
/// old key in place while pretending a change happened.
pub fn handle_propose_authority(ctx: Context<AuthorityOnly>, next: Pubkey) -> Result<()> {
    let config = &mut ctx.accounts.config;
    require!(next != config.authority, VaultError::AuthorityUnchanged);
    config.pending_authority = next;
    emit!(AuthorityProposed {
        current: config.authority,
        pending: next,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct AcceptAuthority<'info> {
    pub pending: Signer<'info>,

    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, VaultConfig>,
}

pub fn handle_accept_authority(ctx: Context<AcceptAuthority>) -> Result<()> {
    let config = &mut ctx.accounts.config;
    require!(
        config.pending_authority != Pubkey::default(),
        VaultError::NoPendingAuthority
    );
    require!(
        config.pending_authority == ctx.accounts.pending.key(),
        VaultError::WrongPendingAuthority
    );
    let previous = config.authority;
    config.authority = ctx.accounts.pending.key();
    config.pending_authority = Pubkey::default();
    emit!(AuthorityAccepted {
        previous,
        current: config.authority,
    });
    Ok(())
}
