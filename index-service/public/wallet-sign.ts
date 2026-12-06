/**
 * Signs and sends one transaction the wallet service built.
 *
 * The service never sees a key. It returns an unsigned transaction with the
 * signed-in wallet as fee payer; this module hands that to the injected wallet,
 * sends the signed bytes to devnet, and waits for confirmation.
 */
import { Connection, Transaction } from '@solana/web3.js';

interface WalletProvider {
  connect(): Promise<unknown>;
  signTransaction(transaction: Transaction): Promise<Transaction>;
}

declare global {
  interface Window {
    PULSE_RPC_URL?: string;
  }
}

const DEFAULT_RPC = 'https://api.devnet.solana.com';

function decode(base64: string): Uint8Array {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function signAndSend(
  transactionBase64: string,
  provider: WalletProvider,
): Promise<string> {
  const connection = new Connection(window.PULSE_RPC_URL || DEFAULT_RPC, 'confirmed');
  const transaction = Transaction.from(decode(transactionBase64));
  const signed = await provider.signTransaction(transaction);
  const signature = await connection.sendRawTransaction(signed.serialize(), {
    maxRetries: 3,
  });
  const confirmation = await connection.confirmTransaction(signature, 'confirmed');
  if (confirmation.value.err !== null) {
    throw new Error('Devnet rejected this transaction; nothing changed.');
  }
  return signature;
}
