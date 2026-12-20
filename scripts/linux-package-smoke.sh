#!/usr/bin/env bash
set -euo pipefail

executable=$1
screenshot=$2
profile=$(mktemp -d)
app_pid=
wm_pid=
cleanup() {
  if [[ -n $app_pid ]]; then kill "$app_pid" 2>/dev/null || true; fi
  if [[ -n $wm_pid ]]; then kill "$wm_pid" 2>/dev/null || true; fi
  rm -rf "$profile"
}
trap cleanup EXIT

openbox &
wm_pid=$!
export QK_PROFILE_DIR="$profile"
"$executable" &
app_pid=$!
# A transient X11 window may disappear during X_QueryTree. Re-query the
# live tree until the deadline, but never mask a dead application or WM.
find_packaged_window() {
  local deadline=$((SECONDS + $1)) windows
  while (( SECONDS < deadline )); do
    kill -0 "$app_pid" 2>/dev/null && kill -0 "$wm_pid" 2>/dev/null || return 1
    if windows=$(timeout 3s xdotool search --onlyvisible --name '^夸克网盘 · 极简版$' 2>/dev/null) && [[ -n "$windows" ]]; then
      printf '%s\n' "$windows" | tail -n 1
      return 0
    fi
    sleep 0.2
  done
  echo "Timed out waiting for the packaged window" >&2
  return 1
}
window=$(find_packaged_window 45)
# The native window can appear before Tauri finishes creating the profile.
for attempt in {1..100}; do
  kill -0 "$app_pid"
  test -f "$profile/app.lock" && break
  sleep 0.1
done
test -f "$profile/app.lock"

# Capture the packaged window after the embedded UI and WM reparenting have settled.
sleep 3
for attempt in 1 2 3; do
  if window=$(find_packaged_window 15) && import -window "$window" "$screenshot" && [[ -s "$screenshot" ]]; then
    break
  fi
  kill -0 "$app_pid"
  if [[ $attempt -eq 3 ]]; then
    echo "Failed to capture packaged window after 3 attempts" >&2
    exit 1
  fi
  sleep 1
done
wmctrl -ic "$(printf '0x%x' "$window")" 2>/dev/null || xdotool windowclose "$window" 2>/dev/null || true
timeout 15s tail --pid="$app_pid" -f /dev/null
wait "$app_pid"
app_pid=
echo "Packaged window opened and exited cleanly: $executable"
