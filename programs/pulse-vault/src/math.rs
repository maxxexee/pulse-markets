use anchor_lang::prelude::*;

use crate::error::VaultError;

/// Addition where overflow is a typed refusal, never a wrap.
pub fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or_else(|| error!(VaultError::Math))
}

/// Subtraction where a shortfall is a typed refusal, never a wrap.
pub fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or_else(|| error!(VaultError::Math))
}
