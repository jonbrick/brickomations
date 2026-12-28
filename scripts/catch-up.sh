#!/usr/bin/env bash
# catch-up.sh — run the missed morning jobs in order after a late login.
# Run by launchd at login (com.brickomations.catch-up, RunAtLoad).
#
# Why: launchd agents only exist once someone logs in. Sat 2026-12-05 the mini
# powered on at 5:15 and sat at the FileVault login screen until 10:30, so the
# 5:20 sync, 5:50 daily brief and 6:20 morning text never fired. macOS then
# reopened Claude Desktop at login, Cowork ran its missed 6 AM Morning Brief
# straight away, and it failed: "brief missing: data/briefs/<today>.json".
# An ordering bug — this script puts the order back:
#
#   1. Hold the apps (local/apps-hold) so the watchdog can't open Claude early.
#   2. Morning sync — if no sync has pinged since 5:20 today.
#   3. Daily brief — if data/briefs/<today>.json is missing.
#   4. Open Claude Desktop + Obsidian (ensure-apps-running.sh), clear the hold.
#      Cowork runs its missed Morning Brief now, with the brief in place.
#   5. Morning text — only when the morning was caught up here and login came
#      after 6:20 (so the 6:20 job never fired), before MORNING_TEXT_CUTOFF.
#      Waits up to TEXT_WAIT_MIN for Cowork's Morning Summary to land.
#
# Before 5:20 there's nothing to catch up: the scheduled jobs still run, so it
# only opens the apps. Each step is skipped when its work is already done, so
# a mid-day reboot after a normal morning just reopens the apps. Running it by
# hand is safe for the same reason.
#
# Bounded: sync has its own 15-min cap, the brief takes seconds, the app check
# ≤90 s, the text waits ≤TEXT_WAIT_MIN — under an hour worst case. Logs to
# local/logs/catch-up.log; pings `catch-up` (failed → the watchdog texts).
#
# Requires TALLogoutSavesState off on the mini — otherwise macOS reopens Claude
# at login and step 1 can't stop it.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_FILE="$REPO_ROOT/local/logs/catch-up.log"
HOLD_FILE="$REPO_ROOT/local/apps-hold"
PING="$REPO_ROOT/scripts/heartbeat-ping.sh"
SYNC_PING="$REPO_ROOT/local/heartbeat/yarn-sync.json"
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"

MORNING_SYNC_AT="05:20"      # com.brickomations.sync-morning
MORNING_TEXT_AT="06:20"      # com.brickomations.daily-text-morning
MORNING_TEXT_CUTOFF="12:00"  # no morning text after this — it'd be stale
TEXT_WAIT_MIN=30             # Cowork's brief takes ~10 min once Claude opens
NETWORK_WAIT_SEC=120

TODAY=$(date +%Y-%m-%d)
START_HM=$(date +%H:%M)

mkdir -p "$(dirname "$LOG_FILE")"
ts() { date "+%Y-%m-%dT%H:%M:%S%z"; }
log() { echo "$(ts) $*" >> "$LOG_FILE"; }

failures=""
fail() {
    failures="${failures:+$failures; }$1"
    log "FAILED: $1"
}

# Epoch of HH:MM today.
epoch_at() { date -j -f "%Y-%m-%d %H:%M:%S" "$TODAY $1:00" +%s; }

# Epoch of a heartbeat ping's timestamp, or 0. Pings are flat single-line JSON
# with a ±HHMM offset (heartbeat-ping.sh), which BSD date parses natively.
ping_epoch() {
    local iso
    [ -f "$1" ] || { echo 0; return; }
    iso=$(sed -n 's/.*"timestamp":"\([^"]*\)".*/\1/p' "$1")
    date -j -f "%Y-%m-%dT%H:%M:%S%z" "$iso" +%s 2>/dev/null || echo 0
}

log "=== catch-up at login ($START_HM) ==="

# ---- 1. hold the apps -------------------------------------------------------
# A hold that was already there is deliberate (someone closed the apps on
# purpose): leave it, and leave the apps closed.
held_by_us=0
if [ -f "$HOLD_FILE" ]; then
    log "apps-hold already set — respecting it; apps won't be opened"
