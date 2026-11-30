#!/usr/bin/env bash
# Builds the on-demand Android arm64 XFCE4 (Hermes Desktop appearance) + TigerVNC +
# noVNC + Epiphany Browser overlay tarball without host emulation.
#
# Usage:
#   scripts/build-android-xfce-layer.sh
set -euo pipefail

REPO_ROOT="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
# Package extraction/compilation must use a case-sensitive Linux filesystem.
# macOS would collapse the distinct Thunar/thunar paths from Ubuntu packages.
if [[ "$(uname -s)" != Linux || "$(uname -m)" != aarch64 ]]; then
  docker build --platform linux/arm64 -t personal-agent-xfce-builder:ubuntu24 "$REPO_ROOT/dsh-cli/packages/xfce-control/image/theme"
  exec docker run --rm --platform linux/arm64 \
    -v "$REPO_ROOT:/repo" -w /repo \
    -e XFCE_WORK_DIR=/tmp/pa-xfce-build \
    -e "XFCE_OUTPUT_SUBDIR=${XFCE_OUTPUT_SUBDIR:-}" \
    -e "XFCE_OVERLAY_VERSION=${XFCE_OVERLAY_VERSION:-24.04-xfce-hermes.3}" \
    -e "XFCE_BUILD_JOBS=${XFCE_BUILD_JOBS:-4}" \
    -e "UBUNTU_PORTS=${UBUNTU_PORTS:-https://mirrors.tuna.tsinghua.edu.cn/ubuntu-ports}" \
    personal-agent-xfce-builder:ubuntu24 bash scripts/build-android-xfce-layer.sh
fi
CACHE_DIR="$REPO_ROOT/app/mobile/dist/.cache"
WORK_DIR="${XFCE_WORK_DIR:-$REPO_ROOT/app/mobile/dist/.work-xfce-arm64}"
DIST_DIR="$REPO_ROOT/app/mobile/dist${XFCE_OUTPUT_SUBDIR:+/$XFCE_OUTPUT_SUBDIR}"
XFCE_OVERLAY_VERSION="${XFCE_OVERLAY_VERSION:-24.04-xfce-hermes.3}"
UBUNTU_PORTS="${UBUNTU_PORTS:-https://mirrors.tuna.tsinghua.edu.cn/ubuntu-ports}"
mkdir -p "$CACHE_DIR/ubuntu" "$DIST_DIR"

fetch() {
  local url="$1" dest="$2"
  if [[ -f "$dest" ]]; then return 0; fi
  echo "[xfce-layer] Downloading $url"
  curl -fL --retry 3 --connect-timeout 20 -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
}

extract_deb_data() {
  local deb="$1" dest="$2"
  mkdir -p "$dest"
  # dpkg-deb supports Ubuntu's zstd-compressed payload without a zstd CLI.
  dpkg-deb --fsys-tarfile "$deb" | tar -xf - -C "$dest"
}

rm -rf "$WORK_DIR" && mkdir -p "$WORK_DIR/overlay"

# 1. Ensure Ubuntu 24.04 arm64 package indexes are cached
fetch "$UBUNTU_PORTS/dists/noble/main/binary-arm64/Packages.xz" "$CACHE_DIR/ubuntu/noble-main.Packages.xz"
fetch "$UBUNTU_PORTS/dists/noble/universe/binary-arm64/Packages.xz" "$CACHE_DIR/ubuntu/noble-universe.Packages.xz"

# 2. Extract base dpkg status from existing ubuntu-base tarball so we skip already-installed packages
BASE_TAR="$(ls "$CACHE_DIR"/ubuntu-base-*-arm64.tar.gz 2>/dev/null | head -n 1 || true)"
BASE_STATUS="$WORK_DIR/base-dpkg-status"
if [[ -n "$BASE_TAR" && -f "$BASE_TAR" ]]; then
  tar -xzf "$BASE_TAR" -O ./var/lib/dpkg/status > "$BASE_STATUS" 2>/dev/null \
    || tar -xzf "$BASE_TAR" -O var/lib/dpkg/status > "$BASE_STATUS" 2>/dev/null \
    || : > "$BASE_STATUS"
else
  : > "$BASE_STATUS"
fi

