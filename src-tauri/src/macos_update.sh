#!/bin/sh
# The app passes a verified archive in a private sibling directory.
pid=$1
zip_path=$2
stage=$3
app_dest=$4
status_file=$5
keep_stage=0
case "$stage" in
  "$(dirname "$app_dest")"/qdl-update-*) ;;
  *) exit 1 ;;
esac
[ -d "$stage" ] && [ ! -L "$stage" ] && [ -d "$app_dest" ] && [ ! -L "$app_dest" ] || exit 1
trap 'if [ "$keep_stage" = 0 ]; then /bin/rm -rf -- "$stage"; fi' EXIT

save_status() {
  /usr/bin/printf '%s\n' "$1" > "$stage/result" &&
    /bin/mv -f "$stage/result" "$status_file"
}

start_previous() {
  save_status restored
  old_executable=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$app_dest/Contents/Info.plist")
  case "$old_executable" in ''|.|..|*/*) exit 1 ;; esac
  "$app_dest/Contents/MacOS/$old_executable" </dev/null >/dev/null 2>&1 &
  exit 1
}

for attempt in $(/usr/bin/seq 1 160); do
  kill -0 "$pid" 2>/dev/null || break
  /bin/sleep 0.25
done
if kill -0 "$pid" 2>/dev/null; then exit 1; fi

unpacked="$stage/unpacked"
plist=/usr/libexec/PlistBuddy
bundle_id=$("$plist" -c 'Print CFBundleIdentifier' "$app_dest/Contents/Info.plist") || start_previous
/bin/mkdir "$unpacked" || start_previous
/usr/bin/ditto -x -k "$zip_path" "$unpacked" || start_previous
src_app=$(/usr/bin/find "$unpacked" -maxdepth 2 -name '*.app' -type d -print -quit)
[ -n "$src_app" ] || start_previous
/usr/bin/codesign --verify --deep --strict "$src_app" >/dev/null 2>&1 || start_previous
[ "$("$plist" -c 'Print CFBundleIdentifier' "$src_app/Contents/Info.plist")" = "$bundle_id" ] || start_previous
executable=$("$plist" -c 'Print CFBundleExecutable' "$src_app/Contents/Info.plist") || start_previous
case "$executable" in ''|.|..|*/*) start_previous ;; esac
[ -f "$src_app/Contents/MacOS/$executable" ] && [ ! -L "$src_app/Contents/MacOS/$executable" ] || start_previous

previous="$stage/previous.app"
/bin/mv "$app_dest" "$previous" || start_previous
if /bin/mv "$src_app" "$app_dest"; then
  QDL_MAC_UPDATE_STAGE="$stage" "$app_dest/Contents/MacOS/$executable" </dev/null >/dev/null 2>&1 &
  new_pid=$!
  for attempt in $(/usr/bin/seq 1 45); do
    kill -0 "$new_pid" 2>/dev/null || break
    if [ "$(/bin/cat "$stage/ready" 2>/dev/null)" = "$new_pid" ]; then
      /bin/sleep 2
      if kill -0 "$new_pid" 2>/dev/null; then
        exit 0
      fi
      break
    fi
    /bin/sleep 1
  done
  if kill -0 "$new_pid" 2>/dev/null; then
    kill "$new_pid" 2>/dev/null || true
    for attempt in $(/usr/bin/seq 1 20); do
      kill -0 "$new_pid" 2>/dev/null || break
      /bin/sleep 0.25
    done
    if kill -0 "$new_pid" 2>/dev/null; then
      keep_stage=1
      exit 1
    fi
  fi
  if ! /bin/mv "$app_dest" "$stage/failed.app"; then
    keep_stage=1
    exit 1
  fi
fi
if ! /bin/mv "$previous" "$app_dest"; then
  keep_stage=1
  exit 1
fi
start_previous
