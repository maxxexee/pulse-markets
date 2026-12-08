/// Singleton config and vault authority.
pub const CONFIG_SEED: &[u8] = b"vault";

/// One margin ledger per owner.
pub const MARGIN_SEED: &[u8] = b"margin";

/// One escrow receipt per open position, keyed by the desk's position id.
pub const POSITION_SEED: &[u8] = b"position";

/// Stored in the config so a future layout change can be detected.
pub const VAULT_VERSION: u8 = 1;
