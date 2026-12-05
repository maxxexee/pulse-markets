import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, configFromEnv } from '../src/config.ts';

const BASE = {
  PULSE_COLLATERAL_MINT: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  PULSE_RESOLVER: 'HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP',
};

test('a devnet deploy may grant demo collateral', () => {
  const config = configFromEnv({
    ...BASE,
    PULSE_RPC_URL: 'https://api.devnet.solana.com',
    PULSE_DEMO_TOKENS: '10000000',
    PULSE_FAUCET_URL: ' https://faucet.circle.com ',
  });
  assert.equal(config.demoTokenBaseUnits, 10_000_000n);
  assert.equal(config.faucetUrl, 'https://faucet.circle.com');
});

test('a mainnet deploy cannot link a devnet faucet', () => {
  assert.throws(
    () =>
      configFromEnv({
        ...BASE,
        PULSE_RPC_URL: 'https://api.mainnet-beta.solana.com',
        PULSE_FAUCET_URL: 'https://faucet.circle.com',
      }),
    ConfigError,
  );
});

test('a mainnet deploy cannot grant demo funds', () => {
  assert.throws(
    () =>
      configFromEnv({
        ...BASE,
        PULSE_RPC_URL: 'https://api.mainnet-beta.solana.com',
        PULSE_DEMO_TOKENS: '1',
      }),
    ConfigError,
  );
});

test('a mainnet deploy with no grant loads with no faucet', () => {
  const config = configFromEnv({
    ...BASE,
    PULSE_RPC_URL: 'https://api.mainnet-beta.solana.com',
  });
  assert.equal(config.demoTokenBaseUnits, 0n);
  assert.equal(config.demoLamports, 0n);
  assert.equal(config.faucetUrl, null);
});
