#!/bin/bash
# Publishes the PULSE attention index for the previous UTC day.
#
# Written for launchd: no interactive shell, no inherited environment, so the
# node path and every directory are absolute. A build that cannot complete
# publishes nothing and exits non-zero, leaving the previous snapshot in place;
# the retry loop exists because upstreams throttle, and because a build that
# runs before a source has posted its daily figure is refused.
#
# The retries are an hour apart and the loop waits for the network before each
# one, because this job runs on a laptop. On 2026-12-01 the machine was in a
# closed-lid dark wake with Wi-Fi off at the slot: three attempts 15 minutes
# apart all died on DNS inside 30 minutes, and the epoch was lost even though the
# network was back an hour later. A full build takes about 20 seconds, so the
# cost of waiting is small and the cost of giving up is a missing day.
set -euo pipefail

NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_DIR="$REPO_DIR/index-service"
LOG_DIR="$SERVICE_DIR/.logs"
LOG_FILE="$LOG_DIR/epoch-build.log"
ATTEMPTS="${ATTEMPTS:-4}"
CATCH_UP_DAYS="${CATCH_UP_DAYS:-7}"
RETRY_SLEEP_SECONDS="${RETRY_SLEEP_SECONDS:-3600}"
NETWORK_WAIT_SECONDS="${NETWORK_WAIT_SECONDS:-300}"
NETWORK_POLL_SECONDS="${NETWORK_POLL_SECONDS:-30}"
NETWORK_PROBE_URL="${NETWORK_PROBE_URL:-https://wikimedia.org/}"
NETWORK_PROBE_TIMEOUT_SECONDS="${NETWORK_PROBE_TIMEOUT_SECONDS:-10}"

mkdir -p "$LOG_DIR"

log() {
  printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" | tee -a "$LOG_FILE"
}

cd "$SERVICE_DIR"

# launchd starts this job with no environment. Trend context is written during
# the build, so its key is read from an ignored file beside the service.
if [ -f "$SERVICE_DIR/.env.local" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$SERVICE_DIR/.env.local"
  set +a
fi

if [ ! -x "$NODE_BIN" ]; then
  log "fatal: node not found at $NODE_BIN"
  exit 1
fi

# A closed lid drops Wi-Fi (`networkoversleep 0`), so a job woken by launchd in
# that state has no resolver and fails in under a second. Probing the source the
# build reads first turns that into a short wait instead of a spent attempt.
network_ready() {
  local code
  code="$(curl -sS -m "$NETWORK_PROBE_TIMEOUT_SECONDS" -o /dev/null \
    -w '%{http_code}' "$NETWORK_PROBE_URL" 2>/dev/null || true)"
  [ -n "$code" ] && [ "$code" != "000" ]
}

wait_for_network() {
  local waited=0
  while ! network_ready; do
    if [ "$waited" -ge "$NETWORK_WAIT_SECONDS" ]; then
      return 1
    fi
    log "network unreachable, waiting ${NETWORK_POLL_SECONDS}s (${waited}s of ${NETWORK_WAIT_SECONDS}s)"
    sleep "$NETWORK_POLL_SECONDS"
    waited=$((waited + NETWORK_POLL_SECONDS))
  done
  return 0
}

for attempt in $(seq 1 "$ATTEMPTS"); do
  if ! wait_for_network; then
    log "build skipped on attempt $attempt/$ATTEMPTS: network unreachable after ${NETWORK_WAIT_SECONDS}s"
    if [ "$attempt" -lt "$ATTEMPTS" ]; then
      sleep "$RETRY_SLEEP_SECONDS"
    fi
    continue
  fi
  log "build attempt $attempt/$ATTEMPTS: node src/cli.ts build --catch-up $CATCH_UP_DAYS"
  if "$NODE_BIN" src/cli.ts build --catch-up "$CATCH_UP_DAYS" >>"$LOG_FILE" 2>&1; then
    log "build ok"
    # A source can revise its figures after a day was signed. Verifying here
    # records whether today's sources still reproduce the newest epoch, without
    # failing the job: a revision is information, not a build failure.
    if [ "${VERIFY_ON_BUILD:-1}" = "1" ]; then
      if "$NODE_BIN" src/cli.ts verify >>"$LOG_FILE" 2>&1; then
        log "verify ok"
      else
        log "verify reported a difference; see the verify lines above"
      fi
    fi
    if [ "${DEPLOY_ON_BUILD:-1}" = "1" ]; then
      "$REPO_DIR/ops/deploy-pages.sh" >>"$LOG_FILE" 2>&1 && log "site deployed" || log "site deploy failed"
    fi
    exit 0
  fi
  log "build failed on attempt $attempt"
  if [ "$attempt" -lt "$ATTEMPTS" ]; then
    sleep "$RETRY_SLEEP_SECONDS"
  fi
done

log "build abandoned after $ATTEMPTS attempts; no snapshot replaced"
exit 1
