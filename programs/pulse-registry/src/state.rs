use anchor_lang::prelude::*;

use crate::constants::{DAY_LEN, HASH_LEN, MAX_URI_LEN, SIGNATURE_LEN};

/// The program's publisher and the tip of the anchored chain.
///
/// `latest_digest` is the only link the next day can commit to, so the program
/// enforces the same ordering rule that `verify-chain` checks offchain.
#[account]
#[derive(InitSpace)]
pub struct Registry {
    pub publisher: Pubkey,
    pub latest_day: Option<[u8; DAY_LEN]>,
    pub latest_digest: Option<[u8; HASH_LEN]>,
}

/// One signed daily epoch, reduced to the fields a verifier needs.
///
/// The canonical JSON stays at `uri`; this account is the immutable commitment
/// to it. `signer` is kept per record so a publisher rotation does not rewrite
/// who signed an earlier day.
#[account]
#[derive(InitSpace)]
pub struct DayRecord {
    pub day: [u8; DAY_LEN],
    pub payload_sha256: [u8; HASH_LEN],
    pub prev_digest: Option<[u8; HASH_LEN]>,
    pub signature: [u8; SIGNATURE_LEN],
    pub signer: Pubkey,
    #[max_len(MAX_URI_LEN)]
    pub uri: String,
    pub slot: u64,
}
