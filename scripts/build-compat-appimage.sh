#!/usr/bin/env bash
# Post-process Tauri's Ubuntu 22.04 AppImage into a Universal Smart-Loader AppImage:
# - Modern hosts (glibc >= 2.35 and host libstdc++ provides GLIBCXX_3.4.30):
#   run natively using the host dynamic linker and hardware GPU acceleration.
# - Legacy hosts (glibc 2.28–2.34 or missing GLIBCXX_3.4.30, e.g. Kylin V10 SP1,
#   UOS 20, Ubuntu 20.04, Debian 10/11, Rocky/Alma 8/9):
#   launch through an isolated private ld-linux + glibc + libstdc++ under usr/lib-compat/
#   without polluting exported LD_LIBRARY_PATH.
#
# Usage: bash scripts/build-compat-appimage.sh <input.AppImage> <output.AppImage>
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <input.AppImage> <output.AppImage>" >&2
  exit 1
fi

INPUT_APPIMAGE=$(realpath "$1")
OUTPUT_APPIMAGE=$(realpath -m "$2")
test -f "$INPUT_APPIMAGE"

if [[ "$(uname -m)" != "x86_64" ]]; then
  echo "build-compat-appimage.sh currently supports x86_64 Linux build hosts." >&2
  exit 1
fi

WORK=$(mktemp -d)
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

cp "$INPUT_APPIMAGE" "$WORK/input.AppImage"
chmod +x "$WORK/input.AppImage"
(cd "$WORK" && ./input.AppImage --appimage-extract >/dev/null)
APPDIR="$WORK/squashfs-root"
test -x "$APPDIR/usr/bin/quark-drive-lite-tauri"

COMPAT_LIB="$APPDIR/usr/lib-compat"
COMPAT_EXEC="$APPDIR/usr/libexec-compat/webkit2gtk-4.1"
mkdir -p "$COMPAT_LIB" "$COMPAT_EXEC"

# Preserve the original Tauri AppRun for the native modern fast path.
if [[ -e "$APPDIR/AppRun" && ! -e "$APPDIR/AppRun.native" ]]; then
  mv "$APPDIR/AppRun" "$APPDIR/AppRun.native"
  chmod +x "$APPDIR/AppRun.native"
fi

# Find a real file path for a system shared library on Ubuntu 22.04 build host.
resolve_host_lib() {
  local name="$1" candidate
  for dir in /lib/x86_64-linux-gnu /usr/lib/x86_64-linux-gnu /lib64 /usr/lib64; do
    candidate="$dir/$name"
    if [[ -e "$candidate" ]]; then
      realpath "$candidate"
      return 0
    fi
  done
  return 1
}

copy_lib() {
  local name="$1" real
  if [[ -e "$COMPAT_LIB/$name" ]]; then
    return 0
  fi
  if real=$(resolve_host_lib "$name"); then
    cp -fL "$real" "$COMPAT_LIB/$name"
    chmod 755 "$COMPAT_LIB/$name"
    return 0
  fi
  return 1
}

# Core private runtime: dynamic loader, glibc family, C++ & GCC runtime.
# These are placed strictly in usr/lib-compat/ (never added to exported LD_LIBRARY_PATH).
CORE_COMPAT_LIBS=(
  ld-linux-x86-64.so.2
  libc.so.6
  libm.so.6
  libmvec.so.1
  libpthread.so.0
  libdl.so.2
  librt.so.1
  libresolv.so.2
  libnss_files.so.2
  libnss_dns.so.2
  libnss_compat.so.2
  libnss_hesiod.so.2
  libutil.so.1
  libanl.so.1
  libBrokenLocale.so.1
  libnsl.so.1
  libstdc++.so.6
  libgcc_s.so.1
)
for lib in "${CORE_COMPAT_LIBS[@]}"; do
  copy_lib "$lib" || true
done

for req in ld-linux-x86-64.so.2 libc.so.6 libm.so.6 libstdc++.so.6 libgcc_s.so.1; do
  if [[ ! -f "$COMPAT_LIB/$req" ]]; then
    echo "Missing required core compat library: $req" >&2
    exit 1
  fi
