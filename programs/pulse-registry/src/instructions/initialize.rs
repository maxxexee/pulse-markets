use anchor_lang::prelude::*;

use crate::{constants::REGISTRY_SEED, state::Registry};

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + Registry::INIT_SPACE,
        seeds = [REGISTRY_SEED],
        bump
    )]
    pub registry: Account<'info, Registry>,
    pub system_program: Program<'info, System>,
}

/// Creates the registry once and pins the key that may anchor days.
///
/// The deployer initializes immediately after deploying. Leaving a deployed
/// program uninitialized would let the first caller choose the publisher.
pub fn handle_initialize(ctx: Context<Initialize>, publisher: Pubkey) -> Result<()> {
    let registry = &mut ctx.accounts.registry;
    registry.publisher = publisher;
    registry.latest_day = None;
    registry.latest_digest = None;
    Ok(())
}
