#!/usr/bin/env bash
# Builds Android arm64-v8a PRoot jniLibs and Ubuntu 24.04 + Node.js + Python 3.12 +
# git/curl/ripgrep/tzdata rootfs tarball (zero emulation on host, referencing dsh-go).
#
# Usage:
#   scripts/build-android-rootfs.sh
set -euo pipefail

REPO_ROOT="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE_DIR="$REPO_ROOT/app/mobile/dist/.cache"
WORK_DIR="$REPO_ROOT/app/mobile/dist/.work-arm64"
JNILIBS_DIR="$REPO_ROOT/app/mobile/android/app/src/main/jniLibs/arm64-v8a"
DIST_DIR="$REPO_ROOT/app/mobile/dist"

UBUNTU_VERSION="${UBUNTU_VERSION:-24.04.5}"
NODE_VERSION="${NODE_VERSION:-24.22.1}"
PYTHON_VERSION="${PYTHON_VERSION:-3.12.15}"
PBS_RELEASE="${PBS_RELEASE:-20261021}"

UBUNTU_MIRROR="${UBUNTU_MIRROR:-https://mirrors.tuna.tsinghua.edu.cn/ubuntu-cdimage/ubuntu-base/releases/24.04/release}"
UBUNTU_PORTS="${UBUNTU_PORTS:-https://mirrors.tuna.tsinghua.edu.cn/ubuntu-ports}"
NODE_MIRROR="${NODE_MIRROR:-https://npmmirror.com/mirrors/node}"
PBS_MIRROR="${PBS_MIRROR:-https://registry.npmmirror.com/-/binary/python-build-standalone}"
TERMUX_REPO="${TERMUX_REPO:-https://packages.termux.dev/apt/termux-main}"

PROOT_DEB="proot_5.1.107.102_aarch64.deb"
TALLOC_DEB="libtalloc_2.5.0_aarch64.deb"
SHMEM_DEB="libandroid-shmem_0.7_aarch64.deb"
PYTHON_TAR="cpython-${PYTHON_VERSION}+${PBS_RELEASE}-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz"

# Checksums must come from reviewed upstream manifests, never from unverified cache bytes.
INPUT_CHECKSUMS="${DS_DOT_ROOTFS_CHECKSUMS:?Set DS_DOT_ROOTFS_CHECKSUMS to a reviewed SHA256SUMS file}"
[[ -f "$INPUT_CHECKSUMS" ]] || { echo "Missing input checksum manifest" >&2; exit 1; }

mkdir -p "$CACHE_DIR" "$CACHE_DIR/ubuntu" "$JNILIBS_DIR" "$DIST_DIR"

fetch() {
  local url="$1" dest="$2" expected="${3:-}" got
  if [[ -z "$expected" ]]; then
    expected="$(awk -v name="$(basename "$dest")" '$2 == name {print $1}' "$INPUT_CHECKSUMS")"
  fi
  [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]] || { echo "Missing or ambiguous upstream checksum: $(basename "$dest")" >&2; exit 1; }
  if [[ ! -f "$dest" ]]; then
    echo "[android-rootfs] Downloading $url"
    curl -fL --retry 3 --connect-timeout 20 -o "$dest.part" "$url"
    mv "$dest.part" "$dest"
  fi
  got="$(shasum -a 256 "$dest" | awk '{print $1}')"
  [[ "$got" == "$expected" ]] || { echo "Upstream checksum mismatch: $(basename "$dest")" >&2; exit 1; }
}

extract_deb_data() {
  local deb="$1" dest="$2"
  local tmp="$WORK_DIR/deb-$(basename "$deb")"
  rm -rf "$tmp" && mkdir -p "$tmp" "$dest"
  python3 - "$deb" "$tmp" <<'PY'
import os, sys
deb_path, out_dir = sys.argv[1], sys.argv[2]
with open(deb_path, 'rb') as f:
    if f.read(8) != b'!<arch>\n':
        raise SystemExit(f'Not an ar archive: {deb_path}')
    while True:
        hdr = f.read(60)
        if len(hdr) < 60:
            break
        name = hdr[:16].decode('ascii').strip().rstrip('/')
        size = int(hdr[48:58].decode('ascii').strip())
        data = f.read(size)
        if size % 2 == 1:
            f.read(1)
        if name.startswith('data.tar'):
            with open(os.path.join(out_dir, name), 'wb') as out:
                out.write(data)
PY
  local data_tar
  data_tar="$(ls "$tmp"/data.tar.* | head -n 1)"
  tar -xf "$data_tar" -C "$dest"
}

