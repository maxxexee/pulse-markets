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

-- Filled trades, written after the transaction confirms. A vault stores only
-- side totals, so this is the row that lets a pulse show its buyers and their
-- transactions. The signature is unique because a retried record is the same
-- trade, not a second one. Keep this in step with ensureSchema in src/store.ts.

CREATE TABLE IF NOT EXISTS pulse_stakes (
  id bigserial PRIMARY KEY,
  vault text NOT NULL,
  address text NOT NULL,
  role text NOT NULL CHECK (role IN ('trader', 'agent')),
  side text NOT NULL CHECK (side IN ('yes', 'no')),
  amount_base bigint NOT NULL,
  decimals smallint NOT NULL,
  signature text NOT NULL UNIQUE,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pulse_stakes_by_vault
  ON pulse_stakes (vault, created_at DESC);

-- Wallet login challenges, single use. A row is written when the service issues
-- the message and deleted when its signature is redeemed, so a captured
-- signature cannot sign in a second time. Pruned by expires_at.

CREATE TABLE IF NOT EXISTS pulse_login_nonces (
  nonce text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
