#!/usr/bin/env bash
# Containerized Linux backward-compatibility runtime verifier.
# Modes:
#   bash scripts/linux-compat-container-test.sh web <image> <platform> <archive.tar.gz> [bare_tls=0|1]
#   bash scripts/linux-compat-container-test.sh deb <image> <platform> <package.deb>
#   bash scripts/linux-compat-container-test.sh rpm <image> <platform> <package.rpm>
#   bash scripts/linux-compat-container-test.sh appimage <image> <platform> <package.AppImage> [force_compat=0|1]
set -euo pipefail

MODE=${1:?mode required}
IMAGE=${2:?image required}
PLATFORM=${3:?platform required}
ARTIFACT=$(realpath "${4:?artifact required}")
EXTRA=${5:-0}

ARTIFACT_DIR=$(dirname "$ARTIFACT")
ARTIFACT_NAME=$(basename "$ARTIFACT")

case "$MODE" in
  web)
    docker run --rm --platform "$PLATFORM" \
      -v "$ARTIFACT_DIR:/in:ro" \
      -e IMAGE_NAME="$IMAGE" \
      -e PLATFORM_NAME="$PLATFORM" \
      -e ARTIFACT_NAME="$ARTIFACT_NAME" \
      -e BARE_TLS="$EXTRA" \
      -e EXPECT_PROPRIETARY="${QDL_EXPECT_PROPRIETARY:-1}" \
      "$IMAGE" sh -eu -c '
        os_id=$(grep -E "^PRETTY_NAME=" /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d "\"" || uname -s)
        libc_info=$(ldd --version 2>&1 | head -n 1 || true)
        printf "[INFO] image=%s os=%s arch=%s libc=%s\n" "$IMAGE_NAME" "$os_id" "$(uname -m)" "$libc_info"

        # Ensure python3 is available ONLY for the test client harness (quark-web itself needs zero deps).
        if ! command -v python3 >/dev/null 2>&1; then
          if command -v apt-get >/dev/null 2>&1; then
            export DEBIAN_FRONTEND=noninteractive
            if grep -qE "buster|bullseye" /etc/os-release 2>/dev/null; then
              sed -i "s|deb.debian.org/debian-security|archive.debian.org/debian-security|g; s|security.debian.org/debian-security|archive.debian.org/debian-security|g; s|deb.debian.org/debian|archive.debian.org/debian|g; /buster-updates/d; /bullseye-updates/d" /etc/apt/sources.list
            fi
            apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 >/dev/null
          elif command -v dnf >/dev/null 2>&1; then
            dnf -y -q install python3 >/dev/null
          elif command -v apk >/dev/null 2>&1; then
            apk add --no-cache python3 >/dev/null
          fi
        fi

        if ! command -v su >/dev/null 2>&1; then
          if command -v dnf >/dev/null 2>&1; then
            dnf -y -q install util-linux >/dev/null
          elif command -v apt-get >/dev/null 2>&1; then
            apt-get install -y -qq --no-install-recommends util-linux >/dev/null
          fi
        fi

        if command -v useradd >/dev/null 2>&1; then
          id qdltest >/dev/null 2>&1 || useradd -m -s /bin/sh qdltest
        else
          id qdltest >/dev/null 2>&1 || adduser -D -s /bin/sh qdltest
        fi

        # Extract into a Chinese + space path owned by non-root user.
        app_dir="/tmp/夸克 测试/运行 目录"
        profile_dir="/tmp/夸克 测试/配置 目录"
        mkdir -p "$app_dir" "$profile_dir"
        tar -xzf "/in/$ARTIFACT_NAME" -C "$app_dir"
        chmod 755 "$app_dir/quark-web"
        chown -R qdltest "/tmp/夸克 测试"

        cat > "$profile_dir/source.bin" <<EOF
source fixture
EOF
        cat > "$profile_dir/transfer-tasks.json" <<EOF
