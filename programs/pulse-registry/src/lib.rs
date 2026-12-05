//! Onchain registry for PULSE's signed daily trend epochs.
//!
//! The program stores a commitment per day and advances a single chain tip, so
//! an anchored day cannot be replaced or reordered by the publisher.

pub mod constants;
pub mod error;
pub mod instructions;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("7KFSESroBqWMJrC3rAkCeoGCBwxWWsUSjDtxEywWPHCf");

#[program]
pub mod pulse_registry {
    use super::*;

    /// Creates the registry and pins the key that may anchor days.
    pub fn initialize(ctx: Context<Initialize>, publisher: Pubkey) -> Result<()> {
        crate::instructions::initialize::handle_initialize(ctx, publisher)
    }

    /// Writes one day and advances the registry tip in the same transaction.
    pub fn anchor_day(
        ctx: Context<AnchorDay>,
        day: [u8; DAY_LEN],
        payload_sha256: [u8; HASH_LEN],
        prev_digest: Option<[u8; HASH_LEN]>,
        signature: [u8; SIGNATURE_LEN],
        uri: String,
    ) -> Result<()> {
        crate::instructions::anchor_day::handle_anchor_day(
            ctx,
            day,
            payload_sha256,
            prev_digest,
            signature,
            uri,
        )
    }
}
