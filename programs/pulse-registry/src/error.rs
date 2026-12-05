use anchor_lang::prelude::*;

#[error_code]
pub enum RegistryError {
    #[msg("only the registry publisher may anchor a day")]
    Unauthorized,
    #[msg("day must be YYYY-MM-DD")]
    InvalidDay,
    #[msg("day must be later than the registry latest day")]
    DayNotAfterLatest,
    #[msg("prev digest does not match the registry latest digest")]
    ChainMismatch,
    #[msg("uri is longer than 200 bytes")]
    UriTooLong,
}
