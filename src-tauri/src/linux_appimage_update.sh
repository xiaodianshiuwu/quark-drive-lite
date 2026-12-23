#!/bin/sh
# The app passes a verified AppImage in a private directory next to the current file.
pid=$1
next=$2
stage=$3
target=$4
status_file=$5
shift 5
case "$stage" in
  "$(/usr/bin/dirname -- "$target")"/qdl-update-*) ;;
  *) exit 1 ;;
esac
[ -d "$stage" ] && [ ! -L "$stage" ] && [ -f "$target" ] && [ ! -L "$target" ] || exit 1
[ "$(/usr/bin/dirname -- "$next")" = "$stage" ] || exit 1
keep_stage=0
trap 'if [ "$keep_stage" = 0 ]; then /bin/rm -rf -- "$stage"; fi' EXIT

# The inherited runtime variables refer to the previous AppImage mount or compat loader.
unset APPIMAGE APPDIR ARGV0 OWD LD_LIBRARY_PATH GIO_EXTRA_MODULES GIO_MODULE_DIR \
  GTK_PATH GTK_EXE_PREFIX GTK_DATA_PREFIX GTK_THEME GTK_IM_MODULE_FILE QDL_REPLACEMENT_STAGE \
  WEBKIT_EXEC_PATH GSETTINGS_SCHEMA_DIR GDK_PIXBUF_MODULE_FILE QDL_COMPAT_LOADER \
  WEBKIT_DISABLE_DMABUF_RENDERER WEBKIT_DISABLE_COMPOSITING_MODE \
  WEBKIT_SKIA_ENABLE_CPU_RENDERING GDK_GL __EGL_VENDOR_LIBRARY_FILENAMES \
  LIBGL_DRIVERS_PATH LIBGL_ALWAYS_SOFTWARE GALLIUM_DRIVER GCONV_PATH
start_previous() {
  /usr/bin/printf '%s\n' restored > "$stage/result" &&
    /bin/mv -fT -- "$stage/result" "$status_file"
  "$target" "$@" </dev/null >/dev/null 2>&1 &
  exit 1
}

for _ in $(/usr/bin/seq 1 120); do
  kill -0 "$pid" 2>/dev/null || break
  /bin/sleep 0.25
done
if kill -0 "$pid" 2>/dev/null; then exit 1; fi

if ! /bin/chmod --reference="$target" -- "$next" || ! /bin/chmod u+x,a-s -- "$next"; then
  start_previous "$@"
fi
previous="$stage/previous.AppImage"
/bin/mv -T -- "$target" "$previous" || start_previous "$@"
if /bin/mv -T -- "$next" "$target"; then
  if [ "${APPIMAGE_EXTRACT_AND_RUN:-}" != "1" ] && [ ! -r /dev/fuse ]; then
    export APPIMAGE_EXTRACT_AND_RUN=1
  fi
  QDL_REPLACEMENT_STAGE="$stage" /usr/bin/setsid -- "$target" "$@" </dev/null >/dev/null 2>&1 &
  launched=$!
  for _ in $(/usr/bin/seq 1 45); do
    kill -0 "$launched" 2>/dev/null || break
    ready=$(/bin/cat "$stage/ready" 2>/dev/null)
    case "$ready" in
      ''|*[!0-9]*) ;;
      *)
        group=$(/bin/ps -o pgid= -p "$ready" 2>/dev/null | /usr/bin/tr -d ' ')
        if [ "$group" = "$launched" ]; then
          /bin/sleep 2
          if kill -0 "$ready" 2>/dev/null; then exit 0; fi
          break
        fi
        ;;
    esac
    /bin/sleep 1
  done
  # Stop only the replacement's session, including a FUSE/extract-and-run child.
  /bin/kill -TERM -- "-$launched" 2>/dev/null || true
  for _ in $(/usr/bin/seq 1 20); do
    /bin/kill -0 -- "-$launched" 2>/dev/null || break
    /bin/sleep 0.25
  done
  if /bin/kill -0 -- "-$launched" 2>/dev/null ||
     ! /bin/mv -T -- "$target" "$stage/failed.AppImage"; then
    keep_stage=1
    exit 1
  fi
fi
if ! /bin/mv -T -- "$previous" "$target"; then
  keep_stage=1
  exit 1
fi
start_previous "$@"
