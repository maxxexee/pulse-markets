use anchor_lang::prelude::*;

use crate::{
    constants::{DAY_LEN, DAY_SEED, HASH_LEN, MAX_URI_LEN, REGISTRY_SEED, SIGNATURE_LEN},
    error::RegistryError,
    state::{DayRecord, Registry},
};

#[derive(Accounts)]
#[instruction(day: [u8; DAY_LEN])]
pub struct AnchorDay<'info> {
    #[account(mut)]
    pub publisher: Signer<'info>,
    #[account(mut, seeds = [REGISTRY_SEED], bump)]
    pub registry: Account<'info, Registry>,
    #[account(
        init,
        payer = publisher,
        space = 8 + DayRecord::INIT_SPACE,
        seeds = [DAY_SEED, day.as_ref()],
        bump
    )]
    pub record: Account<'info, DayRecord>,
    pub system_program: Program<'info, System>,
}

/// Writes one day and advances the registry tip in the same transaction.
///
/// The publisher's transaction signature authenticates the write. The stored
/// Ed25519 signature is the attestation over the canonical JSON, which is
/// checked offchain against the bytes at `uri`.
pub fn handle_anchor_day(
    ctx: Context<AnchorDay>,
    day: [u8; DAY_LEN],
    payload_sha256: [u8; HASH_LEN],
    prev_digest: Option<[u8; HASH_LEN]>,
    signature: [u8; SIGNATURE_LEN],
    uri: String,
) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.registry.publisher,
        ctx.accounts.publisher.key(),
        RegistryError::Unauthorized
    );
    require!(is_day(&day), RegistryError::InvalidDay);
    require!(uri.len() <= MAX_URI_LEN, RegistryError::UriTooLong);
    require!(
        prev_digest == ctx.accounts.registry.latest_digest,
        RegistryError::ChainMismatch
    );
    if let Some(latest) = ctx.accounts.registry.latest_day {
        require!(day > latest, RegistryError::DayNotAfterLatest);
    }

    let record = &mut ctx.accounts.record;
    record.day = day;
    record.payload_sha256 = payload_sha256;
    record.prev_digest = prev_digest;
    record.signature = signature;
    record.signer = ctx.accounts.publisher.key();
    record.uri = uri;
    record.slot = Clock::get()?.slot;

    let registry = &mut ctx.accounts.registry;
    registry.latest_day = Some(day);
    registry.latest_digest = Some(payload_sha256);
    Ok(())
}

fn is_day(day: &[u8; DAY_LEN]) -> bool {
    day.iter().enumerate().all(|(index, byte)| {
        if index == 4 || index == 7 {
            *byte == b'-'
        } else {
            byte.is_ascii_digit()
        }
    })
}