done

# Ensure WebKitGTK 4.1 helper processes and TLS/pixbuf plugins are present.
WEBKIT_LIBEXEC=""
for cand in /usr/lib/x86_64-linux-gnu/webkit2gtk-4.1 /usr/libexec/webkit2gtk-4.1; do
  if [[ -d "$cand" ]]; then
    WEBKIT_LIBEXEC="$cand"
    break
  fi
done

# Locate bundled or host WebKit helper directory.
REAL_WEBKIT_DIR="$APPDIR/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1"
if [[ ! -d "$REAL_WEBKIT_DIR" ]]; then
  REAL_WEBKIT_DIR="$APPDIR/usr/lib/webkit2gtk-4.1"
fi
if [[ ! -d "$REAL_WEBKIT_DIR" && -n "$WEBKIT_LIBEXEC" ]]; then
  mkdir -p "$APPDIR/usr/lib/webkit2gtk-4.1"
  cp -a "$WEBKIT_LIBEXEC"/. "$APPDIR/usr/lib/webkit2gtk-4.1/"
  REAL_WEBKIT_DIR="$APPDIR/usr/lib/webkit2gtk-4.1"
fi
if [[ ! -d "$REAL_WEBKIT_DIR" ]]; then
  echo "Could not locate webkit2gtk-4.1 helper binaries inside AppImage or host." >&2
  exit 1
fi

# Bundle GIO TLS module (libgiognutls.so) so HTTPS inside WebKitGTK works on legacy hosts.
HOST_GIO_MODULES="/usr/lib/x86_64-linux-gnu/gio/modules"
APP_GIO_MODULES="$APPDIR/usr/lib/gio/modules"
mkdir -p "$APP_GIO_MODULES"
if [[ -d "$HOST_GIO_MODULES" ]]; then
  for mod in libgiognutls.so libgiolibproxy.so libdconfsettings.so; do
    if [[ -f "$HOST_GIO_MODULES/$mod" && ! -f "$APP_GIO_MODULES/$mod" ]]; then
      cp -fL "$HOST_GIO_MODULES/$mod" "$APP_GIO_MODULES/$mod"
    fi
  done
fi

