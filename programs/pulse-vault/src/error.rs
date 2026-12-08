use anchor_lang::prelude::*;

#[error_code]
pub enum VaultError {
    #[msg("amount must be greater than zero")]
    ZeroAmount,
    #[msg("the free balance does not cover this amount")]
    InsufficientFree,
    #[msg("the locked balance does not cover this amount")]
    InsufficientLocked,
    #[msg("new risk is paused")]
    Paused,
    #[msg("arithmetic overflow or underflow")]
    Math,
    #[msg("the vault balance does not cover credited balances")]
    Insolvent,
    #[msg("token account has the wrong mint")]
    WrongMint,
    #[msg("token account has the wrong owner")]
    WrongOwner,
    #[msg("not the vault token account")]
    WrongVault,
    #[msg("margin still holds a balance")]
    MarginNotEmpty,
    #[msg("the new authority is the current one")]
    AuthorityUnchanged,
    #[msg("no authority change is pending")]
    NoPendingAuthority,
    #[msg("the signer is not the pending authority")]
    WrongPendingAuthority,
    #[msg("this position was already settled")]
    AlreadySettled,
    #[msg("the position receipt belongs to another owner")]
    WrongPositionOwner,
}
