import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey, type Connection } from '@solana/web3.js';
import { betVaultPda } from '@pulse/pm-amm-tx';
import { ChainActionError, SolanaChain } from '../src/chain.ts';
import type { WalletConfig } from '../src/config.ts';

const PROGRAM_ID = new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
const MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const CONFIG: WalletConfig = {
  rpcUrl: 'http://localhost',
  programId: PROGRAM_ID,
  collateralMint: MINT,
  collateralDecimals: 6,
  resolver: new PublicKey('HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP'),
  demoLamports: 20_000_000n,
  demoTokenBaseUnits: 0n,
  faucetUrl: null,
  maxStakeBaseUnits: 1_000_000_000n,
  agentStakeBaseUnits: 5_000_000n,
  allowedOrigins: ['https://app.test'],
};
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N';
const VAULT = betVaultPda(42n, PROGRAM_ID);
const SIGNATURE = '5'.repeat(87);

/**
 * A connection stand-in. The wait always ends in expiry here, because that is
 * the case the handler used to turn into a four-minute raw error.
 */
function connection(stats: { status: unknown }): Connection {
  return {
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => SIGNATURE,
    confirmTransaction: async () => {
      throw new Error('blockhash expired');
    },
    getSignatureStatus: async () => ({ context: { slot: 1 }, value: stats.status }),
  } as unknown as Connection;
}

function chain(stats: { status: unknown }): SolanaChain {
  return new SolanaChain(CONFIG, Keypair.generate(), connection(stats));
}

test('an expired wait that never landed is one plain sentence', async () => {
  const wallet = Keypair.generate();
  await assert.rejects(
    chain({ status: null }).stake(wallet, VAULT, 'yes', 5_000_000n),
    (error: unknown) => {
      assert.ok(error instanceof ChainActionError);
      assert.equal(error.message, 'devnet dropped this before it landed; nothing changed, so try again');
      return true;
    },
  );
});

test('a send that landed while the wait expired counts as sent', async () => {
  const landed = { slot: 1, confirmations: 3, err: null, confirmationStatus: 'confirmed' };
  assert.equal(
    await chain({ status: landed }).stake(Keypair.generate(), VAULT, 'no', 5_000_000n),
    SIGNATURE,
  );
});

test('a send the program refused is one plain sentence', async () => {
  const refused = {
    slot: 1,
    confirmations: 3,
    err: { InstructionError: [0, { Custom: 6004 }] },
    confirmationStatus: 'confirmed',
  };
  await assert.rejects(
    chain({ status: refused }).stake(Keypair.generate(), VAULT, 'yes', 5_000_000n),
    (error: unknown) => {
      assert.ok(error instanceof ChainActionError);
      assert.equal(error.message, 'the pulse program refused this; nothing changed');
      return true;
    },
  );
});