# Ensure GLib compiled schemas exist for GTK3/WebKit file dialogs on minimal containers.
if [[ -d /usr/share/glib-2.0/schemas && ! -f "$APPDIR/usr/share/glib-2.0/schemas/gschemas.compiled" ]]; then
  mkdir -p "$APPDIR/usr/share/glib-2.0/schemas"
  cp -rn /usr/share/glib-2.0/schemas/*.xml "$APPDIR/usr/share/glib-2.0/schemas/" 2>/dev/null || true
  if command -v glib-compile-schemas >/dev/null 2>&1; then
    glib-compile-schemas "$APPDIR/usr/share/glib-2.0/schemas"
  fi
fi

# Bundle gdk-pixbuf loaders (SVG/PNG/JPEG) so icons render cleanly without matching host loader ABI.
HOST_PIXBUF_DIR=$(find /usr/lib/x86_64-linux-gnu/gdk-pixbuf-2.0 -maxdepth 2 -type d -name loaders 2>/dev/null | head -n 1 || true)
APP_PIXBUF_LOADERS="$APPDIR/usr/lib/gdk-pixbuf-2.0/loaders"
if [[ -n "$HOST_PIXBUF_DIR" ]]; then
  mkdir -p "$APP_PIXBUF_LOADERS"
  cp -fL "$HOST_PIXBUF_DIR"/*.so "$APP_PIXBUF_LOADERS/" 2>/dev/null || true
fi

# Bundle minimal gconv modules for UTF-8 / GB18030 / ISO-8859-1 conversions under private glibc.
HOST_GCONV="/usr/lib/x86_64-linux-gnu/gconv"
if [[ -d "$HOST_GCONV" ]]; then
  mkdir -p "$APPDIR/usr/lib-compat/gconv"
  cp -fL "$HOST_GCONV/gconv-modules"* "$APPDIR/usr/lib-compat/gconv/" 2>/dev/null || true
  for mod in ISO8859-1.so UTF-16.so UTF-32.so UTF-7.so GB18030.so GBK.so UNICODE.so; do
    if [[ -f "$HOST_GCONV/$mod" ]]; then
      cp -fL "$HOST_GCONV/$mod" "$APPDIR/usr/lib-compat/gconv/"
    fi
  done
  if [[ -f "$HOST_GCONV/gconv-modules.cache" ]]; then
    cp -fL "$HOST_GCONV/gconv-modules.cache" "$APPDIR/usr/lib-compat/gconv/"
  fi
fi

# Ensure bubblewrap & xdg-dbus-proxy are bundled so WebKitGTK's sandbox works even on minimal/legacy hosts
# (linuxdeploy rewrites /usr/bin/bwrap -> ././/bin/bwrap relative to $APPDIR/usr without copying them).
for sandbox_tool in bwrap xdg-dbus-proxy; do
  if [[ ! -e "$APPDIR/usr/bin/$sandbox_tool" ]]; then
    host_tool=$(command -v "$sandbox_tool" || true)
    if [[ -n "$host_tool" && -x "$host_tool" ]]; then
      cp -fL "$host_tool" "$APPDIR/usr/bin/$sandbox_tool.real"
      chmod 755 "$APPDIR/usr/bin/$sandbox_tool.real"
      cat > "$APPDIR/usr/bin/$sandbox_tool" <<STWRAP
#!/bin/sh
HERE=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
APPDIR=\$(cd "\$HERE/../.." && pwd)
if [ "\${QDL_COMPAT_LOADER:-0}" = "1" ]; then
  exec "\$APPDIR/usr/lib-compat/ld-linux-x86-64.so.2" \\
    --inhibit-rpath "" \\
    --library-path "\$APPDIR/usr/lib:\$APPDIR/usr/lib/x86_64-linux-gnu:\$APPDIR/usr/lib-compat" \\
    "\$HERE/$sandbox_tool.real" "\$@"
fi
exec "\$HERE/$sandbox_tool.real" "\$@"
STWRAP
      chmod 755 "$APPDIR/usr/bin/$sandbox_tool"
    else
      echo "WARNING: host $sandbox_tool not found; install bubblewrap and xdg-dbus-proxy on the build host." >&2
    fi
  fi
done

# Bundle Mesa software EGL/DRI runtime (llvmpipe/swrast) so WebKitGTK 2.50+ Skia initializes
# EGL cleanly inside compat mode even on legacy/minimal hosts without matching Mesa drivers.
if copy_lib libEGL_mesa.so.0; then
  copy_lib libglapi.so.0 || true
  DRI_SRC=""
  for cand in /usr/lib/x86_64-linux-gnu/dri/swrast_dri.so /usr/lib64/dri/swrast_dri.so; do
    if [[ -e "$cand" ]]; then DRI_SRC=$(realpath "$cand"); break; fi
  done
  if [[ -n "$DRI_SRC" ]]; then
    mkdir -p "$COMPAT_LIB/dri"
    cp -fL "$DRI_SRC" "$COMPAT_LIB/dri/swrast_dri.so"
    chmod 755 "$COMPAT_LIB/dri/swrast_dri.so"
    ln -sf swrast_dri.so "$COMPAT_LIB/dri/kms_swrast_dri.so"
  else
    echo "WARNING: swrast_dri.so not found; install libgl1-mesa-dri on build host." >&2
  fi
else
  echo "WARNING: libEGL_mesa.so.0 not found; install libegl-mesa0 on build host." >&2
fi

# Bundle essential GTK/Pango/WebKit transitive dependencies that linuxdeploy omits
# except those in the host-ABI-safe allowlist (graphics drivers, etc. — and on legacy
# software-rendered compat mode we even bundle cairo/harfbuzz/freetype/fontconfig/X11 client
# libs if they are missing or require glibc > 2.28 on older hosts).
python3 - "$APPDIR" <<'PY'
import os, re, shutil, subprocess, sys

appdir = sys.argv[1]
usr_lib = os.path.join(appdir, "usr", "lib")
compat_lib = os.path.join(appdir, "usr", "lib-compat")
search_dirs = [
    usr_lib,
    compat_lib,
    "/lib/x86_64-linux-gnu",
    "/usr/lib/x86_64-linux-gnu",
    "/lib64",
    "/usr/lib64",
]

def find_host(name):
    for d in search_dirs[2:]:
        p = os.path.join(d, name)
        if os.path.exists(p):
            return os.path.realpath(p)
    return None

def bundled(name):
    for root in (usr_lib, compat_lib):
        if os.path.exists(os.path.join(root, name)):
            return True
    # Also check one level down (e.g., webkit2gtk-4.1/ or x86_64-linux-gnu/).
    for dirpath, _, files in os.walk(usr_lib):
        if name in files:
            return True
    return False

def needed_of(path):
    res = subprocess.run(["readelf", "-dW", path], capture_output=True, text=True)
    if res.returncode != 0:
        return []
    return re.findall(r"\(NEEDED\).*?\[([^\]]+)\]", res.stdout)

def is_elf(path):
    try:
        with open(path, "rb") as f:
            return f.read(4) == b"\x7fELF"
    except OSError:
        return False

# Wait: in compat mode we run under Ubuntu 22.04's ld-linux-x86-64.so.2.
# ANY host library loaded into the same process MUST NOT require symbols newer than
# Ubuntu 22.04 glibc, AND conversely if we load a host library that pulls in host glibc
# it would conflict! In practice, ld-linux's --library-path ensures all DT_NEEDED libs
# found in usr/lib and usr/lib-compat are satisfied from the bundle!
# Therefore, make the closure COMPLETE (including libX11, libGL, libEGL, libdbus, etc.)
# except ld-linux / libc / libm / etc. which are already copied into usr/lib-compat!
# Wait: what about libvulkan/libEGL host drivers loaded via dlopen?
# Compat mode disables DMA-BUF & GPU compositing (WEBKIT_DISABLE_DMABUF_RENDERER=1,
# WEBKIT_DISABLE_COMPOSITING_MODE=1), so WebKitGTK uses pure CPU/Cairo/X11 rendering
# and never needs host Mesa DRI plugins (avoiding dual-libc crash!).
queue = []
for root in (os.path.join(appdir, "usr", "bin"), usr_lib, compat_lib):
    if not os.path.isdir(root):
        continue
    for dp, _, files in os.walk(root):
        for fn in files:
            fp = os.path.join(dp, fn)
            if not os.path.islink(fp) and os.path.isfile(fp) and is_elf(fp):
                queue.append(fp)

seen_files = set(os.path.realpath(p) for p in queue)
copied = []
missing = set()
while queue:
    fp = queue.pop()
    for dep in needed_of(fp):
        if dep.startswith("ld-linux"):
            continue
        if bundled(dep):
            continue
        host_p = find_host(dep)
        if not host_p:
            missing.add(dep)
            continue
        dst = os.path.join(compat_lib, dep)
        shutil.copy2(host_p, dst)
        os.chmod(dst, 0o755)
        copied.append(dep)
        rp = os.path.realpath(dst)
        if rp not in seen_files:
            seen_files.add(rp)
            queue.append(dst)

print(f"Compat closure added {len(copied)} libraries to usr/lib-compat/")
if missing:
    print("WARNING: unresolved DT_NEEDED:", sorted(missing), file=sys.stderr)
    sys.exit(1)
PY

# Create WebKit helper wrappers (both under usr/libexec-compat/ AND in-place dual-mode wrappers
# under $REL_WEBKIT_DIR because linuxdeploy rewrites libwebkit's path to ././/lib/.../webkit2gtk-4.1).
REL_WEBKIT_DIR="${REAL_WEBKIT_DIR#$APPDIR/}"
for helper in "$REAL_WEBKIT_DIR"/*; do
  [[ -f "$helper" && -x "$helper" ]] || continue
  base=$(basename "$helper")
  case "$base" in *.real) continue ;; esac
  # Copy to .real once and replace original with dual-mode wrapper.
  if [[ ! -e "$helper.real" ]]; then
    mv "$helper" "$helper.real"
    cat > "$helper" <<INPLACE
#!/bin/sh
HERE=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
APPDIR=\$(cd "\$HERE/../../../.." && pwd)
if [ "\${QDL_COMPAT_LOADER:-0}" = "1" ]; then
  exec "\$APPDIR/usr/lib-compat/ld-linux-x86-64.so.2" \\
    --inhibit-rpath "" \\
    --library-path "\$APPDIR/usr/lib:\$APPDIR/usr/lib/x86_64-linux-gnu:\$APPDIR/usr/lib/webkit2gtk-4.1:\$APPDIR/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1:\$APPDIR/usr/lib-compat" \\
    "\$HERE/$base.real" "\$@"
fi
exec "\$HERE/$base.real" "\$@"
INPLACE
    chmod 755 "$helper"
  fi
  cat > "$COMPAT_EXEC/$base" <<WRAPPER
#!/bin/sh
HERE=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
APPDIR=\$(cd "\$HERE/../../.." && pwd)
exec "\$APPDIR/usr/lib-compat/ld-linux-x86-64.so.2" \\
  --inhibit-rpath "" \\
  --library-path "\$APPDIR/usr/lib:\$APPDIR/usr/lib/x86_64-linux-gnu:\$APPDIR/usr/lib/webkit2gtk-4.1:\$APPDIR/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1:\$APPDIR/usr/lib-compat" \\
  "\$APPDIR/$REL_WEBKIT_DIR/$base.real" "\$@"
WRAPPER
  chmod 755 "$COMPAT_EXEC/$base"
done

# Write dual-mode AppRun launcher.
cat > "$APPDIR/AppRun" <<'APPRUN'
#!/bin/sh
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APPDIR="$HERE"
export APPDIR

need_compat=0
if [ "${QDL_FORCE_COMPAT_LOADER:-0}" = "1" ]; then
  need_compat=1
else
  # 1. Check host glibc version (require >= 2.35 for native fast path).
  glibc_ver=""
  if command -v getconf >/dev/null 2>&1; then
    glibc_ver=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}' || true)
  fi
  if [ -z "$glibc_ver" ] && command -v ldd >/dev/null 2>&1; then
    glibc_ver=$(ldd --version 2>/dev/null | head -n 1 | grep -oE '[0-9]+\.[0-9]+' | head -n 1 || true)
  fi
  if [ -z "$glibc_ver" ]; then
    need_compat=1
  else
    glibc_major=$(printf '%s' "$glibc_ver" | cut -d. -f1)
    glibc_minor=$(printf '%s' "$glibc_ver" | cut -d. -f2)
    if [ "${glibc_major:-0}" -lt 2 ] || { [ "${glibc_major:-0}" -eq 2 ] && [ "${glibc_minor:-0}" -lt 35 ]; }; then
      need_compat=1
    fi
  fi

  # 2. Check host libstdc++.so.6 exposes GLIBCXX_3.4.30 (required by bundled WebKitGTK/ICU).
  if [ "$need_compat" -eq 0 ]; then
    found_cxx=0
    for cand in /lib/x86_64-linux-gnu/libstdc++.so.6 /usr/lib/x86_64-linux-gnu/libstdc++.so.6 /lib64/libstdc++.so.6 /usr/lib64/libstdc++.so.6; do
      if [ -r "$cand" ]; then
        if grep -q 'GLIBCXX_3\.4\.30' "$cand" 2>/dev/null; then
          found_cxx=1
          break
        fi
      fi
    done
    if [ "$found_cxx" -eq 0 ]; then
      need_compat=1
    fi
  fi

  # 3. Check minimal hosts missing libwayland-client.so.0 (bundled inside usr/lib-compat/).
  if [ "$need_compat" -eq 0 ]; then
    found_wl=0
    for cand in /lib/x86_64-linux-gnu/libwayland-client.so.0 /usr/lib/x86_64-linux-gnu/libwayland-client.so.0 /lib64/libwayland-client.so.0 /usr/lib64/libwayland-client.so.0; do
      if [ -e "$cand" ]; then
        found_wl=1
        break
      fi
    done
    if [ "$found_wl" -eq 0 ]; then
      need_compat=1
    fi
  fi
fi

# linuxdeploy patches libwebkit2gtk-4.1's paths to ././/bin/bwrap and ././/lib/.../webkit2gtk-4.1
# relative to $APPDIR/usr, so switch working directory there before launching either mode.
cd "$APPDIR/usr"

if [ "$need_compat" -eq 0 ] && [ -x "$APPDIR/AppRun.native" ]; then
  exec "$APPDIR/AppRun.native" "$@"
fi

# Compat path: isolated private dynamic linker + software-rendered WebKitGTK.
# Intentionally do NOT export usr/lib-compat into LD_LIBRARY_PATH so child host tools stay clean.
unset LD_LIBRARY_PATH

export QDL_COMPAT_LOADER=1
export WEBKIT_EXEC_PATH="$APPDIR/usr/libexec-compat/webkit2gtk-4.1"
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export WEBKIT_DISABLE_COMPOSITING_MODE=1
export GTK_DATA_PREFIX="$APPDIR"
export GTK_EXE_PREFIX="$APPDIR/usr"
export GTK_THEME="${APPIMAGE_GTK_THEME:-Adwaita:light}"
export GIO_EXTRA_MODULES="$APPDIR/usr/lib/gio/modules"
export GIO_MODULE_DIR="$APPDIR/usr/lib/gio/modules"
export GSETTINGS_SCHEMA_DIR="$APPDIR/usr/share/glib-2.0/schemas"
if [ -f "$APPDIR/usr/lib/gtk-3.0/3.0.0/immodules.cache" ]; then
  export GTK_IM_MODULE_FILE="$APPDIR/usr/lib/gtk-3.0/3.0.0/immodules.cache"
fi
if [ -d "$APPDIR/usr/lib-compat/gconv" ]; then
  export GCONV_PATH="$APPDIR/usr/lib-compat/gconv"
fi

# Generate a relocatable Mesa software EGL ICD JSON pointing at the bundled libEGL_mesa.so.0.
if [ -f "$APPDIR/usr/lib-compat/libEGL_mesa.so.0" ] && [ -d "$APPDIR/usr/lib-compat/dri" ]; then
  uid=$(id -u 2>/dev/null || echo 0)
  mesa_dir="${XDG_RUNTIME_DIR:-/tmp}/qdl-mesa-$uid"
  if mkdir -p "$mesa_dir" 2>/dev/null && chmod 700 "$mesa_dir" 2>/dev/null; then
    esc_lib=$(printf '%s' "$APPDIR/usr/lib-compat/libEGL_mesa.so.0" | sed 's/\\/\\\\/g; s/"/\\"/g')
    mesa_json="$mesa_dir/50_mesa.json"
    mesa_tmp="$mesa_dir/50_mesa.json.$$"
    if printf '{\n  "file_format_version": "1.0.0",\n  "ICD": {\n    "library_path": "%s"\n  }\n}\n' "$esc_lib" > "$mesa_tmp" 2>/dev/null \
      && mv -f "$mesa_tmp" "$mesa_json" 2>/dev/null; then
      export __EGL_VENDOR_LIBRARY_FILENAMES="$mesa_json"
    else
      rm -f "$mesa_tmp" 2>/dev/null || true
    fi
  fi
  export LIBGL_DRIVERS_PATH="$APPDIR/usr/lib-compat/dri"
  export LIBGL_ALWAYS_SOFTWARE=1
  export GALLIUM_DRIVER=llvmpipe
fi
export WEBKIT_SKIA_ENABLE_CPU_RENDERING=1
export GDK_GL=disable

# Generate a relocatable gdk-pixbuf loaders.cache pointing at this AppDir mount
# inside a deterministic 0700 per-user directory so repeated launches never leak temp dirs.
if [ -d "$APPDIR/usr/lib/gdk-pixbuf-2.0/loaders" ] && [ -x "$APPDIR/usr/bin/gdk-pixbuf-query-loaders" ]; then
  uid=$(id -u 2>/dev/null || echo 0)
  cache_dir="${XDG_RUNTIME_DIR:-/tmp}/qdl-pixbuf-$uid"
  if mkdir -p "$cache_dir" 2>/dev/null && chmod 700 "$cache_dir" 2>/dev/null; then
    cache_file="$cache_dir/loaders.cache"
    cache_tmp="$cache_dir/loaders.cache.$$"
    if "$APPDIR/usr/lib-compat/ld-linux-x86-64.so.2" \
      --inhibit-rpath "" \
      --library-path "$APPDIR/usr/lib:$APPDIR/usr/lib-compat" \
      "$APPDIR/usr/bin/gdk-pixbuf-query-loaders" "$APPDIR/usr/lib/gdk-pixbuf-2.0/loaders"/*.so \
      > "$cache_tmp" 2>/dev/null && mv -f "$cache_tmp" "$cache_file" 2>/dev/null; then
      export GDK_PIXBUF_MODULE_FILE="$cache_file"
    else
      rm -f "$cache_tmp" 2>/dev/null || true
    fi
  fi
fi

# Point WebKit/GTK at bundled XDG data so MIME/icons/schemas resolve on minimal systems.
export XDG_DATA_DIRS="$APPDIR/usr/share:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
export GTK_PATH="$APPDIR/usr/lib/gtk-3.0"

exec "$APPDIR/usr/lib-compat/ld-linux-x86-64.so.2" \
  --inhibit-rpath "" \
  --library-path "$APPDIR/usr/lib:$APPDIR/usr/lib/x86_64-linux-gnu:$APPDIR/usr/lib/webkit2gtk-4.1:$APPDIR/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1:$APPDIR/usr/lib-compat" \
  "$APPDIR/usr/bin/quark-drive-lite-tauri" "$@"
APPRUN
chmod 755 "$APPDIR/AppRun"

# Copy gdk-pixbuf-query-loaders so loaders.cache can be built using the bundled ABI at runtime.
for ql in /usr/lib/x86_64-linux-gnu/gdk-pixbuf-2.0/gdk-pixbuf-query-loaders /usr/bin/gdk-pixbuf-query-loaders; do
  if [[ -x "$ql" ]]; then
    cp -fL "$ql" "$APPDIR/usr/bin/gdk-pixbuf-query-loaders"
    chmod 755 "$APPDIR/usr/bin/gdk-pixbuf-query-loaders"
    break
  fi
done

# Ensure appimagetool is available (prefer cached Tauri tool, else download official release).
APPIMAGETOOL=""
if command -v appimagetool >/dev/null 2>&1; then
  APPIMAGETOOL=$(command -v appimagetool)
else
  for cand in "$HOME/.cache/tauri/appimagetool-x86_64.AppImage" "$HOME/.cache/tauri/"*appimagetool*; do
    if [[ -f "$cand" ]]; then
      APPIMAGETOOL="$cand"
      break
    fi
  done
fi
if [[ -z "$APPIMAGETOOL" ]]; then
  APPIMAGETOOL="$WORK/appimagetool-x86_64.AppImage"
  curl -fsSL "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage" -o "$APPIMAGETOOL"
fi
chmod +x "$APPIMAGETOOL"

# Normalize permissions because --appimage-extract creates 0700 directories under root.
chmod -R a+rX "$APPDIR"
chmod a+rx "$APPDIR/AppRun" "$APPDIR/AppRun.native" "$COMPAT_EXEC"/*

# Download static type-2 AppImage runtime if available or let appimagetool use its embedded static runtime.
mkdir -p "$(dirname "$OUTPUT_APPIMAGE")"
ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$APPIMAGETOOL" --no-appstream "$APPDIR" "$OUTPUT_APPIMAGE"
chmod 755 "$OUTPUT_APPIMAGE"
echo "Built Universal Smart-Loader AppImage: $OUTPUT_APPIMAGE ($(du -h "$OUTPUT_APPIMAGE" | cut -f1))"
