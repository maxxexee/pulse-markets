/**
 * pulse-vault instructions, encoded against the program's own account layout.
 *
 * The Anchor SDK cannot run in the dashboard bundle, and two encoders drift.
 * The page and the wallet service both call this file. There is no generated
 * IDL, so the account offsets and discriminators below are the contract: change
 * them only with the program, and pin them in test/vault-tx.test.ts.
 *
 * Nothing here signs or sends. Keys and network access stay with the caller.
 */

import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';

export const VAULT_PROGRAM_ID = '7jvFxZZrSctxbJuk8keUmNe8KDiPGGkeS8CpGeR2dChQ';
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

const SEEDS = {
  config: 'vault',
  margin: 'margin',
  position: 'position',
} as const;

/** Anchor's discriminators: sha256("global:<name>") cut to eight bytes. */
const DISCRIMINATOR = {
  initialize: [0xaf, 0xaf, 0x6d, 0x1f, 0x0d, 0x98, 0x9b, 0xed],
  openMargin: [0x7d, 0xc2, 0x90, 0x52, 0x87, 0x22, 0x88, 0x3a],
  deposit: [0xf2, 0x23, 0xc6, 0x89, 0x52, 0xe1, 0xf2, 0xb6],
  withdraw: [0xb7, 0x12, 0x46, 0x9c, 0x94, 0x6d, 0xa1, 0x22],
  lock: [0x15, 0x13, 0xd0, 0x2b, 0xed, 0x3e, 0xff, 0x57],
  settle: [0xaf, 0x2a, 0xb9, 0x57, 0x90, 0x83, 0x66, 0xd4],
  closeMargin: [0xd1, 0xb6, 0xde, 0x13, 0x72, 0xb2, 0x80, 0xe9],
} as const;

const ACCOUNT_DISCRIMINATOR = {
  config: [0x63, 0x56, 0x2b, 0xd8, 0xb8, 0x66, 0x77, 0x4d],
  margin: [0x85, 0xdc, 0xad, 0xd5, 0xb3, 0xd3, 0x2b, 0xee],
  position: [0xa3, 0x89, 0xa6, 0x1b, 0x70, 0x0e, 0xac, 0x76],
} as const;

const CONFIG_SPACE = 8 + 32 + 32 + 32 + 32 + 8 + 1 + 1 + 1;
const MARGIN_SPACE = 8 + 32 + 8 + 8 + 1;
const POSITION_SPACE = 8 + 32 + 8 + 8 + 8 + 1 + 1;

export interface VaultConfigRead {
  readonly authority: string;
  readonly pendingAuthority: string;
  readonly mint: string;
  readonly vaultToken: string;
  readonly totalCredited: bigint;
  readonly paused: boolean;
  readonly bump: number;
  readonly version: number;
}

export interface MarginRead {
  readonly owner: string;
  readonly free: bigint;
  readonly locked: bigint;
  readonly bump: number;
}

export interface PositionLockRead {
  readonly owner: string;
  readonly key: bigint;
  readonly amount: bigint;
  readonly pnl: bigint;
  readonly settled: boolean;
  readonly bump: number;
}

function program(programId: string | PublicKey): PublicKey {
  return typeof programId === 'string' ? new PublicKey(programId) : programId;
}

function pda(seeds: readonly (Buffer | Uint8Array)[], programId: string | PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([...seeds], program(programId))[0];
}

export function vaultConfigAddress(programId: string | PublicKey = VAULT_PROGRAM_ID): PublicKey {
  return pda([Buffer.from(SEEDS.config)], programId);
}

export function marginAddress(
  owner: PublicKey,
  programId: string | PublicKey = VAULT_PROGRAM_ID,
): PublicKey {
  return pda([Buffer.from(SEEDS.margin), owner.toBuffer()], programId);
}

export function positionAddress(
  owner: PublicKey,
  key: bigint,
  programId: string | PublicKey = VAULT_PROGRAM_ID,
): PublicKey {
  return pda([Buffer.from(SEEDS.position), owner.toBuffer(), u64(key)], programId);
}

/**
 * The vault token account is the associated token account of the config PDA.
 * It is derived here so callers do not need an SPL helper or a network read.
 */
export function vaultTokenAddress(
  mint: PublicKey,
  programId: string | PublicKey = VAULT_PROGRAM_ID,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [vaultConfigAddress(programId).toBuffer(), new PublicKey(TOKEN_PROGRAM_ID).toBuffer(), mint.toBuffer()],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
  )[0];
}

