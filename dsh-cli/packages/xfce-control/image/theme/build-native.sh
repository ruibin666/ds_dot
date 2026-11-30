#!/usr/bin/env bash
# Build against Ubuntu 24.04 libraries; never mix Debian runtime binaries.
set -euo pipefail
DEST="$1"
WORK="$2"
CACHE="$3/hermes"
THEME_SRC="$(CDPATH= cd "$(dirname "$0")" && pwd)"
mkdir -p "$CACHE" "$WORK/native" "$DEST/usr/share/doc/hermes-desktop/native-sources"
fetch_source() {
  local url="$1" file="$2" sha="$3"
  if [[ ! -f "$CACHE/$file" ]]; then
    curl -fL --retry 3 "$url" -o "$CACHE/$file.part"
    mv "$CACHE/$file.part" "$CACHE/$file"
  fi
  printf '%s  %s\n' "$sha" "$CACHE/$file" | sha256sum -c -
}
fetch_source 'https://archive.xfce.org/src/xfce/exo/4.20/exo-4.20.0.tar.bz2' exo-4.20.0.tar.bz2 4277f799245f1efde01cd917fd538ba6b12cf91c9f8a73fe2035fd5456ec078d
fetch_source 'https://archive.xfce.org/src/xfce/thunar/4.20/thunar-4.20.2.tar.bz2' thunar-4.20.2.tar.bz2 71376f6d7ba4998943c412f374db16ec9b709610acd4d27ecb1eef3aca82af05
fetch_source 'https://archive.xfce.org/src/panel-plugins/xfce4-docklike-plugin/0.4/xfce4-docklike-plugin-0.4.2.tar.bz2' xfce4-docklike-plugin-0.4.2.tar.bz2 b6a40b976a78f2abb1bec057c48d45bfb317e00b12e05a7dfcbea4d183f8db71
for name in exo-4.20.0 thunar-4.20.2 xfce4-docklike-plugin-0.4.2; do
  tar -xjf "$CACHE/$name.tar.bz2" -C "$WORK/native"
  (
    cd "$WORK/native/$name"
    options=(--prefix=/usr --libdir=/usr/lib/aarch64-linux-gnu --disable-gtk-doc --disable-static)
    if [[ "$name" == thunar-* ]]; then options+=(--disable-gudev --disable-notifications); fi
    if [[ "$name" == thunar-* ]]; then
      patch -p1 < "$THEME_SRC/patches/thunar-no-root-infobar.patch"
      cp "$THEME_SRC/patches/thunar-no-root-infobar.patch" "$DEST/usr/share/doc/hermes-desktop/native-sources/"
    fi
    ./configure "${options[@]}"
    make -j"${XFCE_BUILD_JOBS:-4}"
    make DESTDIR="$DEST" install
    # Thunar 4.20 requires Exo >=4.19. Install into this disposable builder only.
    if [[ "$name" == exo-* ]]; then make install; ldconfig; fi
    for license in COPYING COPYING.LIB; do
      if [[ -f "$license" ]]; then cp "$license" "$DEST/usr/share/doc/hermes-desktop/native-sources/$name-$license"; fi
    done
  )
done
# Build exactly the pinned Hermes appearance inputs, including original notices.
for name in whitesur mocu; do
  read -r url sha < <(python3 - "$THEME_SRC/upstream-lock.json" "$name" <<'PY'
import json,sys
x=json.load(open(sys.argv[1]))[sys.argv[2]]
print(x['archive_url'],x['sha256'])
PY
)
  fetch_source "$url" "$name.tar.gz" "$sha"
done
python3 "$THEME_SRC/assets/build.py" --dest "$WORK/appearance" --source-dir "$CACHE"
cp -a "$WORK/appearance/." "$DEST/"
cp -a "$THEME_SRC/rootfs/." "$DEST/"
# Preserve original SVG artwork and render once for the embedded GTK backdrop.
for mode in dark light; do
  rsvg-convert "$DEST/usr/share/backgrounds/hermes/desktop-$mode.svg" \
    -o "$DEST/usr/share/backgrounds/hermes/desktop-$mode.png"
done
# Development-only backport installation files do not belong in the overlay.
rm -rf "$DEST/usr/include" "$DEST/usr/lib/aarch64-linux-gnu/pkgconfig" "$DEST/usr/share/gtk-doc"
find "$DEST/usr/lib" -type f \( -name '*.a' -o -name '*.la' \) -delete
cp "$THEME_SRC/native-sources.json" "$DEST/usr/share/doc/hermes-desktop/native-sources/manifest.json"