[{"id":"compat-fixture","kind":"upload","name":"source.bin","status":"paused","size":15,"transferred":0,"createdAt":1,"updatedAt":1,"attempts":0,"localPath":"$profile_dir/source.bin","checkpoint":{}}]
EOF
        chown qdltest "$profile_dir/source.bin" "$profile_dir/transfer-tasks.json"

        # Test HTTP, CSRF/Host guard, Auth, RPC, proprietary engine flag, and resume fixture as non-root.
        su -s /bin/sh qdltest -c "
          set -eu
          export QK_PROFILE_DIR=\"$profile_dir\"
          export QDL_WEB_PORT=18787
          export HTTP_PROXY=\"http://127.0.0.1:9\" HTTPS_PROXY=\"http://127.0.0.1:9\" ALL_PROXY=\"http://127.0.0.1:9\" NO_PROXY=\"localhost,127.0.0.1,::1\"
          cd \"$app_dir\"
          \"$app_dir/quark-web\" >/tmp/qdl-web.out 2>/tmp/qdl-web.err &
          pid=\$!
          trap \"kill \$pid 2>/dev/null || true; wait \$pid 2>/dev/null || true\" EXIT
          i=0
          while [ \$i -lt 60 ]; do
            if [ -f \"$profile_dir/web-access.key\" ] && grep -q \"127.0.0.1:18787\" /tmp/qdl-web.out 2>/dev/null; then
              break
            fi
            kill -0 \$pid 2>/dev/null || { cat /tmp/qdl-web.err; exit 1; }
            i=\$((i + 1))
            sleep 0.1
          done
          test -f \"$profile_dir/web-access.key\"
          key=\$(tr -d \"\\r\\n\" < \"$profile_dir/web-access.key\")
          if grep -q \"\$key\" /tmp/qdl-web.out; then
            echo \"FAIL: access key leaked to stdout\" >&2; exit 1
          fi
          python3 - \"\$key\" <<PYEOF
import json, os, sys, urllib.request, urllib.error, http.cookiejar
key = sys.argv[1]
base = \"http://127.0.0.1:18787\"
body = urllib.request.urlopen(base + \"/\").read().decode(\"utf-8\")
assert \"web-bridge.js\" in body, \"missing web-bridge.js\"
try:
    req = urllib.request.Request(base + \"/api/rpc\", data=b\"{\\\"method\\\":\\\"app.info\\\"}\", headers={\"Content-Type\":\"application/json\",\"Origin\":base})
    urllib.request.urlopen(req)
    raise AssertionError(\"expected 401\")
except urllib.error.HTTPError as e:
    assert e.code == 401, e.code
try:
    req = urllib.request.Request(base + \"/\", headers={\"Host\":\"external.invalid\"})
    urllib.request.urlopen(req)
    raise AssertionError(\"expected 403\")
except urllib.error.HTTPError as e:
    assert e.code == 403, e.code
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
req = urllib.request.Request(base + \"/api/access\", data=json.dumps({\"key\":key}).encode(), headers={\"Content-Type\":\"application/json\",\"Origin\":base})
assert op.open(req).status == 200
def rpc(m, p=None):
    r = urllib.request.Request(base + \"/api/rpc\", data=json.dumps({\"method\":m,\"params\":p or {}}).encode(), headers={\"Content-Type\":\"application/json\",\"Origin\":base})
    return json.loads(op.open(r).read().decode())
info = rpc(\"app.info\")[\"result\"]
assert info[\"runtime\"] == \"Web + Rust\", info
if os.environ.get(\"EXPECT_PROPRIETARY\", \"1\") == \"1\":
    assert info.get(\"engineKind\") != \"public-stub\", f\"unexpected stub engine: {info}\"
sync = rpc(\"transfer.sync\")[\"result\"]
assert sync[\"tasks\"][0][\"id\"] == \"compat-fixture\" and sync[\"tasks\"][0][\"status\"] == \"paused\", sync
assert rpc(\"settings.set\", {\"theme\":\"dark\"})[\"result\"][\"theme\"] == \"dark\"
assert rpc(\"settings.get\")[\"result\"][\"theme\"] == \"dark\"
print(\"WEB_RPC_OK\", info[\"runtime\"], info.get(\"engineKind\", \"proprietary\"))
PYEOF
        "

        if [ "$BARE_TLS" = "1" ]; then
          # Remove system CA bundles inside this throwaway container to prove embedded webpki-roots works.
          rm -rf /etc/ssl/certs/* /etc/ssl/cert.pem /usr/share/ca-certificates 2>/dev/null || true
          echo "[INFO] Removed system CA bundles — verifying DNS + HTTPS TLS via embedded webpki-roots"
          su -s /bin/sh qdltest -c "
            set -eu
            export QK_PROFILE_DIR=\"/tmp/夸克 测试/tls 配置\"
            mkdir -p \"\$QK_PROFILE_DIR\"
            export QDL_WEB_PORT=18788
            \"$app_dir/quark-web\" >/tmp/qdl-tls.out 2>/tmp/qdl-tls.err &
            pid=\$!
            trap \"kill \$pid 2>/dev/null || true; wait \$pid 2>/dev/null || true\" EXIT
            i=0
            while [ \$i -lt 60 ]; do
              [ -f \"\$QK_PROFILE_DIR/web-access.key\" ] && grep -q \"127.0.0.1:18788\" /tmp/qdl-tls.out 2>/dev/null && break
              kill -0 \$pid 2>/dev/null || { cat /tmp/qdl-tls.err; exit 1; }
              i=\$((i + 1)); sleep 0.1
            done
            key=\$(tr -d \"\\r\\n\" < \"\$QK_PROFILE_DIR/web-access.key\")
            python3 - \"\$key\" <<PYEOF
import json, sys, urllib.request, http.cookiejar
key = sys.argv[1]
base = \"http://127.0.0.1:18788\"
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
req = urllib.request.Request(base + \"/api/access\", data=json.dumps({\"key\":key}).encode(), headers={\"Content-Type\":\"application/json\",\"Origin\":base})
op.open(req)
req = urllib.request.Request(base + \"/api/rpc\", data=json.dumps({\"method\":\"auth.qrStart\",\"params\":{}}).encode(), headers={\"Content-Type\":\"application/json\",\"Origin\":base})
resp = json.loads(op.open(req, timeout=20).read().decode())
assert \"result\" in resp and resp[\"result\"].get(\"qrSvg\"), f\"TLS QR failed: {resp}\"
print(\"WEB_BARE_TLS_QR_OK svg_len=\" + str(len(resp[\"result\"][\"qrSvg\"])))
PYEOF
          "
        fi
        printf "PASS web %s (%s)\n" "$IMAGE_NAME" "$PLATFORM_NAME"
      '
    ;;

  deb)
    docker run --rm --platform "$PLATFORM" \
      -v "$ARTIFACT_DIR:/in:ro" \
      -v "$PWD/scripts/linux-package-smoke.sh:/smoke.sh:ro" \
      -e IMAGE_NAME="$IMAGE" \
      -e PLATFORM_NAME="$PLATFORM" \
      -e ARTIFACT_NAME="$ARTIFACT_NAME" \
      "$IMAGE" bash -euo pipefail -c '
        export DEBIAN_FRONTEND=noninteractive
        apt-get update -qq
        apt-get install -y -qq --no-install-recommends xvfb xauth dbus-x11 openbox xdotool wmctrl imagemagick desktop-file-utils fonts-noto-cjk ca-certificates libgl1-mesa-dri >/dev/null
        apt-get install -y -qq "/in/$ARTIFACT_NAME" >/dev/null
        pkg=$(dpkg-deb -f "/in/$ARTIFACT_NAME" Package)
        desktop=$(dpkg -L "$pkg" | awk "/[.]desktop$/")
        desktop-file-validate "$desktop"
        useradd -m -s /bin/bash qdltest
        su - qdltest -c "
          set -euo pipefail
          export LANG=C.UTF-8 LC_ALL=C.UTF-8
          export QK_PROFILE_DIR=\"/tmp/夸克 测试/配置 目录\"
          mkdir -p \"\$QK_PROFILE_DIR\"
          export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 NO_PROXY=localhost,127.0.0.1,::1
          dbus-run-session -- xvfb-run -a bash /smoke.sh /usr/bin/quark-drive-lite-tauri /tmp/deb-smoke.png
        "
        test -s /tmp/deb-smoke.png
        apt-get remove -y -qq "$pkg" >/dev/null
        test ! -e /usr/bin/quark-drive-lite-tauri
        printf "PASS deb %s (%s)\n" "$IMAGE_NAME" "$PLATFORM_NAME"
      '
    ;;

  rpm)
    docker run --rm --platform "$PLATFORM" \
      -v "$ARTIFACT_DIR:/in:ro" \
      -v "$PWD/scripts/linux-package-smoke.sh:/smoke.sh:ro" \
      -e IMAGE_NAME="$IMAGE" \
      -e PLATFORM_NAME="$PLATFORM" \
      -e ARTIFACT_NAME="$ARTIFACT_NAME" \
      "$IMAGE" bash -euo pipefail -c '
        dnf -y -q install xorg-x11-server-Xvfb dbus-x11 openbox xdotool wmctrl ImageMagick desktop-file-utils google-noto-sans-cjk-sc-fonts ca-certificates procps-ng shadow-utils util-linux "/in/$ARTIFACT_NAME" >/dev/null
        desktop-file-validate /usr/share/applications/*.desktop
        useradd -m -s /bin/bash qdltest
        su - qdltest -c "
          set -euo pipefail
          export LANG=C.UTF-8 LC_ALL=C.UTF-8
          export QK_PROFILE_DIR=\"/tmp/夸克 测试/配置 目录\"
          mkdir -p \"\$QK_PROFILE_DIR\"
          export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 NO_PROXY=localhost,127.0.0.1,::1
          dbus-run-session -- xvfb-run -a bash /smoke.sh /usr/bin/quark-drive-lite-tauri /tmp/rpm-smoke.png
        "
        test -s /tmp/rpm-smoke.png
        dnf -y -q remove quark-drive-lite >/dev/null
        test ! -e /usr/bin/quark-drive-lite-tauri
        printf "PASS rpm %s (%s)\n" "$IMAGE_NAME" "$PLATFORM_NAME"
      '
    ;;

  appimage)
    docker run --rm --platform "$PLATFORM" \
      -v "$ARTIFACT_DIR:/in:ro" \
      -v "$PWD/scripts/linux-package-smoke.sh:/smoke.sh:ro" \
      -e IMAGE_NAME="$IMAGE" \
      -e PLATFORM_NAME="$PLATFORM" \
      -e ARTIFACT_NAME="$ARTIFACT_NAME" \
      -e FORCE_COMPAT="$EXTRA" \
      "$IMAGE" sh -eu -c '
        if command -v apt-get >/dev/null 2>&1; then
          export DEBIAN_FRONTEND=noninteractive
          if grep -qE "buster|bullseye" /etc/os-release 2>/dev/null; then
            sed -i "s|deb.debian.org/debian-security|archive.debian.org/debian-security|g; s|security.debian.org/debian-security|archive.debian.org/debian-security|g; s|deb.debian.org/debian|archive.debian.org/debian|g; /buster-updates/d; /bullseye-updates/d" /etc/apt/sources.list
          fi
          apt-get update -qq
          apt-get install -y -qq --no-install-recommends xvfb xauth dbus-x11 openbox xdotool wmctrl imagemagick fonts-noto-cjk ca-certificates procps >/dev/null
        elif command -v dnf >/dev/null 2>&1; then
          dnf -y -q install epel-release >/dev/null 2>&1 || true
          dnf -y -q install xorg-x11-server-Xvfb dbus-x11 openbox xdotool wmctrl ImageMagick ca-certificates procps-ng which >/dev/null
          dnf -y -q install google-noto-sans-cjk-sc-fonts >/dev/null 2>&1 || true
        fi
        if ! command -v useradd >/dev/null 2>&1 && command -v dnf >/dev/null 2>&1; then
          dnf -y -q install shadow-utils util-linux >/dev/null
        fi
        useradd -m -s /bin/sh qdltest
        app_dir="/tmp/夸克 测试/App 目录"
        mkdir -p "$app_dir"
        cp "/in/$ARTIFACT_NAME" "$app_dir/QuarkDriveLite.AppImage"
        chmod 755 "$app_dir/QuarkDriveLite.AppImage"
        chown -R qdltest "/tmp/夸克 测试"
        su -s /bin/bash qdltest -c "
          set -euo pipefail
          export LANG=C.UTF-8 LC_ALL=C.UTF-8
          export APPIMAGE_EXTRACT_AND_RUN=1
          export QDL_FORCE_COMPAT_LOADER=\"$FORCE_COMPAT\"
          export QK_PROFILE_DIR=\"/tmp/夸克 测试/配置 目录\"
          mkdir -p \"\$QK_PROFILE_DIR\"
          export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 NO_PROXY=localhost,127.0.0.1,::1
          dbus-run-session -- xvfb-run -a bash /smoke.sh \"$app_dir/QuarkDriveLite.AppImage\" /tmp/appimage-smoke.png
        "
        test -s /tmp/appimage-smoke.png
        printf "PASS appimage %s (%s) force_compat=%s\n" "$IMAGE_NAME" "$PLATFORM_NAME" "$FORCE_COMPAT"
      '
    ;;

  *)
    echo "Unknown mode: $MODE" >&2
    exit 1
    ;;
esac