export function ownerTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), new PublicKey(TOKEN_PROGRAM_ID).toBuffer(), mint.toBuffer()],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
  )[0];
}

function u64(value: bigint): Buffer {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new Error('u64 out of range');
  }
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value);
  return buffer;
}

function i64(value: bigint): Buffer {
  if (value < -0x8000_0000_0000_0000n || value > 0x7fff_ffff_ffff_ffffn) {
    throw new Error('i64 out of range');
  }
  const buffer = Buffer.alloc(8);
  buffer.writeBigInt64LE(value);
  return buffer;
}

function instruction(
  programId: string | PublicKey,
  discriminator: readonly number[],
  args: readonly Buffer[],
  keys: readonly { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[],
): TransactionInstruction {
  return new TransactionInstruction({
    programId: program(programId),
    keys: keys.map((meta) => ({ ...meta })),
    data: Buffer.concat([Buffer.from(discriminator), ...args]),
  });
}

export function initializeIx(input: {
  readonly payer: PublicKey;
  readonly authority: PublicKey;
  readonly mint: PublicKey;
  readonly programId?: string | PublicKey;
}): TransactionInstruction {
  const programId = input.programId ?? VAULT_PROGRAM_ID;
  return instruction(
    programId,
    DISCRIMINATOR.initialize,
    [],
    [
      { pubkey: input.payer, isSigner: true, isWritable: true },
      { pubkey: input.authority, isSigner: true, isWritable: false },
      { pubkey: vaultConfigAddress(programId), isSigner: false, isWritable: true },
      { pubkey: input.mint, isSigner: false, isWritable: false },
      { pubkey: vaultTokenAddress(input.mint, programId), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_PROGRAM_ID), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  );
}

export function openMarginIx(
  owner: PublicKey,
  programId: string | PublicKey = VAULT_PROGRAM_ID,
): TransactionInstruction {
  return instruction(
    programId,
    DISCRIMINATOR.openMargin,
    [],
    [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: vaultConfigAddress(programId), isSigner: false, isWritable: false },
      { pubkey: marginAddress(owner, programId), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  );
}

export function depositIx(input: {
  readonly owner: PublicKey;
  readonly mint: PublicKey;
  readonly amount: bigint;
  readonly programId?: string | PublicKey;
}): TransactionInstruction {
  const programId = input.programId ?? VAULT_PROGRAM_ID;
  return instruction(
    programId,
    DISCRIMINATOR.deposit,
    [u64(input.amount)],
    [
      { pubkey: input.owner, isSigner: true, isWritable: true },
      { pubkey: vaultConfigAddress(programId), isSigner: false, isWritable: true },
      { pubkey: marginAddress(input.owner, programId), isSigner: false, isWritable: true },
      { pubkey: ownerTokenAddress(input.owner, input.mint), isSigner: false, isWritable: true },
      { pubkey: vaultTokenAddress(input.mint, programId), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_PROGRAM_ID), isSigner: false, isWritable: false },
    ],
  );
}

export function withdrawIx(input: {
  readonly owner: PublicKey;
  readonly mint: PublicKey;
  readonly amount: bigint;
  readonly programId?: string | PublicKey;
}): TransactionInstruction {
  const programId = input.programId ?? VAULT_PROGRAM_ID;
  return instruction(
    programId,
    DISCRIMINATOR.withdraw,
    [u64(input.amount)],
    [
      { pubkey: input.owner, isSigner: true, isWritable: true },
      { pubkey: vaultConfigAddress(programId), isSigner: false, isWritable: true },
      { pubkey: marginAddress(input.owner, programId), isSigner: false, isWritable: true },
      { pubkey: ownerTokenAddress(input.owner, input.mint), isSigner: false, isWritable: true },
      { pubkey: vaultTokenAddress(input.mint, programId), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_PROGRAM_ID), isSigner: false, isWritable: false },
    ],
  );
}

export function lockIx(input: {
  readonly authority: PublicKey;
  readonly owner: PublicKey;
  readonly key: bigint;
  readonly amount: bigint;
  readonly programId?: string | PublicKey;
}): TransactionInstruction {
  const programId = input.programId ?? VAULT_PROGRAM_ID;
  return instruction(
    programId,
    DISCRIMINATOR.lock,
    [u64(input.key), u64(input.amount)],
    [
      { pubkey: input.authority, isSigner: true, isWritable: true },
      { pubkey: vaultConfigAddress(programId), isSigner: false, isWritable: false },
      { pubkey: input.owner, isSigner: false, isWritable: false },
      { pubkey: marginAddress(input.owner, programId), isSigner: false, isWritable: true },
      { pubkey: positionAddress(input.owner, input.key, programId), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  );
}

export function settleIx(input: {
  readonly authority: PublicKey;
  readonly owner: PublicKey;
  readonly key: bigint;
  readonly pnl: bigint;
  readonly mint: PublicKey;
  readonly programId?: string | PublicKey;
}): TransactionInstruction {
  const programId = input.programId ?? VAULT_PROGRAM_ID;
  return instruction(
    programId,
    DISCRIMINATOR.settle,
    [u64(input.key), i64(input.pnl)],
    [
      { pubkey: input.authority, isSigner: true, isWritable: false },
      { pubkey: vaultConfigAddress(programId), isSigner: false, isWritable: true },
      { pubkey: input.owner, isSigner: false, isWritable: false },
      { pubkey: positionAddress(input.owner, input.key, programId), isSigner: false, isWritable: true },
      { pubkey: marginAddress(input.owner, programId), isSigner: false, isWritable: true },
      { pubkey: vaultTokenAddress(input.mint, programId), isSigner: false, isWritable: true },
    ],
  );
}

export function closeMarginIx(
  owner: PublicKey,
  programId: string | PublicKey = VAULT_PROGRAM_ID,
): TransactionInstruction {
  return instruction(
    programId,
    DISCRIMINATOR.closeMargin,
    [],
    [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: marginAddress(owner, programId), isSigner: false, isWritable: true },
    ],
  );
}

function bytes(data: Uint8Array, start: number, length: number): Buffer {
  const slice = Buffer.from(data.subarray(start, start + length));
  if (slice.length !== length) throw new Error('account data is too short');
  return slice;
}

function discriminatorMatches(data: Uint8Array, expected: readonly number[]): boolean {
  if (data.length < 8) return false;
  return expected.every((byte, index) => data[index] === byte);
}

function key(data: Uint8Array, start: number): PublicKey {
  return new PublicKey(bytes(data, start, 32));
}

function byte(data: Uint8Array, offset: number): number {
  const value = data[offset];
  if (value === undefined) throw new Error('account data is too short');
  return value;
}

export function decodeConfig(data: Uint8Array): VaultConfigRead {
  if (!discriminatorMatches(data, ACCOUNT_DISCRIMINATOR.config)) {
    throw new Error('not a vault config account');
  }
  if (data.length < CONFIG_SPACE) throw new Error('vault config data is too short');
  return {
    authority: key(data, 8).toBase58(),
    pendingAuthority: key(data, 40).toBase58(),
    mint: key(data, 72).toBase58(),
    vaultToken: key(data, 104).toBase58(),
    totalCredited: Buffer.from(data.subarray(136, 144)).readBigUInt64LE(),
    paused: byte(data, 144) === 1,
    bump: byte(data, 145),
    version: byte(data, 146),
  };
}

export function decodeMargin(data: Uint8Array): MarginRead {
  if (!discriminatorMatches(data, ACCOUNT_DISCRIMINATOR.margin)) {
    throw new Error('not a margin account');
  }
  if (data.length < MARGIN_SPACE) throw new Error('margin data is too short');
  return {
    owner: key(data, 8).toBase58(),
    free: Buffer.from(data.subarray(40, 48)).readBigUInt64LE(),
    locked: Buffer.from(data.subarray(48, 56)).readBigUInt64LE(),
    bump: byte(data, 56),
  };
}

export function decodePositionLock(data: Uint8Array): PositionLockRead {
  if (!discriminatorMatches(data, ACCOUNT_DISCRIMINATOR.position)) {
    throw new Error('not a position lock');
  }
  if (data.length < POSITION_SPACE) throw new Error('position lock data is too short');
  return {
    owner: key(data, 8).toBase58(),
    key: Buffer.from(data.subarray(40, 48)).readBigUInt64LE(),
    amount: Buffer.from(data.subarray(48, 56)).readBigUInt64LE(),
    pnl: Buffer.from(data.subarray(56, 64)).readBigInt64LE(),
    settled: byte(data, 64) === 1,
    bump: byte(data, 65),
  };
}

/** Test-only access to the layout constants that must track the program. */
export const LAYOUT = {
  configSpace: CONFIG_SPACE,
  marginSpace: MARGIN_SPACE,
  positionSpace: POSITION_SPACE,
} as const;