# 3. Resolve XFCE + TigerVNC + noVNC + Epiphany Browser + CJK font + X11 automation tools
DEB_LIST_FILE="$WORK_DIR/xfce-debs.txt"
python3 - "$BASE_STATUS" \
  "$CACHE_DIR/ubuntu/noble-main.Packages.xz" \
  "$CACHE_DIR/ubuntu/noble-universe.Packages.xz" \
  "$DEB_LIST_FILE" <<'PY'
import lzma, re, sys

status_path, main_xz, univ_xz, out_path = sys.argv[1:5]
want = [
    # XFCE core & apps
    "xfce4-session",
    "xfwm4",
    "xfce4-panel",
    "xfdesktop4",
    "xfce4-settings",
    "xfce4-terminal",
    "xfce4-whiskermenu-plugin",
    "thunar",
    "mousepad",
    # VNC + noVNC + DBus
    "tigervnc-standalone-server",
    "tigervnc-common",
    "dbus-x11",
    "novnc",
    "websockify",
    "python3-websockify",
    # Browser (non-snap WebKitGTK)
    "epiphany-browser",
    # X11 automation & desktop helpers
    "xdotool",
    "scrot",
    "x11-xserver-utils",
    "x11-utils",
    "wmctrl",
    "xclip",
    # Icons, SVG/GTK loaders, fonts (lightweight CJK + crisp sans/mono)
    "adwaita-icon-theme",
    "hicolor-icon-theme",
    "librsvg2-common",
    "gtk2-engines-murrine",
    "libgtk-3-0t64",
    "libglib2.0-bin",
    "fontconfig",
    "fonts-dejavu-core",
    "fonts-noto-cjk",
    "libwnck-3-0",
    "procps",
    "ca-certificates",
]

def parse_stanzas(text):
    for block in text.strip().split("\n\n"):
        d = {}
        last = None
        for line in block.splitlines():
            if line.startswith((" ", "\t")) and last:
                d[last] += " " + line.strip()
            elif ":" in line:
                k, v = line.split(":", 1)
                d[k.strip()] = v.strip()
                last = k.strip()
        if "Package" in d:
            yield d

installed = set()
if status_path:
    with open(status_path, "r", encoding="utf-8", errors="ignore") as f:
        for st in parse_stanzas(f.read()):
            installed.add(st["Package"])
            for p in st.get("Provides", "").split(","):
                name = p.strip().split(" ")[0]
                if name:
                    installed.add(name)

index = {}
provides = {}
for xz_path in (main_xz, univ_xz):
    with lzma.open(xz_path, "rt", encoding="utf-8", errors="ignore") as f:
        for st in parse_stanzas(f.read()):
            pkg = st["Package"]
            if pkg not in index:
                index[pkg] = st
            for p in st.get("Provides", "").split(","):
                name = p.strip().split(" ")[0]
                if name and name not in provides:
                    provides[name] = pkg

selected = []
seen = set(installed)
queue = list(want)

# Skip systemd/udev heavy runtime daemons that cannot run inside PRoot
skip_pkgs = {"systemd", "systemd-sysv", "udev", "snapd", "polkitd", "pkexec"}

while queue:
    name = queue.pop(0)
    if name in seen or name in skip_pkgs:
        continue
    pkg = name if name in index else provides.get(name)
    if not pkg or pkg in seen or pkg in skip_pkgs:
        continue
    seen.add(pkg)
    st = index[pkg]
    selected.append((pkg, st["Filename"], st["SHA256"]))
    deps_raw = st.get("Pre-Depends", "") + "," + st.get("Depends", "")
    for group in deps_raw.split(","):
        group = group.strip()
        if not group:
            continue
        alts = [re.split(r"[\s(:]", a.strip())[0] for a in group.split("|")]
        if any(a in seen for a in alts):
            continue
        for a in alts:
            if a in skip_pkgs:
                continue
            if a in index or a in provides:
                queue.append(a)
                break

with open(out_path, "w", encoding="utf-8") as out:
    for pkg, filename, sha256 in selected:
        out.write(f"{pkg} {filename} {sha256}\n")
print(f"[xfce-layer] Resolved {len(selected)} incremental Ubuntu arm64 packages")
PY

