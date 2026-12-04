/**
 * pm-AMM bet vault instructions, encoded against the published IDL.
 *
 * The Anchor SDK cannot run in a page: its encoder needs Buffer and Node
 * builtins, and bundling it for the browser produces instructions the program
 * rejects. The server could use the SDK, but then two encoders would exist and
 * drift. Both callers share this file instead. `resolver/test/pulse-tx.test.ts`
 * builds the same instructions through the SDK and asserts the bytes, the
 * account list and every PDA, so this cannot drift from the program silently.
 *
 * Nothing here signs or sends. Keys and network access stay with the caller.
 */

import {
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';

export const PROGRAM_ID = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
/** The program stores the vault name in a fixed 64 byte field. */
export const MAX_NAME_BYTES = 64;

const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const METAPLEX_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');

const SEEDS = {
  betVault: 'bet_vault',
  betPosition: 'bet_position',
  market: 'market',
  yesMint: 'yes_mint',
  noMint: 'no_mint',
  vault: 'vault',
  lp: 'lp',
  metadata: 'metadata',
} as const;

/** Anchor's discriminators: sha256("global:<name>") cut to eight bytes. */
const DISCRIMINATOR = {
  initializeBetVault: [0x32, 0xef, 0x85, 0x37, 0xc5, 0xb1, 0x0d, 0xce],
  betCommit: [0xeb, 0xac, 0x3f, 0x55, 0xe1, 0x0d, 0x94, 0x2a],
  launchBetVault: [0x39, 0x44, 0xf7, 0xa3, 0x16, 0xa5, 0x3c, 0xc8],
} as const;

export type Side = 'yes' | 'no';

export interface OpenPulseInput {
  readonly name: string;
  readonly commitSecs: number;
  readonly marketSecs: number;
  /** Stake floor in whole collateral units, the program's `min_total`. */
  readonly minTotal: number;
  readonly lpBps?: number;
  readonly vaultId?: bigint;
  /** Defaults to the wallet: whoever opens the vault resolves it. */
  readonly resolver?: string;
}

export interface VaultRead {
  readonly vault: string;
  readonly authority: string;
  readonly resolver: string;
  readonly name: string;
  readonly collateralMint: string;
  readonly commitEndTs: number;
  readonly marketEndTs: number;
  readonly yesTotal: string;
  readonly noTotal: string;
  readonly minTotal: string;
  readonly commitCount: number;
  readonly launched: boolean;
  readonly priceBps: number;
  readonly market: string;
  readonly settled: boolean;
  readonly winningSide: number;
  readonly payoutPool: string;
  readonly paidOut: string;
  readonly refunding: boolean;
  readonly voided: boolean;
}

/* Encoding. Borsh little endian, no padding, exactly as the IDL declares it. */

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

function i64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(Math.trunc(value)), true);
  return out;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

function u16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, true);
  return out;
}

function borshString(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  return concat([u32(bytes.length), bytes]);
}

function seed(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Anchors a base unit amount to the mint's decimals without float rounding. */
export function toBaseUnits(amount: number, decimals = 6): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('amount must be greater than zero');
  const [whole, fraction = ''] = amount.toFixed(decimals).split('.');
  const padded = fraction.padEnd(decimals, '0').slice(0, decimals);
  return BigInt(`${whole}${padded}`);
}

/** A u48 id, the width the program uses for vault and market ids. */
export function randomId(): bigint {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

/* Addresses. */

export function betVaultPda(vaultId: bigint, programId: PublicKey = new PublicKey(PROGRAM_ID)): PublicKey {
  return PublicKey.findProgramAddressSync([seed(SEEDS.betVault), u64(vaultId)], programId)[0];
}

export function betPositionPda(
  vault: PublicKey,
  owner: PublicKey,
  programId: PublicKey = new PublicKey(PROGRAM_ID),
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [seed(SEEDS.betPosition), vault.toBytes(), owner.toBytes()],
    programId,
  )[0];
}

export function marketPda(marketId: bigint, programId: PublicKey = new PublicKey(PROGRAM_ID)): PublicKey {
  return PublicKey.findProgramAddressSync([seed(SEEDS.market), u64(marketId)], programId)[0];
}

