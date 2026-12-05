/// Seed for the single registry account.
pub const REGISTRY_SEED: &[u8] = b"registry";

/// Seed prefix for one account per UTC day.
pub const DAY_SEED: &[u8] = b"day";

/// Days are stored as YYYY-MM-DD bytes, which sort lexicographically.
pub const DAY_LEN: usize = 10;

/// Byte length of a SHA-256 digest.
pub const HASH_LEN: usize = 32;

/// Byte length of an Ed25519 signature.
pub const SIGNATURE_LEN: usize = 64;

/// Keeps a day record below the account size that is cheap to rent.
pub const MAX_URI_LEN: usize = 200;