# 4. Download (parallelized up to 6) + SHA-256 verify + extract
python3 - "$DEB_LIST_FILE" "$CACHE_DIR/ubuntu" "$UBUNTU_PORTS" <<'PY'
import concurrent.futures, hashlib, os, sys, urllib.request

list_file, cache_dir, mirror = sys.argv[1:4]
items = []
with open(list_file, "r", encoding="utf-8") as f:
    for line in f:
        parts = line.strip().split()
        if len(parts) == 3:
            items.append(tuple(parts))

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()

def fetch_one(item):
    pkg, rel, expected = item
    dest = os.path.join(cache_dir, os.path.basename(rel))
    if os.path.exists(dest) and sha256_file(dest) == expected:
        return pkg
    url = f"{mirror}/{rel}"
    part = dest + ".part"
    for attempt in range(3):
        try:
            urllib.request.urlretrieve(url, part)
            got = sha256_file(part)
            if got != expected:
                os.remove(part)
                raise RuntimeError(f"sha256 mismatch for {pkg}: got {got} expected {expected}")
            os.replace(part, dest)
            return pkg
        except Exception:
            if attempt == 2:
                raise
    return pkg

done = 0
with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
    for _ in ex.map(fetch_one, items):
        done += 1
        if done % 50 == 0 or done == len(items):
            print(f"[xfce-layer] Verified {done}/{len(items)} debs", flush=True)
PY

echo "[xfce-layer] Extracting packages into overlay..."
while read -r pkg filename sha256; do
  [[ -n "$pkg" ]] || continue
  deb_file="$CACHE_DIR/ubuntu/$(basename "$filename")"
  extract_deb_data "$deb_file" "$WORK_DIR/overlay"
done < "$DEB_LIST_FILE"

# 5. Reuse the Hermes appearance assets and Ubuntu-built native backports.
bash "$REPO_ROOT/dsh-cli/packages/xfce-control/image/theme/build-native.sh" "$WORK_DIR/overlay" "$WORK_DIR" "$CACHE_DIR"
python3 "$REPO_ROOT/dsh-cli/packages/xfce-control/image/theme/apply-theme.py" "$WORK_DIR/overlay"

# 7. Create PRoot-safe XFCE + TigerVNC + noVNC startup script & marker
mkdir -p "$WORK_DIR/overlay/usr/local/bin" "$WORK_DIR/overlay/etc/pa-desktop"
cat > "$WORK_DIR/overlay/usr/local/bin/pa-xfce-start" <<'EOF'
#!/bin/sh
set -u

VNC_PORT="${1:-6080}"
GEOMETRY="${DS_DOT_DESKTOP_RESOLUTION:-2560x1440}"

export HOME="${HOME:-/root}"
export USER="${USER:-root}"
export PATH="/usr/local/bin:/usr/bin:/bin"
export LANG="${LANG:-C.UTF-8}"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_RUNTIME_DIR="/tmp/xdg-runtime-root"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$XDG_RUNTIME_DIR" /tmp/.X11-unix
chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true

# Seed /etc/machine-id for dbus & WebKitGTK
if [ ! -s /etc/machine-id ]; then
  echo "506572736f6e616c4167656e74586663" > /etc/machine-id 2>/dev/null || true
fi

