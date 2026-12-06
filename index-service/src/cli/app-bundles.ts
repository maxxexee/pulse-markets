import { buildAuthClient } from '../app/auth-bundle.ts';
import { buildPulseRules } from '../app/pulse-rules.ts';
import { buildPulseTx } from '../app/pulse-tx-bundle.ts';
import { buildVerifyBrowser } from '../app/verify-bundle.ts';
import { buildWalletSign } from '../app/wallet-bundles.ts';
import { buildWalletConfig } from '../app/wallet-config.ts';
import { APP_DIR, REPO_ROOT } from './paths.ts';

/** Both commands that serve the app files need these bundles to exist first. */
export async function buildAppBundles(): Promise<void> {
  await buildAuthClient(APP_DIR, REPO_ROOT);
  await buildPulseRules(APP_DIR, REPO_ROOT);
  await buildPulseTx(APP_DIR, REPO_ROOT);
  await buildWalletSign(APP_DIR, REPO_ROOT);
  await buildVerifyBrowser(APP_DIR, REPO_ROOT);
  await buildWalletConfig(APP_DIR);
}
