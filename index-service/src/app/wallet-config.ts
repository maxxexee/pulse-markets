import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The generated page config naming the wallet function.
 *
 * The function's URL is per branch, so it is written at export time beside the
 * page rather than in the source. An unset value is not fatal: the index keeps
 * publishing and the page says the wallet is unavailable instead of sending
 * requests into nowhere.
 */
export const WALLET_CONFIG_FILE = 'wallet-config.js';

export async function buildWalletConfig(appDir: string): Promise<void> {
  const url = (process.env.PULSE_WALLET_URL ?? '').trim();
  if (url === '') {
    console.warn(
      'PULSE_WALLET_URL is empty: the site will publish without a wallet service.',
    );
  }
  // Where the page reads live ticks. Empty means the site's own published tape
  // files, which are as fresh as the last publish and nothing fresher.
  const tape = (process.env.PULSE_TAPE_URL ?? '').trim();
  const body =
    `window.PULSE_WALLET_URL = ${JSON.stringify(url)};\n` +
    `window.PULSE_TAPE_URL = ${JSON.stringify(tape)};\n`;
  await writeFile(join(appDir, 'dashboard', WALLET_CONFIG_FILE), body, 'utf8');
}