else
    touch "$HOLD_FILE"
    held_by_us=1
fi
# Whatever happens below, never leave our hold behind — it would stop the
# watchdog relaunching the apps for the rest of the day.
release_hold() { [ "$held_by_us" = 1 ] && rm -f "$HOLD_FILE"; held_by_us=0; }
trap release_hold EXIT

caught_up=0
if [[ "$START_HM" < "$MORNING_SYNC_AT" ]]; then
    log "before $MORNING_SYNC_AT — scheduled jobs still to come; nothing to catch up"
else
    # Login lands before Wi-Fi is always up; sync's first step needs the network.
    waited=0
    until /sbin/route -n get default >/dev/null 2>&1 || [ "$waited" -ge "$NETWORK_WAIT_SEC" ]; do
        sleep 5
        waited=$((waited + 5))
    done
    [ "$waited" -gt 0 ] && log "waited ${waited}s for the network"

    # ---- 2. morning sync ----------------------------------------------------
    # Any tier counts: every tier pings yarn-sync, and one that ran since 5:20
    # means the mini was logged in for the morning.
    if [ "$(ping_epoch "$SYNC_PING")" -ge "$(epoch_at "$MORNING_SYNC_AT")" ]; then
        log "sync: already ran since $MORNING_SYNC_AT — skipped"
    else
        log "sync: running morning tier"
        caught_up=1
        if "$NODE_BIN" "$REPO_ROOT/cli/sync.js" --auto --tier=morning >> "$LOG_FILE" 2>&1; then
            log "sync: done"
        else
            fail "morning sync exited non-zero"
        fi
        # sync.js exits 0 when another sync holds the lock; say so instead of
        # assuming fresh data.
        if [ "$(ping_epoch "$SYNC_PING")" -lt "$(epoch_at "$MORNING_SYNC_AT")" ]; then
            log "sync: no yarn-sync ping since $MORNING_SYNC_AT — another run held the lock? brief uses what's there"
        fi
    fi

    # ---- 3. daily brief -----------------------------------------------------
    # Runs even after a failed sync: a brief from yesterday's data beats none.
    if [ -f "$REPO_ROOT/data/briefs/$TODAY.json" ]; then
        log "daily brief: data/briefs/$TODAY.json exists — skipped"
    else
        log "daily brief: generating"
        caught_up=1
        if "$NODE_BIN" "$REPO_ROOT/cli/daily-brief.js" >> "$LOG_FILE" 2>&1; then
            log "daily brief: done"
        else
            fail "daily brief exited non-zero"
        fi
    fi
fi

# ---- 4. open the apps, clear the hold -------------------------------------
if [ "$held_by_us" = 1 ]; then
    release_hold
    log "apps: opening Claude + Obsidian"
    # Writes its own app-launcher ping and app-launcher.log; failures surface
    # through the watchdog from there.
    "$REPO_ROOT/scripts/ensure-apps-running.sh" >> "$LOG_FILE" 2>&1 \
        || fail "ensure-apps-running.sh exited non-zero"
fi

# ---- 5. morning text --------------------------------------------------------
if [ "$caught_up" = 0 ]; then
    : # morning wasn't missed — the 6:20 job ran (or will)
elif [[ "$START_HM" < "$MORNING_TEXT_AT" ]]; then
    log "morning text: login before $MORNING_TEXT_AT — the scheduled text sends it"
elif [[ ! "$START_HM" < "$MORNING_TEXT_CUTOFF" ]]; then
    log "morning text: login after $MORNING_TEXT_CUTOFF — skipped"
else
    log "morning text: waiting up to ${TEXT_WAIT_MIN} min for the Morning Summary"
    if "$NODE_BIN" "$REPO_ROOT/scripts/send-daily-text.js" --slot morning --wait-min "$TEXT_WAIT_MIN" >> "$LOG_FILE" 2>&1; then
        log "morning text: done"
    else
        fail "morning text exited non-zero"
    fi
fi

if [ -z "$failures" ]; then
    "$PING" catch-up ok
    log "=== catch-up done ==="
else
    "$PING" catch-up failed "$failures"
    log "=== catch-up done with failures ==="
fi
exit 0
