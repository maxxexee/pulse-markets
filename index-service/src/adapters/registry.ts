import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';

import {
  decodeDayRecord,
  decodeRegistry,
  dayAddress,
  encodeAnchorDay,
  encodeInitialize,
  registryAddress,
  type AnchorDayInput,
  type DayAnchor,
  type RegistryState,
} from './registry-codec.ts';

/**
 * A day anchor costs its account rent plus the transaction fee. Requiring
 * headroom turns a silent simulation failure into a funding message before the
 * transaction is built.
 */
const MIN_WRITE_LAMPORTS = 5_000_000;

export function connectionFor(rpcUrl: string): Connection {
  return new Connection(rpcUrl, 'confirmed');
}

export async function readRegistry(
  connection: Connection,
  programId: PublicKey,
): Promise<RegistryState | null> {
  const info = await connection.getAccountInfo(registryAddress(programId), 'confirmed');
  return info === null ? null : decodeRegistry(info.data);
}

export async function readDay(
  connection: Connection,
  programId: PublicKey,
  day: string,
): Promise<DayAnchor | null> {
  const info = await connection.getAccountInfo(dayAddress(programId, day), 'confirmed');
  return info === null ? null : decodeDayRecord(info.data);
}

export async function initializeRegistry(
  connection: Connection,
  programId: PublicKey,
  publisher: Keypair,
): Promise<string> {
  await requireLamports(connection, publisher.publicKey);
  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: publisher.publicKey, isSigner: true, isWritable: true },
      { pubkey: registryAddress(programId), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeInitialize(publisher.publicKey),
  });
  return send(connection, instruction, publisher, 'initialize registry');
}

export async function anchorDay(
  connection: Connection,
  programId: PublicKey,
  publisher: Keypair,
  input: AnchorDayInput,
): Promise<string> {
  await requireLamports(connection, publisher.publicKey);
  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: publisher.publicKey, isSigner: true, isWritable: true },
      { pubkey: registryAddress(programId), isSigner: false, isWritable: true },
      { pubkey: dayAddress(programId, input.day), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: encodeAnchorDay(input),
  });
  return send(connection, instruction, publisher, `anchor ${input.day}`);
}

async function requireLamports(connection: Connection, payer: PublicKey): Promise<void> {
  const balance = await connection.getBalance(payer, 'confirmed');
  if (balance >= MIN_WRITE_LAMPORTS) return;
  throw new Error(
    `${payer.toBase58()} has ${balance} lamports on ${connection.rpcEndpoint}; ` +
      `fund it with at least ${MIN_WRITE_LAMPORTS} lamports before writing`,
  );
}

async function send(
  connection: Connection,
  instruction: TransactionInstruction,
  payer: Keypair,
  label: string,
): Promise<string> {
  const transaction = new Transaction().add(instruction);
  try {
    return await sendAndConfirmTransaction(connection, transaction, [payer], {
      commitment: 'confirmed',
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} failed: ${detail}`, { cause: error });
  }
}
