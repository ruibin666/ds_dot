#!/usr/bin/env python3
"""Install the vendored Hermes Desktop layout into an Android overlay."""
import os
from pathlib import Path
import shutil
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from hermes_desktop.appearance_defaults import fields, channel_xml, managed_files

def apply(root):
    for relative in ('etc/skel', 'root'):
        home = root / relative
        channels = home / '.config/xfce4/xfconf/xfce-perchannel-xml'
        channels.mkdir(parents=True, exist_ok=True)
        for name, text in channel_xml(fields('whitesur-dark', 'standard')).items():
            (channels / name).write_text(text)
        for path, text in managed_files(home, 'whitesur-dark', 'standard').items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        terminal = home / '.config/xfce4/terminal/terminalrc'
        terminal.parent.mkdir(parents=True, exist_ok=True)
        terminal.write_text('[Configuration]\nFontName=Noto Sans Mono CJK SC 10\nColorForeground=#E2E8F0\nColorBackground=#202124\nMiscMenubarDefault=FALSE\n')
    runtime = root / 'opt/pa-desktop/appearance/hermes_desktop'
    shutil.copytree(HERE / 'hermes_desktop', runtime, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('__pycache__'))
    bins = root / 'usr/local/bin'
    bins.mkdir(parents=True, exist_ok=True)
    (bins / 'pa-desktop-appearance').write_text('''#!/bin/sh
export PYTHONPATH="/opt/pa-desktop/appearance${PYTHONPATH:+:$PYTHONPATH}"
exec python3 -m hermes_desktop.appearance "$@"
''')
    (bins / 'pa-desktop-appearance').chmod(0o755)
    (bins / 'pa-browser').write_text('''#!/bin/sh
export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1
export WEBKIT_DISABLE_COMPOSITING_MODE=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export LIBGL_ALWAYS_SOFTWARE=1
export GDK_BACKEND=x11
# No portal service is installed in the embedded X11 desktop.
export ADW_DISABLE_PORTAL=1
exec epiphany-browser "$@"
''')
    (bins / 'pa-browser').chmod(0o755)
    apps = root / 'usr/share/applications'
    apps.mkdir(parents=True, exist_ok=True)
    # Use the native GApplication desktop ID so Docklike groups the running
    # Epiphany window with its pinned launcher instead of adding a duplicate.
    browser = apps / 'org.gnome.Epiphany.desktop'
    text = browser.read_text()
    text = text.replace('Exec=epiphany ', 'Exec=/usr/local/bin/pa-browser ')
    text = text.replace('Icon=org.gnome.Epiphany', 'Icon=web-browser')
    if 'StartupWMClass=' not in text:
        text = text.replace('[Desktop Entry]\n', '[Desktop Entry]\nStartupWMClass=epiphany\n', 1)
    browser.write_text(text)
    for mode, label in [('dark', '深色'), ('light', '浅色')]:
        (apps / f'pa-appearance-{mode}.desktop').write_text(f'''[Desktop Entry]
Type=Application
Name=Desktop Appearance ({mode})
Name[zh_CN]=桌面外观（{label}）
Exec=pa-desktop-appearance whitesur-{mode} --effects standard
Icon=preferences-desktop-theme
Terminal=false
Categories=Settings;DesktopSettings;
''')
    # Existing Epiphany data and sandbox/GPU behavior are preserved.
    print('[xfce-hermes-theme] Installed Hermes Desktop appearance defaults')

if __name__ == '__main__':
    apply(Path(sys.argv[1]).resolve())
