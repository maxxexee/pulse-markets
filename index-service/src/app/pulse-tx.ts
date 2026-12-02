/**
 * The browser's transaction path for pm-AMM bet vaults.
 *
 * The SDK cannot be shipped to a page: its Anchor encoder needs Buffer and Node
 * builtins, and bundling it for the browser produces instructions the program
 * rejects. The three instructions this site needs are small and fixed, so they
 * are encoded here against the published IDL. `resolver/test/pulse-tx.test.ts`
 * builds the same instructions through the SDK and asserts the bytes, the
 * account list and every PDA match, so this file cannot drift from the program
 * without a test failing.
 *
 * Nothing here signs on its own: a wallet does, and only with the user in the
 * loop. Reads go to devnet over a plain RPC connection.
 */

import {
  Connection,
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';

export const CLUSTER = 'devnet';
export const RPC_URL = 'https://api.devnet.solana.com';
export const PROGRAM_ID = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
export const COLLATERAL_MINT = 'DAmJXCEBFggX9cKkpYTseaLtrsbnecJ8gZoCGGucfKCJ';
/** The demo collateral is a six decimal token, so one dollar is one million. */
export const COLLATERAL_DECIMALS = 6;
/**
 * The account that resolves a pulse from the signed snapshot.
 *
 * A pulse opened from this page names this key as its resolver, so the outcome
 * never comes from whoever clicked. The key itself never reaches the page; only
 * its address is public.
 */
export const RESOLVER_AUTHORITY = 'HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP';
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

export interface TxResult {
  readonly signature: string;
  readonly explorer: string;
}

export interface OpenedPulse extends TxResult {
  readonly vault: string;
  readonly vaultId: string;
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
export function toBaseUnits(amount: number, decimals: number = COLLATERAL_DECIMALS): bigint {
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
  programId: PublicKey = new PublicKey(PROGRAM_ID),
  collateralMint: PublicKey = new PublicKey(COLLATERAL_MINT),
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
  programId: PublicKey = new PublicKey(PROGRAM_ID),
  collateralMint: PublicKey = new PublicKey(COLLATERAL_MINT),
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
  programId: PublicKey = new PublicKey(PROGRAM_ID),
  collateralMint: PublicKey = new PublicKey(COLLATERAL_MINT),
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

/* Wallet and network. Everything above is pure; this is the only part that talks. */

interface WalletLike {
  publicKey?: { toBase58(): string } | null;
  connect?(options?: unknown): Promise<unknown>;
  signAndSendTransaction?(transaction: unknown): Promise<unknown>;
  signTransaction?(transaction: unknown): Promise<unknown>;
}

interface WalletWindow {
  phantom?: { solana?: WalletLike };
  solflare?: WalletLike;
  solana?: WalletLike;
}

function wallet(): WalletLike {
  const scope = globalThis as unknown as WalletWindow;
  const found = scope.phantom?.solana ?? scope.solflare ?? scope.solana;
  if (found === undefined) {
    throw new Error('No Solana wallet found. Install Phantom or Solflare, then reload.');
  }
  return found;
}

let connectionCache: Connection | null = null;

export function connection(rpcUrl: string = RPC_URL): Connection {
  if (connectionCache === null) connectionCache = new Connection(rpcUrl, 'confirmed');
  return connectionCache;
}

export function explorerTx(signature: string): string {
  return `https://solscan.io/tx/${signature}?cluster=${CLUSTER}`;
}

export function explorerAccount(address: string): string {
  return `https://solscan.io/account/${address}?cluster=${CLUSTER}`;
}

export function connectedAddress(): string | null {
  try {
    const key = wallet().publicKey;
    return key == null ? null : key.toBase58();
  } catch {
    return null;
  }
}

export async function connect(): Promise<string> {
  const provider = wallet();
  if (provider.publicKey == null && provider.connect !== undefined) await provider.connect();
  const key = provider.publicKey;
  if (key == null) throw new Error('The wallet did not return a public key');
  return key.toBase58();
}

async function send(instruction: TransactionInstruction): Promise<string> {
  const provider = wallet();
  const owner = provider.publicKey;
  if (owner == null) throw new Error('Connect a wallet first');
  if (provider.signAndSendTransaction === undefined) {
    throw new Error('This wallet cannot send transactions');
  }
  const tx = new Transaction().add(instruction);
  const latest = await connection().getLatestBlockhash('confirmed');
  tx.recentBlockhash = latest.blockhash;
  tx.feePayer = new PublicKey(owner.toBase58());
  const result = (await provider.signAndSendTransaction(tx)) as { signature?: string } | string;
  const signature = typeof result === 'string' ? result : result.signature;
  if (signature === undefined) throw new Error('The wallet returned no signature');
  const confirmation = await connection().confirmTransaction(signature, 'confirmed');
  if (confirmation.value.err !== null) {
    throw new Error(`Transaction failed on chain: ${JSON.stringify(confirmation.value.err)}`);
  }
  return signature;
}

export async function openPulse(input: OpenPulseInput): Promise<OpenedPulse> {
  const owner = new PublicKey(await connect());
  const { instruction, vault, vaultId } = createBetVaultIx(owner, input);
  const signature = await send(instruction);
  return {
    signature,
    explorer: explorerTx(signature),
    vault: vault.toBase58(),
    vaultId: vaultId.toString(),
  };
}

export async function bet(vaultAddress: string, side: Side, amount: number): Promise<TxResult> {
  const owner = new PublicKey(await connect());
  const instruction = betCommitIx(owner, new PublicKey(vaultAddress), side, toBaseUnits(amount));
  const signature = await send(instruction);
  return { signature, explorer: explorerTx(signature) };
}

export async function launch(vaultAddress: string, marketId?: bigint): Promise<TxResult> {
  const owner = new PublicKey(await connect());
  const instruction = launchBetVaultIx(owner, new PublicKey(vaultAddress), marketId ?? randomId());
  const signature = await send(instruction);
  return { signature, explorer: explorerTx(signature) };
}

export async function readVault(address: string): Promise<VaultRead | null> {
  const account = await connection().getAccountInfo(new PublicKey(address));
  if (account === null) return null;
  return decodeBetVault(address, account.data);
}

/** True when the wallet holds the collateral account a stake would pull from. */
export async function hasCollateral(owner: string): Promise<boolean> {
  const info = await connection().getAccountInfo(
    userCollateralAta(new PublicKey(COLLATERAL_MINT), new PublicKey(owner)),
  );
  return info !== null && info.data.length > 0;
}

export interface WalletBalances {
  readonly sol: number;
  readonly collateral: number;
  readonly hasCollateralAccount: boolean;
}

/** What the wallet can spend right now, read from devnet. */
export async function balances(owner: string): Promise<WalletBalances> {
  const key = new PublicKey(owner);
  const [lamports, account] = await Promise.all([
    connection().getBalance(key),
    connection().getAccountInfo(userCollateralAta(new PublicKey(COLLATERAL_MINT), key)),
  ]);
  let collateral = 0;
  if (account !== null && account.data.length >= 72) {
    const amount = view(account.data).getBigUint64(64, true);
    collateral = Number(amount) / 10 ** COLLATERAL_DECIMALS;
  }
  return {
    sol: lamports / 1_000_000_000,
    collateral,
    hasCollateralAccount: account !== null,
  };
}
