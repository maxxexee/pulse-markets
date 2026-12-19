import { TWEX_KEY_ENV } from '../adapters/twex.ts';
import { SOCIAL_KEY_ENV } from '../adapters/twitter.ts';

const DEFAULT_EPOCH_BASE_URL = 'https://pulsemarkets.tech/api/trend-epoch';

export const USAGE = `pulse index-service

  build [--day YYYY-MM-DD] [--catch-up N] [--force] [--definition ID]
                             compute, sign and publish an epoch snapshot
  calibrate [--id ID] [--base-day YYYY-MM-DD] [--days N]
                             derive anchors and weights from base-period data and
                             write the published definition to definitions/
  discover [--day YYYY-MM-DD]
                             regenerate the trending topics beside the index
  export --out DIR          write the site and its JSON as plain files
  health [--max-age-days N]  report whether the latest snapshot is current
  registry-init              create the onchain registry, publisher is the
                             signing key
  anchor [--day YYYY-MM-DD] [--all]
                             write signed trend days to the onchain registry
  verify-anchor [--day YYYY-MM-DD] [--all]
                             compare local epochs with the onchain records
  social                     fetch the display-only social panel, if configured
  tape [--entity ID] [--watch] [--interval SEC] [--out FILE] [--no-sign]
                             score the live attention tape and print a signed tick
  serve [--port N] [--max-age-days N] [--tape FILE]
                             serve the public index, the latest snapshot and
                             the live tape written by pulse tape --watch --out
  verify [--day YYYY-MM-DD]  recompute a published epoch from its sources and
                             compare it with the signed snapshot
  verify-trends [--day YYYY-MM-DD]
                             check a signed trend epoch's signature and terms
  verify-chain              check that every published trend epoch commits to
                             its predecessor, and list the chain

Onchain commands read PULSE_RPC_URL and PULSE_REGISTRY_PROGRAM_ID. The signer at
index-service/.keys/index-signer.pem is the publisher and pays for the day
accounts, so it needs SOL. The URI stored with each day comes from
PULSE_EPOCH_BASE_URL, defaulting to ${DEFAULT_EPOCH_BASE_URL}.

Days are UTC. build defaults to the previous UTC day. A day that is already
published is left alone unless --force is given, so a rerun never replaces a
signed epoch. --catch-up N publishes every day in the trailing N-day window that
has no snapshot yet, which is what a scheduled run uses after a skipped day.
social reads BLIPBIRD_API_KEY (paid) or ${SOCIAL_KEY_ENV} and never affects the index.
tape reads X through ${TWEX_KEY_ENV}, paces the vendor and never affects the
signed index. Without the key it runs on Bluesky and Wikipedia edits. --watch
defaults to 45 seconds; --no-sign prints an unsigned tick. `;
