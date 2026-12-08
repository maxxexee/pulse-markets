import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  // Declare your Neon services here
  auth: true,
  functions: {
    /**
     * The custodial devnet wallet for a signed-in Pulse account.
     *
     * The two secrets are read from the deploying environment and never
     * committed. The mint and the resolver are public addresses, pinned here so
     * a deploy cannot silently point the service at another mint or resolver.
     */
    wallet: {
      name: "pulse wallet",
      source: "wallet-service/src/index.ts",
      env: {
        PULSE_WALLET_KEY: { value: process.env.PULSE_WALLET_KEY, required: true },
        PULSE_SPONSOR_KEY: { value: process.env.PULSE_SPONSOR_KEY, required: true },
        // Circle's devnet USDC. Test money, but the same mint a real deploy
        // would use on mainnet, so the code path is the production one.
        PULSE_COLLATERAL_MINT: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
        PULSE_COLLATERAL_DECIMALS: "6",
        PULSE_RESOLVER: "HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP",
        // 0.01 SOL covers fees for thousands of demo transactions and stays
        // inside what the sponsor holds; a wallet that asks for more is a
        // funding transfer the sponsor cannot pay for.
        PULSE_DEMO_LAMPORTS: "10000000",
        // Fees only. New wallets are not gifted collateral; users bring devnet
        // USDC from the Circle faucet, and a mainnet deploy sets this to zero.
        PULSE_DEMO_TOKENS: "0",
        // The perp desk. Without this key the vault is off and every margin
        // route answers 503, so the perp cannot open at all. 64 bytes of
        // base64, the same value the local ops scripts use.
        PULSE_VAULT_AUTHORITY_KEY: {
          value: process.env.PULSE_VAULT_AUTHORITY_KEY,
          required: true,
        },
        // Baked in at deploy time: PULSE_BUILD_COMMIT=$(git rev-parse --short HEAD)
        // npx neon deploy. /health reports it, so a deploy can be proved from
        // outside without a session.
        PULSE_BUILD_COMMIT: process.env.PULSE_BUILD_COMMIT || "unknown",
        PULSE_FAUCET_URL: "https://faucet.circle.com",
        PULSE_MAX_STAKE: "1000000000",
        PULSE_AGENT_STAKE: "5000000",
      },
    },
    /**
     * The live tape, independent of the Mac.
     *
     * The watcher runs in the isolate and writes signed ticks to /tmp; the
     * handler serves /api/tape/latest and /api/tape/history. The signer and
     * the perp anchor snapshot are secrets, and the paths keep the writable
     * state out of the read-only function bundle.
     */
    tape: {
      name: "pulse attention tape",
      source: "index-service/src/function/tape.ts",
      env: {
        PULSE_INDEX_SIGNER_PEM: {
          value: process.env.PULSE_INDEX_SIGNER_PEM,
          required: true,
        },
        PULSE_PERP_ANCHOR_JSON: {
          value: process.env.PULSE_PERP_ANCHOR_JSON,
          required: true,
        },
        PULSE_X_SESSION: { value: process.env.PULSE_X_SESSION, required: false },
        PULSE_SNAPSHOTS_DIR: "/tmp/pulse-tape/snapshots",
        PULSE_KEY_PATH: "/tmp/pulse-tape/index-signer.pem",
        PULSE_X_SESSION_PATH: "/tmp/pulse-tape/x-session.json",
        PULSE_NEWS_PATH: "/tmp/pulse-tape/data/news-buckets.jsonl",
        PULSE_TRENDS_PATH: "/tmp/pulse-tape/data/trends.jsonl",
        PULSE_SOCIAL_PATH: "/tmp/pulse-tape/data/social.jsonl",
        PULSE_X_QUERY_PATH: "/tmp/pulse-tape/data/x-query.json",
        TWEX_KEY: process.env.TWEX_KEY || "",
        MONID_API_KEY: process.env.MONID_API_KEY || "",
        MONID_PROVIDER: process.env.MONID_PROVIDER || "",
        MONID_ENDPOINT: process.env.MONID_ENDPOINT || "",
      },
    },
  },
  // Branch policy: per-branch tuning
  branch: (branch) => {
    if (branch.isDefault) {
      // Default branch: no overrides, uses project defaults
      return {};
    }
    if (!branch.exists) {
      // New non-default branches: auto-expire
      // Run `neon checkout <name>` to create a new branch with these settings
      return { ttl: "7d" };
    }
    // Existing branch: no changes
    return {};
  },
});
