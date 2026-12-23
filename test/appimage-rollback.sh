#!/usr/bin/env bash
# Exercise the actual updater without a network, a display or a mounted image.
set -euo pipefail
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
target="$root/更新 文件.AppImage"
stage="$root/qdl-update-fixture"
mkdir "$stage"
export RESULT="$root/argv"
cat > "$target" <<'OLD'
#!/bin/sh
set -eu
test -z "${QDL_COMPAT_LOADER:-}${APPDIR:-}${GALLIUM_DRIVER:-}"
printf '%s\n' "$@" > "$RESULT.tmp"
mv -- "$RESULT.tmp" "$RESULT"
OLD
chmod +x "$target"
cp "$target" "$root/original"
printf '#!/bin/sh\nexit 1\n' > "$stage/next"
flags=(--linux-x11 --linux-software-rendering)
printf '%s\n' "${flags[@]}" > "$root/expected"

# Use a reaped pid so the updater can start immediately.
true &
old_pid=$!
wait "$old_pid"
rc=0
APPDIR=/old QDL_COMPAT_LOADER=1 GALLIUM_DRIVER=llvmpipe \
  sh src-tauri/src/linux_appimage_update.sh "$old_pid" "$stage/next" "$stage" \
    "$target" "$root/status" "${flags[@]}" || rc=$?
test "$rc" -eq 1
test "$(cat "$root/status")" = restored
cmp "$target" "$root/original"
test ! -e "$stage"
for _ in {1..100}; do
  [[ ! -f "$RESULT" ]] || break
  sleep 0.05
done
cmp "$root/expected" "$RESULT"
echo 'AppImage restored with original display flags'
