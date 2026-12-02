-- Custodial devnet wallets, one per Neon Auth account.
--
-- The key is sealed with AES-256-GCM before insert and bound to user_id as
-- associated data, so a row moved to another account fails to open. Only the
-- address is unique across rows; one account gets one wallet.

CREATE TABLE IF NOT EXISTS pulse_wallets (
  user_id text PRIMARY KEY,
  address text NOT NULL UNIQUE,
  secret_ciphertext bytea NOT NULL,
  secret_iv bytea NOT NULL,
  secret_tag bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  funding_started_at timestamptz,
  funded_at timestamptz
);
