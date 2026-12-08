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

-- Attention perps. Margin is an internal demo balance, separate from the
-- custodial devnet wallet. The market row holds the global skew and is locked
-- in the same transaction as every fill. Keep in step with src/store.ts.

CREATE TABLE IF NOT EXISTS pulse_perp_accounts (
  user_id text PRIMARY KEY,
  balance numeric(20, 6) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pulse_perp_markets (
  entity_id text PRIMARY KEY,
  skew numeric(20, 8) NOT NULL DEFAULT 0,
  -- Cumulative funding rate. A position owes the change since it opened.
  funding_index numeric(24, 12) NOT NULL DEFAULT 0,
  funding_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pulse_perp_positions (
  id bigserial PRIMARY KEY,
  user_id text NOT NULL,
  entity_id text NOT NULL,
  side text NOT NULL CHECK (side IN ('long', 'short')),
  size numeric(20, 8) NOT NULL,
  entry_price numeric(20, 8) NOT NULL,
  collateral numeric(20, 6) NOT NULL,
  leverage numeric(10, 4) NOT NULL,
  open_fee numeric(20, 6) NOT NULL DEFAULT 0,
  funding_paid numeric(20, 6) NOT NULL DEFAULT 0,
  -- The market's funding index when this position opened.
  funding_index numeric(24, 12) NOT NULL DEFAULT 0,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  exit_price numeric(20, 8),
  realized numeric(20, 6),
  close_fee numeric(20, 6)
);

CREATE INDEX IF NOT EXISTS pulse_perp_positions_open
  ON pulse_perp_positions (user_id, opened_at DESC) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS pulse_perp_fills (
  id bigserial PRIMARY KEY,
  position_id bigint NOT NULL,
  user_id text NOT NULL,
  entity_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('open', 'close', 'liquidation')),
  side text NOT NULL,
  size numeric(20, 8) NOT NULL,
  price numeric(20, 8) NOT NULL,
  fee numeric(20, 6) NOT NULL,
  funding numeric(20, 6) NOT NULL DEFAULT 0,
  net numeric(20, 6) NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pulse_perp_fills_by_user
  ON pulse_perp_fills (user_id, at DESC);