rm -rf "$WORK_DIR" && mkdir -p "$WORK_DIR/rootfs" "$WORK_DIR/termux"

# 1. Termux PRoot + shared libs into jniLibs/arm64-v8a/
fetch "$TERMUX_REPO/pool/main/p/proot/$PROOT_DEB" "$CACHE_DIR/$PROOT_DEB"
fetch "$TERMUX_REPO/pool/main/libt/libtalloc/$TALLOC_DEB" "$CACHE_DIR/$TALLOC_DEB"
fetch "$TERMUX_REPO/pool/main/liba/libandroid-shmem/$SHMEM_DEB" "$CACHE_DIR/$SHMEM_DEB"

extract_deb_data "$CACHE_DIR/$PROOT_DEB" "$WORK_DIR/termux"
extract_deb_data "$CACHE_DIR/$TALLOC_DEB" "$WORK_DIR/termux"
extract_deb_data "$CACHE_DIR/$SHMEM_DEB" "$WORK_DIR/termux"

PREFIX_DIR="$WORK_DIR/termux/data/data/com.termux/files/usr"
cp "$PREFIX_DIR/bin/proot" "$JNILIBS_DIR/libproot.so"
cp "$PREFIX_DIR/libexec/proot/loader" "$JNILIBS_DIR/libproot-loader.so"
cp "$PREFIX_DIR/lib/libtalloc.so.2" "$JNILIBS_DIR/libtalloc.so"
cp "$PREFIX_DIR/lib/libandroid-shmem.so" "$JNILIBS_DIR/libandroid-shmem.so"
rm -f "$JNILIBS_DIR/libtalloc.so.2"
python3 - "$JNILIBS_DIR/libproot.so" "$JNILIBS_DIR/libtalloc.so" <<'PY'
import sys
for path in sys.argv[1:]:
    with open(path, 'rb') as f:
        data = f.read()
    patched = data.replace(b'libtalloc.so.2\x00', b'libtalloc.so\x00\x00\x00')
    if patched != data:
        with open(path, 'wb') as f:
            f.write(patched)
PY
chmod 755 "$JNILIBS_DIR"/lib*.so
echo "[android-rootfs] Staged PRoot jniLibs -> $JNILIBS_DIR"

# 2. Ubuntu 24.04 Base + Node.js + Relocatable Python 3.12 (arm64)
UBUNTU_TAR="ubuntu-base-${UBUNTU_VERSION}-base-arm64.tar.gz"
NODE_TAR="node-v${NODE_VERSION}-linux-arm64.tar.xz"
fetch "$UBUNTU_MIRROR/$UBUNTU_TAR" "$CACHE_DIR/$UBUNTU_TAR"
fetch "$NODE_MIRROR/v${NODE_VERSION}/$NODE_TAR" "$CACHE_DIR/$NODE_TAR"
fetch "$PBS_MIRROR/$PBS_RELEASE/$PYTHON_TAR" "$CACHE_DIR/$PYTHON_TAR"

tar -xzf "$CACHE_DIR/$UBUNTU_TAR" -C "$WORK_DIR/rootfs"
tar -xJf "$CACHE_DIR/$NODE_TAR" -C "$WORK_DIR/rootfs/usr/local" --strip-components=1
tar -xzf "$CACHE_DIR/$PYTHON_TAR" -C "$WORK_DIR/rootfs/usr/local" --strip-components=1

# 3. Resolve & extract git, curl, ripgrep (rg), tzdata from Ubuntu 24.04 arm64 Packages.xz
fetch "$UBUNTU_PORTS/dists/noble/main/binary-arm64/Packages.xz" "$CACHE_DIR/ubuntu/noble-main.Packages.xz"
fetch "$UBUNTU_PORTS/dists/noble/universe/binary-arm64/Packages.xz" "$CACHE_DIR/ubuntu/noble-universe.Packages.xz"

DEB_LIST_FILE="$WORK_DIR/debs.txt"
python3 - "$WORK_DIR/rootfs/var/lib/dpkg/status" \
  "$CACHE_DIR/ubuntu/noble-main.Packages.xz" \
  "$CACHE_DIR/ubuntu/noble-universe.Packages.xz" \
  "$DEB_LIST_FILE" <<'PY'
