# Hermes Desktop appearance for Android Xfce

Reuses the approved appearance from
`reference/hermesbots/Server/hermes-desktop/`: WhiteSur dark/light, Hermes Fluent
color + IconPark symbolic icons, Mocu cursor, Aurora Coast wallpaper, Noto CJK,
Thunar native CSD and a single centered rounded Docklike panel. No top bar.

The selected upstream asset files and the static layout were copied into this
folder so image builds do not depend on the reference checkout. Assets retain
their original notices: MIT (WhiteSur and Fluent), Apache-2.0 (IconPark), and CC0
(Mocu and the original wallpaper/CSS). Desktop applications/libraries retain
their own licenses. The Linux image is not described as MIT.

## Ubuntu adaptations

- Current Ubuntu 24.04 base and arm64 ABI are retained.
- Exo 4.20.0 and Thunar 4.20.2 are compiled against Ubuntu libraries to support
  native CSD. These replace the older Exo/Thunar files in the overlay.
- Docklike 0.4.2 is compiled against the existing X11 Xfce 4.18 panel/libwnck.
  The old Hermes 0.4.3 requires libxfce4windowing absent from this Ubuntu base.
- Exact source URLs/digests: native-sources.json. Native COPYING notices are
  included under /usr/share/doc/hermes-desktop/native-sources.
- Existing Epiphany browser and pa-browser automation entry point are retained;
  its native org.gnome.Epiphany desktop ID replaces Chromium in the pinned Dock list. Browser icon aliases
  are added to the existing Hermes icon manifest without changing artwork.
- VNC monitor key is monitorVNC-0; the original Webtop key was monitorscreen.
- Panel length property uses the Xfce 4.18 uint type.
- Standard effects use native Xfwm compositing, not blur/GPU WebKit effects.
  Android PRoot rendering still requires device acceptance after deployment.

## Build

On macOS, scripts/build-android-xfce-layer.sh automatically builds/runs the
Ubuntu 24.04 arm64 tool image. Extraction and native compilation happen in the
container's case-sensitive /tmp filesystem, preserving Thunar/thunar distinctly.
Only the final archive and download cache are written back to the checkout.
The runtime image does not contain the compiler/build dependencies.

For an isolated local candidate:

    XFCE_OUTPUT_SUBDIR=xfce-hermes-candidate scripts/build-android-xfce-layer.sh

The candidate is not automatically installed, uploaded or published. Existing
manifest files are updated only in the selected output directory. A candidate
manifest is generated when the directory has none. The base rootfs and kernel
are unchanged. Source version: 24.04-xfce-hermes.2.

Existing configured users are not silently migrated by the startup seed logic.
After an explicitly authorized installation, the appearance can be applied
inside the running desktop session with:

    pa-desktop-appearance whitesur-dark --effects standard
    pa-desktop-appearance whitesur-light --effects low

The existing Hermes recovery/backup behavior is retained. Applying a preset is
an explicit action and is not performed on any connected device by the build.

Epiphany/libadwaita color-scheme follows the selected dark/light preset. The
previous value is included as a restore argv in the Hermes appearance backup.
The user-requested Thunar patch removes only its root-warning infobar; the
runtime identity and file permissions are unchanged. The patch and source
provenance are shipped with the image. Standard-mode panel CSS covers the
Xfce 4.18 outer window so only the rounded floating Dock surface is painted.

The original CC0 SVG wallpapers are retained and rasterized once at build time
to PNG for the embedded GTK backdrop. Startup waits for Xfwm root properties
before launching xfdesktop. Epiphany sets ADW_DISABLE_PORTAL=1 so libadwaita uses
the local GSettings dark/light preference in this portal-free X11 environment.