# Seed user macOS XFCE config on first launch if missing
if [ ! -f "$XDG_CONFIG_HOME/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml" ] && [ -d /etc/skel/.config ]; then
  cp -rn /etc/skel/.config/* "$XDG_CONFIG_HOME/" 2>/dev/null || true
fi

# First-boot cache initialization (replaces dpkg postinst inside PRoot)
if [ ! -f /var/lib/pa-xfce-hermes-initialized ]; then
  echo "[pa-xfce] Initializing MIME, GSettings schemas, GDK-Pixbuf loaders, icons, and font cache..."
  if command -v update-mime-database >/dev/null 2>&1; then
    update-mime-database /usr/share/mime 2>/dev/null || true
  fi
  if command -v glib-compile-schemas >/dev/null 2>&1; then
    glib-compile-schemas /usr/share/glib-2.0/schemas 2>/dev/null || true
  fi
  for q in /usr/lib/aarch64-linux-gnu/gdk-pixbuf-2.0/gdk-pixbuf-query-loaders /usr/bin/gdk-pixbuf-query-loaders; do
    if [ -x "$q" ]; then
      "$q" --update-cache 2>/dev/null || true
      break
    fi
  done
  for d in /usr/share/icons/Hermes /usr/share/icons/Adwaita /usr/share/icons/hicolor; do
    if [ -d "$d" ] && command -v gtk-update-icon-cache >/dev/null 2>&1; then
      gtk-update-icon-cache -f -t "$d" 2>/dev/null || true
    fi
  done
  if command -v fc-cache >/dev/null 2>&1; then
    fc-cache -f /usr/share/fonts 2>/dev/null || true
  fi
  mkdir -p /var/lib
  date -u > /var/lib/pa-xfce-hermes-initialized 2>/dev/null || true
fi

# Clean stale X11 locks from any previous crashed run
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1 2>/dev/null || true

# 1. Start TigerVNC Xvnc on :1 (127.0.0.1:5901)
XVNC_BIN="$(command -v Xvnc || command -v Xtigervnc || echo /usr/bin/Xtigervnc)"
"$XVNC_BIN" :1 \
  -geometry "$GEOMETRY" \
  -depth 24 \
  -SecurityTypes None \
  -localhost yes \
  -rfbport 5901 \
  -AlwaysShared \
  -AcceptSetDesktopSize=1 \
  >/tmp/xvnc.log 2>&1 &

# Wait briefly for X11 socket
i=0
while [ $i -lt 30 ]; do
  if [ -S /tmp/.X11-unix/X1 ]; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done

# 2. Start macOS-styled XFCE4 desktop components directly on :1 (fast & reliable in PRoot)
export DISPLAY=:1
export LIBGL_ALWAYS_SOFTWARE=1
export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1
export WEBKIT_DISABLE_COMPOSITING_MODE=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export NO_AT_BRIDGE=1

if command -v dbus-launch >/dev/null 2>&1; then
  eval "$(dbus-launch --sh-syntax)" 2>/dev/null || true
  export DBUS_SESSION_BUS_ADDRESS DBUS_SESSION_BUS_PID
fi

# Epiphany uses libadwaita, which reads GSettings rather than the GTK3 theme.
DESKTOP_SCHEME="$(python3 - "$XDG_CONFIG_HOME/xfce4/xfconf/xfce-perchannel-xml/xsettings.xml" <<'PY_SCHEME'
import sys, xml.etree.ElementTree as ET
x=ET.parse(sys.argv[1]).find(".//property[@name='ThemeName']")
print('prefer-dark' if x is not None and 'Dark' in x.get('value', '') else 'prefer-light')
PY_SCHEME
)"
gsettings set org.gnome.desktop.interface color-scheme "$DESKTOP_SCHEME" 2>/tmp/desktop-color-scheme.log || true
xfsettingsd >/tmp/xfsettingsd.log 2>&1 &
# Honor the selected Hermes standard/low preset stored in xfconf.
xfwm4 --vblank=off >/tmp/xfwm4.log 2>&1 &
# The desktop backdrop needs the window manager's root properties to exist.
i=0
while [ "$i" -lt 30 ]; do
  if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id'; then break; fi
  sleep 0.1
  i=$((i + 1))
done
xfdesktop >/tmp/xfdesktop.log 2>&1 &
xfce4-panel >/tmp/xfce-panel.log 2>&1 &

# 3. Start noVNC + websockify on loopback (127.0.0.1:$VNC_PORT -> 127.0.0.1:5901)
if command -v websockify >/dev/null 2>&1; then
  websockify --web /usr/share/novnc "127.0.0.1:$VNC_PORT" 127.0.0.1:5901 >/tmp/novnc.log 2>&1 &
elif command -v python3 >/dev/null 2>&1; then
  python3 -m websockify --web /usr/share/novnc "127.0.0.1:$VNC_PORT" 127.0.0.1:5901 >/tmp/novnc.log 2>&1 &
fi

echo "[pa-xfce] Started Xvnc :1 ($GEOMETRY) + XFCE4 Hermes Desktop + noVNC on 127.0.0.1:$VNC_PORT"
EOF
chmod 755 "$WORK_DIR/overlay/usr/local/bin/pa-xfce-start"
printf '%s\n' "$XFCE_OVERLAY_VERSION" > "$WORK_DIR/overlay/etc/pa-desktop/version"

# 7.5 Normalize Ubuntu 24.04 usrmerge directories so overlay extraction never clobbers
# base rootfs /bin, /sbin, /lib symlinks, and create Xvnc -> Xtigervnc alternative link.
for d in bin sbin lib; do
  if [[ -d "$WORK_DIR/overlay/$d" && ! -L "$WORK_DIR/overlay/$d" ]]; then
    mkdir -p "$WORK_DIR/overlay/usr/$d"
    cp -a "$WORK_DIR/overlay/$d/." "$WORK_DIR/overlay/usr/$d/"
    rm -rf "$WORK_DIR/overlay/$d"
  fi
done
if [[ -x "$WORK_DIR/overlay/usr/bin/Xtigervnc" && ! -e "$WORK_DIR/overlay/usr/bin/Xvnc" ]]; then
  ln -sf Xtigervnc "$WORK_DIR/overlay/usr/bin/Xvnc"
fi
if [[ -x "$WORK_DIR/overlay/usr/bin/thunar" && ! -e "$WORK_DIR/overlay/usr/bin/Thunar" ]]; then
  ln -sf thunar "$WORK_DIR/overlay/usr/bin/Thunar"
fi

# 8. Trim bulky docs/manpages/non-CJK locales to keep overlay fast to download & extract
rm -rf "$WORK_DIR/overlay/usr/share/man" \
       "$WORK_DIR/overlay/usr/share/info" \
       "$WORK_DIR/overlay/usr/share/help" \
       "$WORK_DIR/overlay/usr/share/gtk-doc"
if [[ -d "$WORK_DIR/overlay/usr/share/doc" ]]; then
  find "$WORK_DIR/overlay/usr/share/doc" -path '*/hermes-desktop' -prune -o \
    -type f ! -name copyright ! -iname 'license*' ! -name 'COPYING*' -exec rm -f {} +