import lzma, re, sys

status_path, main_xz, univ_xz, out_path = sys.argv[1:5]
want = ["git", "curl", "tzdata", "ripgrep"]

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

while queue:
    name = queue.pop(0)
    if name in seen:
        continue
    pkg = name if name in index else provides.get(name)
    if not pkg or pkg in seen:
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
            if a in index or a in provides:
                queue.append(a)
                break

with open(out_path, "w", encoding="utf-8") as out:
    for pkg, filename, sha256 in selected:
        out.write(f"{pkg} {filename} {sha256}\n")
print(f"[android-rootfs] Resolved {len(selected)} Ubuntu arm64 packages for: {', '.join(want)}")
PY

while read -r pkg filename sha256; do
  [[ -n "$pkg" ]] || continue
  deb_file="$CACHE_DIR/ubuntu/$(basename "$filename")"
  fetch "$UBUNTU_PORTS/$filename" "$deb_file" "$sha256"
  got="$(shasum -a 256 "$deb_file" | awk '{print $1}')"
  if [[ "$got" != "$sha256" ]]; then
    rm -f "$deb_file"
    echo "[android-rootfs] ERROR: sha256 mismatch for $pkg" >&2
    exit 1
  fi
  extract_deb_data "$deb_file" "$WORK_DIR/rootfs"
done < "$DEB_LIST_FILE"

mkdir -p "$WORK_DIR/rootfs/data/dsh-home" "$WORK_DIR/rootfs/opt/dsh-kernel" "$WORK_DIR/rootfs/tmp" "$WORK_DIR/rootfs/etc/ssl/certs"
printf 'nameserver 223.5.5.5\nnameserver 1.1.1.1\n' > "$WORK_DIR/rootfs/etc/resolv.conf"
if [[ -f /etc/ssl/cert.pem ]]; then
  cp /etc/ssl/cert.pem "$WORK_DIR/rootfs/etc/ssl/certs/ca-certificates.crt"
elif [[ -f /etc/ssl/certs/ca-certificates.crt ]]; then
  cp /etc/ssl/certs/ca-certificates.crt "$WORK_DIR/rootfs/etc/ssl/certs/ca-certificates.crt"
fi

OUT_TAR="$DIST_DIR/ubuntu24-node${NODE_VERSION}-arm64.tar.gz"
# Do not distribute build-host user names, macOS xattrs, or installation logs.
find "$WORK_DIR/rootfs/var/log" -type f -exec sh -c ': > "$1"' sh {} ";"
printf 'ds-dot\n' > "$WORK_DIR/rootfs/etc/hostname"
: > "$WORK_DIR/rootfs/etc/machine-id"
if [[ "$(uname -s)" == Darwin ]]; then
  TAR_METADATA=(--no-xattrs --no-mac-metadata --uid 0 --gid 0 --uname root --gname root)
else
  TAR_METADATA=(--owner=0 --group=0 --numeric-owner)
fi
COPYFILE_DISABLE=1 tar "${TAR_METADATA[@]}" -czf "$OUT_TAR" -C "$WORK_DIR/rootfs" .
rm -rf "$WORK_DIR"

SHA256="$(shasum -a 256 "$OUT_TAR" | awk '{print $1}')"
SIZE_BYTES="$(stat -f%z "$OUT_TAR" 2>/dev/null || stat -c%s "$OUT_TAR")"
MANIFEST_FILE="$DIST_DIR/manifest.json"
python3 - "$MANIFEST_FILE" "ubuntu24-node${NODE_VERSION}-arm64.tar.gz" "24.04-node${NODE_VERSION}-tools" "$SHA256" "$SIZE_BYTES" <<'PY'
import json, os, sys
manifest_path, filename, version, sha256, size_bytes = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5])
data = {"schema_version": 1, "mirrors": [], "artifacts": {}}
if os.path.exists(manifest_path):
    with open(manifest_path, 'r', encoding='utf-8') as f:
        data = json.load(f)
data.setdefault("artifacts", {})["android-proot-base"] = {
    "version": version,
    "path": filename,
    "sha256": sha256,
    "size_bytes": size_bytes,
}
with open(manifest_path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2)
    f.write('\n')
PY
echo "[android-rootfs] Built $OUT_TAR (size=${SIZE_BYTES}B, sha256=${SHA256:0:12}...)"
