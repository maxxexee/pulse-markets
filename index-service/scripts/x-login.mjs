#!/usr/bin/env node
/**
 * Opens a real Chrome window on x.com/login and saves the session cookies.
 *
 * The tape reads X through this session instead of a per-post vendor. The
 * cookies never leave the machine: they are written to `.x-session.json`, which
 * is gitignored, and are only read by the tape process.
 *
 * The profile is project-local on purpose. Chrome refuses remote debugging on
 * the default profile, and a separate profile also keeps the user's everyday
 * browser session out of this script.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const SERVICE_ROOT = resolve(import.meta.dirname, '..');
const PROFILE_DIR = join(SERVICE_ROOT, '.x-profile');
const SESSION_PATH = join(SERVICE_ROOT, '.x-session.json');
const PORT = Number(process.env.X_DEBUG_PORT ?? 9223);
const TIMEOUT_MS = 10 * 60 * 1_000;

/** The public bearer every logged-in web client sends. Not a secret. */
const WEB_BEARER =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter((value) => typeof value === 'string' && value !== '');

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function debuggerVersion() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function main() {
  const chrome = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
  if (chrome === undefined) {
    console.error('Chrome was not found. Set CHROME_PATH to the binary and run again.');
    process.exit(1);
  }

  await mkdir(PROFILE_DIR, { recursive: true });

  const child = spawn(
    chrome,
    [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=ChromeWhatsNewUI',
      'https://x.com/login',
    ],
    { stdio: 'ignore' },
  );

  const deadline = Date.now() + TIMEOUT_MS;
  let webSocketUrl = null;
  while (Date.now() < deadline) {
    const version = await debuggerVersion();
    if (typeof version?.webSocketDebuggerUrl === 'string') {
      webSocketUrl = version.webSocketDebuggerUrl;
      break;
    }
    await sleep(1_000);
  }
  if (webSocketUrl === null) {
    child.kill('SIGTERM');
    console.error('Chrome did not expose a debugger port. Close any Chrome using .x-profile and retry.');
    process.exit(1);
  }

  const socket = new WebSocket(webSocketUrl);
  await new Promise((resolvePromise, rejectPromise) => {
    socket.addEventListener('open', resolvePromise, { once: true });
    socket.addEventListener('error', rejectPromise, { once: true });
  });

  let nextId = 1;
  function send(method, params = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      const id = nextId;
      nextId += 1;
      const onMessage = (event) => {
        const payload = JSON.parse(String(event.data));
        if (payload.id !== id) return;
        socket.removeEventListener('message', onMessage);
        if (payload.error !== undefined) {
          rejectPromise(new Error(String(payload.error.message ?? 'devtools error')));
        } else {
          resolvePromise(payload.result);
        }
      };
      socket.addEventListener('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  console.log('Sign in to X in the Chrome window. Waiting for the session cookies...');

  let authToken = null;
  let ct0 = null;
  while (Date.now() < deadline) {
    const result = await send('Storage.getCookies', {});
    for (const cookie of Array.isArray(result?.cookies) ? result.cookies : []) {
      const domain = String(cookie.domain ?? '');
      if (!domain.endsWith('x.com')) continue;
      if (cookie.name === 'auth_token') authToken = String(cookie.value);
      if (cookie.name === 'ct0') ct0 = String(cookie.value);
    }
    if (authToken !== null && ct0 !== null) break;
    await sleep(2_000);
  }

  if (authToken === null || ct0 === null) {
    socket.close();
    child.kill('SIGTERM');
    console.error('No X session was found before the timeout.');
    process.exit(1);
  }

  const cookieHeader = `auth_token=${authToken}; ct0=${ct0}`;
  let handle = null;
  try {
    const response = await fetch('https://x.com/i/api/1.1/account/settings.json', {
      headers: {
        authorization: `Bearer ${WEB_BEARER}`,
        cookie: cookieHeader,
        'x-csrf-token': ct0,
        'x-twitter-auth-type': 'OAuth2Session',
        'x-twitter-active-user': 'yes',
      },
    });
    if (response.ok) {
      const settings = await response.json();
      handle = typeof settings?.screen_name === 'string' ? settings.screen_name : null;
    } else {
      console.warn(`Session saved, but the settings check returned HTTP ${response.status}.`);
    }
  } catch (error) {
    console.warn(`Session saved, but the settings check failed: ${error.message}`);
  }

  await writeFile(
    SESSION_PATH,
    `${JSON.stringify({ authToken, ct0, savedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );
  await chmod(SESSION_PATH, 0o600);

  console.log(
    handle === null
      ? `Session saved to ${SESSION_PATH}`
      : `Signed in as @${handle}. Session saved to ${SESSION_PATH}`,
  );
  socket.close();
  child.kill('SIGTERM');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