export function yesMintPda(market: PublicKey, programId: PublicKey = new PublicKey(PROGRAM_ID)): PublicKey {
  return PublicKey.findProgramAddressSync([seed(SEEDS.yesMint), market.toBytes()], programId)[0];
}

export function noMintPda(market: PublicKey, programId: PublicKey = new PublicKey(PROGRAM_ID)): PublicKey {
  return PublicKey.findProgramAddressSync([seed(SEEDS.noMint), market.toBytes()], programId)[0];
}

export function marketVaultPda(market: PublicKey, programId: PublicKey = new PublicKey(PROGRAM_ID)): PublicKey {
  return PublicKey.findProgramAddressSync([seed(SEEDS.vault), market.toBytes()], programId)[0];
}

export function lpPositionPda(
  market: PublicKey,
  owner: PublicKey,
  programId: PublicKey = new PublicKey(PROGRAM_ID),
): PublicKey {
  return PublicKey.findProgramAddressSync([seed(SEEDS.lp), market.toBytes(), owner.toBytes()], programId)[0];
}

export function metadataPda(mint: PublicKey, programId: PublicKey = METAPLEX_PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync(
    [seed(SEEDS.metadata), programId.toBytes(), mint.toBytes()],
    programId,
  )[0];
}

/** The token account the program owns on the vault's behalf. */
export function vaultCollateralAta(mint: PublicKey, vault: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [vault.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

/** The wallet's own token account; the bet pulls collateral from it. */
export function userCollateralAta(mint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

/* Instructions. The account lists are the program's, in its order. */

export function createBetVaultIx(
  payer: PublicKey,
  input: OpenPulseInput,
  collateralMint: PublicKey,
  programId: PublicKey = new PublicKey(PROGRAM_ID),
): { instruction: TransactionInstruction; vault: PublicKey; vaultId: bigint } {
  if (new TextEncoder().encode(input.name).length > MAX_NAME_BYTES) {
    throw new Error(`vault name must be at most ${MAX_NAME_BYTES} bytes`);
  }
  if (input.name.trim().length === 0) throw new Error('vault name is empty');
  const vaultId = input.vaultId ?? randomId();
  const vault = betVaultPda(vaultId, programId);
  const resolver = input.resolver === undefined ? new Uint8Array(32) : new PublicKey(input.resolver).toBytes();
  const data = concat([
    new Uint8Array(DISCRIMINATOR.initializeBetVault),
    u64(vaultId),
    borshString(input.name),
    i64(input.commitSecs),
    i64(input.marketSecs),
    u64(toBaseUnits(input.minTotal)),
    u16(input.lpBps ?? 5000),
    resolver,
    u32(0),
    i64(0),
  ]);
  const keys = [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: collateralMint, isSigner: false, isWritable: false },
    { pubkey: vaultCollateralAta(collateralMint, vault), isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  return {
    instruction: new TransactionInstruction({ programId, keys, data: data as unknown as Buffer }),
    vault,
    vaultId,
  };
}

export function betCommitIx(
  signer: PublicKey,
  vault: PublicKey,
  side: Side,
  amount: bigint,
  collateralMint: PublicKey,
  programId: PublicKey = new PublicKey(PROGRAM_ID),
): TransactionInstruction {
  if (amount <= 0n) throw new Error('stake must be greater than zero');
  if (side !== 'yes' && side !== 'no') throw new Error('side must be yes or no');
  const data = concat([
    new Uint8Array(DISCRIMINATOR.betCommit),
    new Uint8Array([side === 'yes' ? 0 : 1]),
    u64(amount),
  ]);
  const keys = [
    { pubkey: signer, isSigner: true, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: vaultCollateralAta(collateralMint, vault), isSigner: false, isWritable: true },
    { pubkey: userCollateralAta(collateralMint, signer), isSigner: false, isWritable: true },
    { pubkey: betPositionPda(vault, signer, programId), isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId, keys, data: data as unknown as Buffer });
}

export function launchBetVaultIx(
  payer: PublicKey,
  vault: PublicKey,
  marketId: bigint,
  collateralMint: PublicKey,
  programId: PublicKey = new PublicKey(PROGRAM_ID),
  metaplexProgramId: PublicKey = METAPLEX_PROGRAM_ID,
): TransactionInstruction {
  const market = marketPda(marketId, programId);
  const yesMint = yesMintPda(market, programId);
  const noMint = noMintPda(market, programId);
  const data = concat([new Uint8Array(DISCRIMINATOR.launchBetVault), u64(marketId)]);
  const keys = [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: market, isSigner: false, isWritable: true },
    { pubkey: collateralMint, isSigner: false, isWritable: false },
    { pubkey: yesMint, isSigner: false, isWritable: true },
    { pubkey: noMint, isSigner: false, isWritable: true },
    { pubkey: marketVaultPda(market, programId), isSigner: false, isWritable: true },
    { pubkey: vaultCollateralAta(collateralMint, vault), isSigner: false, isWritable: true },
    { pubkey: lpPositionPda(market, vault, programId), isSigner: false, isWritable: true },
    { pubkey: metadataPda(yesMint, metaplexProgramId), isSigner: false, isWritable: true },
    { pubkey: metadataPda(noMint, metaplexProgramId), isSigner: false, isWritable: true },
    { pubkey: metaplexProgramId, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId, keys, data: data as unknown as Buffer });
}

/* Reads. The vault account is decoded at the offsets the IDL fixes. */

const BET_VAULT_DISCRIMINATOR = [103, 78, 21, 234, 18, 250, 230, 209];

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

export type SwapDirection =
  | 'usdcToYes'
  | 'usdcToNo'
  | 'yesToUsdc'
  | 'noToUsdc'
  | 'yesToNo'
  | 'noToYes';

/** The protocol's fee account; 50 percent of every swap fee lands here. */
export const PROTOCOL_DAO = '4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph';

/** The on-chain enum order, fixed by the program. */
const SWAP_DIRECTION_INDEX: Record<SwapDirection, number> = {
  usdcToYes: 0,
  usdcToNo: 1,
  yesToUsdc: 2,
  noToUsdc: 3,
  yesToNo: 4,
  noToYes: 5,
};

const SWAP_DISCRIMINATOR = [248, 198, 158, 145, 225, 117, 135, 200];

export interface SwapInput {
  readonly market: PublicKey;
  readonly direction: SwapDirection;
  /** Amount in, in base units of the input token. */
  readonly amountIn: bigint;
  /** Floor on the output, in base units. Zero accepts any fill. */
  readonly minOutput: bigint;
  readonly collateralMint: PublicKey;
  /** The market's authority, which receives half of the swap fee. */
  readonly creatorAuthority: PublicKey;
  readonly programId?: PublicKey;
  readonly dao?: PublicKey;
}

/**
 * Buys or sells YES or NO against a live market.
 *
 * The user's token accounts are the plain associated accounts, and the creator
 * account is omitted when the swapper is the creator: the program rejects the
 * duplicate otherwise. Only the fee account is fixed.
 */
export function swapIx(signer: PublicKey, input: SwapInput): TransactionInstruction {
  if (input.amountIn <= 0n) throw new Error('swap amount must be greater than zero');
  if (input.minOutput < 0n) throw new Error('minimum output cannot be negative');
  const programId = input.programId ?? new PublicKey(PROGRAM_ID);
  const dao = input.dao ?? new PublicKey(PROTOCOL_DAO);
  const yesMint = yesMintPda(input.market, programId);
  const noMint = noMintPda(input.market, programId);
  const data = concat([
    new Uint8Array(SWAP_DISCRIMINATOR),
    new Uint8Array([SWAP_DIRECTION_INDEX[input.direction]]),
    u64(input.amountIn),
    u64(input.minOutput),
  ]);
  const keys = [
    { pubkey: signer, isSigner: true, isWritable: true },
    { pubkey: input.market, isSigner: false, isWritable: true },
    { pubkey: input.collateralMint, isSigner: false, isWritable: false },
    { pubkey: yesMint, isSigner: false, isWritable: true },
    { pubkey: noMint, isSigner: false, isWritable: true },
    { pubkey: marketVaultPda(input.market, programId), isSigner: false, isWritable: true },
    { pubkey: userCollateralAta(input.collateralMint, signer), isSigner: false, isWritable: true },
    { pubkey: userCollateralAta(yesMint, signer), isSigner: false, isWritable: true },
    { pubkey: userCollateralAta(noMint, signer), isSigner: false, isWritable: true },
    { pubkey: userCollateralAta(input.collateralMint, dao), isSigner: false, isWritable: true },
  ];
  if (!input.creatorAuthority.equals(signer)) {
    keys.push({
      pubkey: userCollateralAta(input.collateralMint, input.creatorAuthority),
      isSigner: false,
      isWritable: true,
    });
  }
  keys.push({ pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false });
  return new TransactionInstruction({ programId, keys, data: data as unknown as Buffer });
}

/** One live market, as the page and the service need it. */
export interface MarketRead {
  readonly market: string;
  readonly authority: string;
  readonly marketId: string;
  readonly collateralMint: string;
  readonly yesMint: string;
  readonly noMint: string;
  readonly vault: string;
  readonly endTs: number;
  readonly lZero: string;
  readonly reserveYes: string;
  readonly reserveNo: string;
  readonly resolved: boolean;
  readonly winningSide: number;
  readonly name: string;
}

const MARKET_DISCRIMINATOR = [219, 190, 213, 55, 0, 227, 198, 154];

function u128(dv: DataView, offset: number): bigint {
  const low = dv.getBigUint64(offset, true);
  const high = dv.getBigUint64(offset + 8, true);
  return (high << 64n) | low;
}

export function decodeMarket(address: string, data: Uint8Array): MarketRead | null {
  if (data.length < 316) return null;
  for (let i = 0; i < 8; i += 1) {
    if (data[i] !== MARKET_DISCRIMINATOR[i]) return null;
  }
  const dv = view(data);
  const key = (offset: number): string => new PublicKey(data.slice(offset, offset + 32)).toBase58();
  const nameEnd = data.indexOf(0, 315);
  const nameBytes = data.slice(315, nameEnd === -1 || nameEnd > 379 ? 379 : nameEnd);
  return {
    market: address,
    authority: key(8),
    marketId: dv.getBigUint64(40, true).toString(),
    collateralMint: key(48),
    yesMint: key(80),
    noMint: key(112),
    vault: key(144),
    endTs: Number(dv.getBigInt64(184, true)),
    lZero: u128(dv, 192).toString(),
    reserveYes: u128(dv, 208).toString(),
    reserveNo: u128(dv, 224).toString(),
    resolved: data[312] === 1,
    winningSide: data[313] ?? 0,
    name: new TextDecoder().decode(nameBytes),
  };
}

export function decodeBetVault(address: string, data: Uint8Array): VaultRead | null {
  if (data.length < 552) return null;
  for (let i = 0; i < 8; i += 1) {
    if (data[i] !== BET_VAULT_DISCRIMINATOR[i]) return null;
  }
  const dv = view(data);
  const key = (offset: number): string => new PublicKey(data.slice(offset, offset + 32)).toBase58();
  const nameEnd = data.indexOf(0, 112);
  const nameBytes = data.slice(112, nameEnd === -1 || nameEnd > 176 ? 176 : nameEnd);
  return {
    vault: address,
    authority: key(8),
    resolver: key(40),
    name: new TextDecoder().decode(nameBytes),
    collateralMint: key(80),
    commitEndTs: Number(dv.getBigInt64(176, true)),
    marketEndTs: Number(dv.getBigInt64(184, true)),
    yesTotal: dv.getBigUint64(192, true).toString(),
    noTotal: dv.getBigUint64(200, true).toString(),
    commitCount: dv.getUint32(208, true),
    minTotal: dv.getBigUint64(212, true).toString(),
    launched: data[481] === 1,
    priceBps: dv.getUint16(482, true),
    market: key(484),
    winningSide: data[516] ?? 0,
    settled: data[517] === 1,
    payoutPool: dv.getBigUint64(518, true).toString(),
    paidOut: dv.getBigUint64(534, true).toString(),
    refunding: data[542] === 1,
    voided: data[551] === 1,
  };
}
