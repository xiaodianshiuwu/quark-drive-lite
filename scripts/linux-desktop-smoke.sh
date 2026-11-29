#!/usr/bin/env bash
# Run under an isolated Xvfb and D-Bus session.
set -euo pipefail

binary=$(realpath "$1")
report=$(realpath -m "$2")
sandbox=$(mktemp -d)
mkdir -p "$(dirname "$report")" "$sandbox/files/chosen"
echo "Linux desktop fixture" >"$sandbox/files/upload fixture.txt"
export LANG=C.UTF-8 LC_ALL=C.UTF-8 LANGUAGE=en GDK_BACKEND=x11 GTK_USE_PORTAL=0
export QK_PROFILE_DIR="$sandbox/profile" QK_SMOKE_REPORT="$report" QK_SMOKE_DESKTOP=1 QK_SMOKE_EXIT=1
export QK_SMOKE_SOURCE="$sandbox/files"

app_pid=
wm_pid=
file_manager_pid=
drag_pid=
cleanup() {
  for pid in "$app_pid" "$file_manager_pid" "$drag_pid" "$wm_pid"; do
    if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  rm -rf "$sandbox"
}
trap cleanup EXIT
openbox &
wm_pid=$!
dbus-update-activation-environment DISPLAY XAUTHORITY
thunar --daemon &
file_manager_pid=$!
"$binary" &
app_pid=$!

find_window() {
  local windows deadline=$((SECONDS + 25))
  echo "Waiting for window: $1" >&2
  while (( SECONDS < deadline )); do
    # A transient window can disappear while xdotool walks the X11 window tree.
    if windows=$(xdotool search --onlyvisible "${2:---name}" "$1" 2>/dev/null) && [[ -n $windows ]]; then
      printf '%s\n' "${windows%%$'\n'*}"
      return
    fi
    sleep 0.2
  done
  wmctrl -lx >&2
  if [[ -f $report ]]; then cat "$report" >&2; fi
  return 1
}

choose() {
  local chooser
  chooser=$(find_window "$1")
  xdotool windowactivate --sync "$chooser"
  xdotool key --clearmodifiers ctrl+l
  xdotool type --clearmodifiers "$2"
  xdotool key Return
}

main=$(find_window '^夸克网盘 · 极简版$')
choose '^Select Files$' "$QK_SMOKE_SOURCE/upload fixture.txt"
choose '^Select Folders$' "$QK_SMOKE_SOURCE/chosen"
save=$(find_window '^Select Download Folder$')
xdotool windowactivate --sync "$save" key Escape
confirm=$(find_window '^Linux QA 确认$')
xdotool windowactivate --sync "$confirm"
eval "$(xdotool getwindowgeometry --shell "$confirm")"
xdotool mousemove --window "$confirm" "$((WIDTH - 55))" "$((HEIGHT - 24))" click 1

files=$(find_window '[Tt]hunar' --class)
xdotool windowactivate --sync "$files"
sleep 0.5
# ShowItems must select the test file. F2 opens the rename dialog only on a selection.
xdotool key --window "$files" F2
if ! rename=$(timeout 4 bash -c '
  while true; do
    id=$(wmctrl -lx | awk -v p="^Rename" '\''$0 ~ p {print $1; exit}'\'')
    if [[ -n "$id" ]]; then echo "$id"; exit 0; fi
    sleep 0.1
  done
' 2>/dev/null); then
  xdotool windowactivate --sync "$files"
  sleep 0.4
  xdotool key F2
  rename=$(find_window '^Rename')
fi
[[ $(xdotool getwindowname "$rename") == *'upload fixture.txt'* ]]
xdotool windowactivate --sync "$rename" key Escape
# Use another GTK process as the drag source so the test sends a real Xdnd offer.
python3 - "$QK_SMOKE_SOURCE/upload fixture.txt" <<'PYGTK' &
import sys
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gdk, Gio, Gtk
window = Gtk.Window(title="QDL drag source")
window.set_default_size(240, 120)
button = Gtk.Button(label="Drag file")
uri = Gio.File.new_for_path(sys.argv[1]).get_uri()
button.drag_source_set(Gdk.ModifierType.BUTTON1_MASK,
                       [Gtk.TargetEntry.new("text/uri-list", 0, 0)], Gdk.DragAction.COPY)
button.connect("drag-data-get", lambda source, context, data, info, time: data.set_uris([uri]))
window.add(button)
window.connect("destroy", Gtk.main_quit)
window.show_all()
Gtk.main()
PYGTK
drag_pid=$!
source=$(find_window '^QDL drag source$')
wmctrl -i -r "$(printf '0x%x' "$main")" -e 0,385,70,1000,780
wmctrl -i -r "$(printf '0x%x' "$source")" -e 0,5,25,240,120
xdotool windowactivate --sync "$source"
xdotool mousemove --window "$source" 100 60 mousedown 1 sleep 0.2 mousemove 275 125 sleep 0.3 mousemove --window "$main" 540 330 sleep 0.8 mouseup 1

login=$(find_window '^Sign in to Quark Drive$')
# Let the login loop read the WebKitGTK cookie store before closing the window.
sleep 4
wmctrl -ic "$(printf '0x%x' "$login")"
timeout 20s tail --pid="$app_pid" -f /dev/null
wait "$app_pid"
app_pid=
python3 - "$report" <<'PYREPORT'
import json
import sys

with open(sys.argv[1]) as report_file:
    report = json.load(report_file)
if not report["passed"]:
    sys.exit(json.dumps(report, ensure_ascii=False))
print(f'{len(report["checks"])} native checks passed')
PYREPORT