fi
if [[ -d "$WORK_DIR/overlay/usr/share/locale" ]]; then
  find "$WORK_DIR/overlay/usr/share/locale" -mindepth 1 -maxdepth 1 \
    ! -name 'en*' ! -name 'zh*' -exec rm -rf {} +
fi

python3 - "$WORK_DIR/overlay/pa-desktop-meta.json" "$XFCE_OVERLAY_VERSION" <<'META'
import json, sys
with open(sys.argv[1], 'w') as f:
    json.dump({'version':sys.argv[2], 'platform':'linux-arm64', 'browser':'epiphany'}, f)
META
OUT_TAR="$DIST_DIR/xfce4-desktop-arm64.tar.gz"
echo "[xfce-layer] Packing $OUT_TAR ..."
tar -czf "$OUT_TAR" -C "$WORK_DIR/overlay" .
rm -rf "$WORK_DIR"

SHA256="$(sha256sum "$OUT_TAR" | awk '{print $1}')"
SIZE_BYTES="$(stat -c%s "$OUT_TAR")"

if [[ ! -f "$DIST_DIR/manifest.json" ]]; then
  printf '{"schema_version":1,"artifacts":{}}\n' > "$DIST_DIR/manifest.json"
fi
for mf in "$DIST_DIR/manifest.json" "$DIST_DIR/manifest-local.json"; do
  [[ -f "$mf" ]] || continue
  python3 - "$mf" "xfce4-desktop-arm64.tar.gz" "$XFCE_OVERLAY_VERSION" "$SHA256" "$SIZE_BYTES" <<'PY'
import json, sys
manifest_path, filename, version, sha256, size_bytes = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5])
with open(manifest_path, 'r', encoding='utf-8') as f:
    data = json.load(f)
data.setdefault("artifacts", {})["xfce4-desktop"] = {
    "version": version,
    "path": filename,
    "sha256": sha256,
    "size_bytes": size_bytes,
}
with open(manifest_path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2)
    f.write('\n')
PY
done

echo "[xfce-layer] Built $OUT_TAR (size=${SIZE_BYTES}B, sha256=${SHA256:0:12}...)"
