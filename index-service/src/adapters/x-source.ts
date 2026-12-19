export const LEGACY_X_KEY = 'TWITTERAPI_IO_KEY';

export interface XSource {
  readonly apiKey: string;
  readonly provider?: 'twitterapi' | 'blipbird';
}

/** Resolve once per command, before any retries or subsequent pages. */
export function xSource(env: NodeJS.ProcessEnv = process.env): XSource | null {
  const key = env['BLIPBIRD_API_KEY']?.trim();
  if (key) return { apiKey: key, provider: 'blipbird' };
  const legacy = env[LEGACY_X_KEY]?.trim();
  return legacy ? { apiKey: legacy, provider: 'twitterapi' } : null;
}

export function xOrigin(source: XSource): string {
  return source.provider === 'blipbird' ? 'https://api.blipbird.com' : 'https://api.twitterapi.io';
}
