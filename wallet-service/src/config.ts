import { PublicKey } from '@solana/web3.js';

/**
 * Settings the function needs before it can sign anything.
 *
 * The mint and the resolver have no defaults: a silent fallback would point new
 * wallets at a mint nobody funds or a resolver nobody holds. Both are required.
 */
export interface WalletConfig {
  readonly rpcUrl: string;
  readonly programId: PublicKey;
  readonly collateralMint: PublicKey;
  readonly collateralDecimals: number;
  readonly resolver: PublicKey;
  /** Lamports sent to a new wallet so it can pay for its first transactions. */
  readonly demoLamports: bigint;
  /** Collateral base units sent to a new wallet for the demo. */
  readonly demoTokenBaseUnits: bigint;
  /** Largest single stake accepted, in collateral base units. */
  readonly maxStakeBaseUnits: bigint;
  /** What the contrarian agent risks on each counter-trade, in base units. */
  readonly agentStakeBaseUnits: bigint;
  readonly allowedOrigins: readonly string[];
}

const DEFAULT_RPC_URL = 'https://api.devnet.solana.com';
const DEFAULT_PROGRAM_ID = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
// The site answers on the custom domain; the built-in host stays listed so a
// browser still on the old address can sign up until its DNS catches up.
const DEFAULT_ALLOWED_ORIGINS = [
  'https://pulsemarkets.tech',
  'https://pulse-markets.brimble.app',
];
const DEFAULT_DEMO_LAMPORTS = 50_000_000n;
const DEFAULT_DEMO_TOKENS = 50_000_000n;
const DEFAULT_MAX_STAKE = 1_000_000_000n;
const DEFAULT_AGENT_STAKE = 5_000_000n;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value === '') {
    throw new ConfigError(`${name} is required`);
  }
  return value;
}

function key(env: NodeJS.ProcessEnv, name: string): PublicKey {
  try {
    return new PublicKey(required(env, name));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${name} is not a Solana address`);
  }
}

function bigintFrom(env: NodeJS.ProcessEnv, name: string, fallback: bigint): bigint {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a whole number`);
  return BigInt(raw);
}

function decimalsFrom(env: NodeJS.ProcessEnv): number {
  const raw = env.PULSE_COLLATERAL_DECIMALS?.trim();
  if (raw === undefined || raw === '') return 6;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 18) {
    throw new ConfigError('PULSE_COLLATERAL_DECIMALS must be 0 to 18');
  }
  return value;
}

export function configFromEnv(env: NodeJS.ProcessEnv): WalletConfig {
  const origins = env.PULSE_ALLOWED_ORIGINS?.trim();
  return {
    rpcUrl: env.PULSE_RPC_URL?.trim() || DEFAULT_RPC_URL,
    programId: new PublicKey(env.PULSE_PM_AMM_PROGRAM?.trim() || DEFAULT_PROGRAM_ID),
    collateralMint: key(env, 'PULSE_COLLATERAL_MINT'),
    collateralDecimals: decimalsFrom(env),
    resolver: key(env, 'PULSE_RESOLVER'),
    demoLamports: bigintFrom(env, 'PULSE_DEMO_LAMPORTS', DEFAULT_DEMO_LAMPORTS),
    demoTokenBaseUnits: bigintFrom(env, 'PULSE_DEMO_TOKENS', DEFAULT_DEMO_TOKENS),
    maxStakeBaseUnits: bigintFrom(env, 'PULSE_MAX_STAKE', DEFAULT_MAX_STAKE),
    agentStakeBaseUnits: bigintFrom(env, 'PULSE_AGENT_STAKE', DEFAULT_AGENT_STAKE),
    allowedOrigins:
      origins === undefined || origins === ''
        ? DEFAULT_ALLOWED_ORIGINS
        : origins.split(',').map((origin) => origin.trim()).filter((origin) => origin !== ''),
  };
}
