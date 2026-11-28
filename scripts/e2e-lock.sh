#!/bin/bash
# e2e-lock.sh <owner> <cmd...>   first come, first served; one heavy job at a time
# A FIFO lock: every `pnpm e2e*` run goes through it, so two runs on one
# machine never contend for loopback ports, the anvil RPC cache or `.tmp/e2e/latest`.
# The wait has a limit: AGENTPAY_E2E_LOCK_WAIT_S seconds (default 2400, 40 minutes, past the
# 30 minutes the longest e2e surface is allowed), after which it exits 124 naming the lock
# directory and the pid in it. AGENTPAY_E2E_LOCK_ROOT (default /tmp) holds the lock and the queue.
set -u
owner="$1"; shift
max_wait="${AGENTPAY_E2E_LOCK_WAIT_S:-2400}"
case "$max_wait" in ''|*[!0-9]*) echo "[lock] AGENTPAY_E2E_LOCK_WAIT_S must be a whole number of seconds" >&2; exit 2;; esac
root="${AGENTPAY_E2E_LOCK_ROOT:-/tmp}"
LOCK="$root/agentpay-e2e.lock"; QDIR="$root/agentpay-e2e.queue"; mkdir -p "$QDIR"
ticket="$QDIR/$(node -e 'process.stdout.write(String(Date.now()).padStart(15, "0"))')-$$"   # sorts oldest first
echo "$owner $*" > "$ticket"
trap 'rm -f "$ticket"' EXIT
trap 'exit 143' INT TERM   # INT/TERM MUST exit: a trap that only removed the ticket let a cancelled waiter loop on, ticketless, and take the lock
waited=0
while :; do
  for t in "$QDIR"/*; do [ -e "$t" ] || continue; kill -0 "${t##*-}" 2>/dev/null || rm -f "$t"; done   # drop dead callers
  if [ "$QDIR/$(ls "$QDIR" | sort | head -1)" = "$ticket" ]; then
    holder=$(cat "$LOCK/pid" 2>/dev/null || true)
    if [ -d "$LOCK" ] && [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$LOCK"; fi   # dead holder
    # a holder that died between mkdir and writing its pid leaves a pidless lock: stale after a minute
    if [ -d "$LOCK" ] && [ -z "$holder" ] && [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rm -rf "$LOCK"; fi
    mkdir "$LOCK" 2>/dev/null && break                                                                  # atomic test-and-set
  fi
  if [ "$waited" -ge "$max_wait" ]; then
    holder=$(cat "$LOCK/pid" 2>/dev/null || true)
    echo "[lock] $owner gave up after ${waited}s (the limit is ${max_wait}s): $LOCK is held by pid ${holder:-none named} ($(cat "$LOCK/owner" 2>/dev/null)); a live pid holds it for as long as it runs: remove $LOCK if pid ${holder:-none named} is no e2e run" >&2
    exit 124
  fi
  if [ $((waited % 60)) -eq 0 ]; then echo "[lock] $owner waiting on: $(cat "$LOCK/owner" 2>/dev/null)"; fi
  sleep 5; waited=$((waited + 5))
done
echo $$ > "$LOCK/pid"; echo "$owner $(date +%T) $*" > "$LOCK/owner"
trap 'rm -rf "$LOCK"; rm -f "$ticket"' EXIT
echo "[lock] $owner acquired after ${waited}s; $(uptime)"
"$@"; rc=$?
echo "[lock] $owner released rc=$rc"; exit $rc
