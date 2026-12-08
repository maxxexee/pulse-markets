use anchor_lang::prelude::*;

#[event]
pub struct Deposited {
    pub owner: Pubkey,
    pub amount: u64,
    pub free: u64,
}

#[event]
pub struct Withdrawn {
    pub owner: Pubkey,
    pub amount: u64,
    pub free: u64,
}

#[event]
pub struct Locked {
    pub owner: Pubkey,
    pub key: u64,
    pub amount: u64,
    pub locked: u64,
}

/// One position left escrow. `pnl` is signed: positive credits free margin,
/// negative consumes at most the receipt amount as a loss.
#[event]
pub struct Settled {
    pub owner: Pubkey,
    pub key: u64,
    pub amount: u64,
    pub pnl: i64,
    pub free: u64,
    pub locked: u64,
    pub total_credited: u64,
}

#[event]
pub struct HouseFunded {
    pub donor: Pubkey,
    pub amount: u64,
}

#[event]
pub struct PausedChanged {
    pub paused: bool,
}

#[event]
pub struct AuthorityProposed {
    pub current: Pubkey,
    pub pending: Pubkey,
}

#[event]
pub struct AuthorityAccepted {
    pub previous: Pubkey,
    pub current: Pubkey,
}
