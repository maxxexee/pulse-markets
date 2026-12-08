use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::{CONFIG_SEED, MARGIN_SEED};
use crate::error::VaultError;
use crate::events::{Deposited, HouseFunded, Withdrawn};
use crate::math::{add, sub};
use crate::state::{MarginAccount, VaultConfig};

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, VaultConfig>,

    #[account(
        mut,
        seeds = [MARGIN_SEED, owner.key().as_ref()],
        bump = margin.bump,
    )]
    pub margin: Account<'info, MarginAccount>,

    #[account(
        mut,
        constraint = owner_token.owner == owner.key() @ VaultError::WrongOwner,
        constraint = owner_token.mint == config.mint @ VaultError::WrongMint,
    )]
    pub owner_token: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = vault_token.key() == config.vault_token @ VaultError::WrongVault,
        constraint = vault_token.mint == config.mint @ VaultError::WrongMint,
        constraint = vault_token.owner == config.key() @ VaultError::WrongOwner,
    )]
    pub vault_token: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

pub fn handle_deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    require!(amount > 0, VaultError::ZeroAmount);
    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.owner_token.to_account_info(),
                to: ctx.accounts.vault_token.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        amount,
    )?;
    let margin = &mut ctx.accounts.margin;
    margin.free = add(margin.free, amount)?;
    let config = &mut ctx.accounts.config;
    config.total_credited = add(config.total_credited, amount)?;
    ctx.accounts.vault_token.reload()?;
    config.require_solvent(ctx.accounts.vault_token.amount)?;
    emit!(Deposited {
        owner: margin.owner,
        amount,
        free: margin.free,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, VaultConfig>,

    #[account(
        mut,
        seeds = [MARGIN_SEED, owner.key().as_ref()],
        bump = margin.bump,
    )]
    pub margin: Account<'info, MarginAccount>,

    #[account(
        mut,
        constraint = owner_token.owner == owner.key() @ VaultError::WrongOwner,
        constraint = owner_token.mint == config.mint @ VaultError::WrongMint,
    )]
    pub owner_token: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = vault_token.key() == config.vault_token @ VaultError::WrongVault,
        constraint = vault_token.mint == config.mint @ VaultError::WrongMint,
        constraint = vault_token.owner == config.key() @ VaultError::WrongOwner,
    )]
    pub vault_token: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

pub fn handle_withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
    require!(amount > 0, VaultError::ZeroAmount);
    let margin = &mut ctx.accounts.margin;
    require!(margin.free >= amount, VaultError::InsufficientFree);
    margin.free = sub(margin.free, amount)?;
    let config = &mut ctx.accounts.config;
    config.total_credited = sub(config.total_credited, amount)?;

    let bump = config.bump;
    let seeds: &[&[u8]] = &[CONFIG_SEED, &[bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.vault_token.to_account_info(),
                to: ctx.accounts.owner_token.to_account_info(),
                authority: config.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    ctx.accounts.vault_token.reload()?;
    config.require_solvent(ctx.accounts.vault_token.amount)?;
    emit!(Withdrawn {
        owner: margin.owner,
        amount,
        free: margin.free,
    });
    Ok(())
}

/// Anyone may top up house equity. The donation is not credited to a margin
/// account, so it can only be paid out later through a bounded profit settle.
#[derive(Accounts)]
pub struct Donate<'info> {
    #[account(mut)]
    pub donor: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, VaultConfig>,

    #[account(
        mut,
        constraint = donor_token.owner == donor.key() @ VaultError::WrongOwner,
        constraint = donor_token.mint == config.mint @ VaultError::WrongMint,
    )]
    pub donor_token: Account<'info, TokenAccount>,

    #[account(
        mut,
        constraint = vault_token.key() == config.vault_token @ VaultError::WrongVault,
        constraint = vault_token.mint == config.mint @ VaultError::WrongMint,
        constraint = vault_token.owner == config.key() @ VaultError::WrongOwner,
    )]
    pub vault_token: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

pub fn handle_donate(ctx: Context<Donate>, amount: u64) -> Result<()> {
    require!(amount > 0, VaultError::ZeroAmount);
    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.donor_token.to_account_info(),
                to: ctx.accounts.vault_token.to_account_info(),
                authority: ctx.accounts.donor.to_account_info(),
            },
        ),
        amount,
    )?;
    emit!(HouseFunded {
        donor: ctx.accounts.donor.key(),
        amount,
    });
    Ok(())
}
