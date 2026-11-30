"""One static XFCE layout shared by first launch and explicit preset switches.

Property names follow Xfce 4.18+ panel/xfwm and Docklike Settings.cpp.
Docklike pinned IDs are desktop basenames, not filenames or executable names.
"""

from pathlib import Path
import xml.etree.ElementTree as ET
import configparser
import io

PRESETS = {'whitesur-dark': 'WhiteSur-Dark-solid', 'whitesur-light': 'WhiteSur-Light-solid'}
EFFECTS = ('low', 'standard')
DEFAULT_EFFECTS = 'standard'
# Verified against the image's installed desktop entries, including app WM classes.
PINNED = ('thunar', 'org.gnome.Epiphany', 'xfce4-terminal', 'org.xfce.mousepad', 'xfce-settings-manager')
CSS_IMPORT = '@import url("hermes-appearance.css");\n'


def fields(preset='whitesur-dark', effects=DEFAULT_EFFECTS):
    if preset not in PRESETS or effects not in EFFECTS:
        raise ValueError('unknown appearance preset or effects')
    mode = preset.removeprefix('whitesur-')
    standard = effects == 'standard'
    values = []

    def put(channel, path, kind, value):
        if isinstance(value, bool):
            value = str(value).lower()
        elif not isinstance(value, list):
            value = str(value)
        values.append((channel, path, kind, value))

    for name, value in {'/Net/ThemeName': PRESETS[preset], '/Net/IconThemeName': 'Hermes',
                        '/Gtk/FontName': 'Noto Sans CJK SC 9',
                        '/Gtk/MonospaceFontName': 'Noto Sans Mono CJK SC 10',
                        '/Gtk/DecorationLayout': 'close,minimize,maximize:',
                        '/Gtk/CursorThemeName': 'Hermes-Cursor'}.items():
        put('xsettings', name, 'string', value)
    put('xsettings', '/Gtk/CursorThemeSize', 'int', 24)
    for name, value in {'theme': PRESETS[preset], 'title_font': 'Noto Sans CJK SC Medium 9',
                        'button_layout': 'CHM|', 'title_alignment': 'center'}.items():
        put('xfwm4', '/general/' + name, 'string', value)
    for name, value in {'use_compositing': standard, 'show_frame_shadow': standard,
                        'show_popup_shadow': standard, 'show_dock_shadow': False,
                        'zoom_desktop': False, 'zoom_pointer': False}.items():
        put('xfwm4', '/general/' + name, 'bool', value)
    put('xfwm4', '/general/shadow_opacity', 'int', 22)
    # Thunar 4.20 can place its navigation controls in the native GTK headerbar.
    # These are shared preset fields so seed/apply both snapshot and manage them.
    for name, kind, value in [
        ('misc-thumbnail-mode', 'string', 'THUNAR_THUMBNAIL_MODE_NEVER'),
        ('misc-use-csd', 'bool', True),
        ('last-menubar-visible', 'bool', False),
        ('misc-small-toolbar-icons', 'bool', True),
        ('misc-symbolic-icons-in-toolbar', 'bool', True),
        ('misc-symbolic-icons-in-sidepane', 'bool', False),
        ('shortcuts-icon-size', 'string', 'THUNAR_ICON_SIZE_24'),
        ('tree-icon-size', 'string', 'THUNAR_ICON_SIZE_24'),
        # The 4.20 enum maps 75 percent to 48px; 100 percent means 64px.
        ('last-icon-view-zoom-level', 'string', 'THUNAR_ZOOM_LEVEL_75_PERCENT'),
    ]:
        put('thunar', '/' + name, kind, value)
    put('xfce4-desktop', '/desktop-icons/style', 'int', 0)
    backdrop = '/backdrop/screen0/monitorVNC-0/workspace0/'
    put('xfce4-desktop', backdrop + 'last-image', 'string', '/usr/share/backgrounds/hermes/desktop-' + mode + '.png')
    put('xfce4-desktop', backdrop + 'image-style', 'int', 5)
    put('xfce4-panel', '/configver', 'int', 2)
    put('xfce4-panel', '/panels', 'int', ['2'])
    for number, size, length, position, plugins in [
        (2, 76, 1, 'p=10;x=0;y=0', [910]),
    ]:
        prefix = '/panels/panel-' + str(number) + '/'
        for key, kind, value in [('size', 'uint', size), ('nrows', 'uint', 1),
                                  ('length', 'uint', length), ('length-adjust', 'bool', number == 2),
                                  ('position', 'string', position), ('position-locked', 'bool', True),
                                  ('autohide-behavior', 'uint', 0), ('background-style', 'uint', 0),
                                  ('enter-opacity', 'uint', 100),
                                  ('leave-opacity', 'uint', 100),
                                  ('plugin-ids', 'int', [str(p) for p in plugins])]:
            put('xfce4-panel', prefix + key, kind, value)
    put('xfce4-panel', '/plugins/plugin-910', 'string', 'docklike')
    return values


def channel_xml(configuration):
    """Serialize seed files only; never used against a running xfconfd."""
    channels = {}
    for channel, path, kind, value in configuration:
        root = channels.setdefault(channel, ET.Element('channel', name=channel, version='1.0'))
        parent = root
        parts = path.strip('/').split('/')
        for part in parts:
            child = parent.find("property[@name='" + part + "']")
            if child is None:
                child = ET.SubElement(parent, 'property', name=part, type='empty')
            parent = child
        parent.set('type', 'array' if isinstance(value, list) else kind)
        if isinstance(value, list):
            for item in value:
                ET.SubElement(parent, 'value', type=kind, value=item)
        else:
            parent.set('value', value)
    return {name + '.xml': '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(root, encoding='unicode') + '\n'
            for name, root in channels.items()}


def managed_files(home: Path, preset, effects=DEFAULT_EFFECTS):
    mode = preset.removeprefix('whitesur-')
    css = home / '.config/gtk-3.0/gtk.css'
    original = css.read_bytes().decode('utf-8') if css.exists() else ''
    # Imports must precede ordinary GTK CSS rules; retain the user's bytes as text.
    content = CSS_IMPORT + original.replace(CSS_IMPORT, '')
    files = {
        css: content,
        css.with_name('hermes-appearance.css'): '@import url("/usr/share/hermes-desktop/appearance/whitesur-' + mode + '.css");\n',
        home / '.config/xfce4/panel/docklike-910.rc': '[user]\npinned=' + ';'.join(PINNED) + ';\nshowPreviews=false\nforceIconSize=true\niconSize=44\nindicatorStyle=1\ninactiveIndicatorStyle=0\nindicatorOrientation=0\nindicatorColorFromTheme=true\nshowWindowCount=false\n',
    }

    if effects == 'standard':
        # XEmbed plugin windows do not expose a usable filled parent surface.
        # Paint the rounded fill on Docklike's actual GtkBox. GTK margins on
        # that box leave transparent space inside the snapped outer panel;
        # its X11 position remains native and adapts to resolution changes.
        surface = 'rgba(45, 45, 49, 0.82)' if mode == 'dark' else 'rgba(247, 247, 249, 0.88)'
        outline = 'rgba(255, 255, 255, 0.24)' if mode == 'dark' else 'rgba(255, 255, 255, 0.8)'
        files[css.with_name('hermes-appearance.css')] += (
            '.xfce4-panel.background, #XfcePanelWindow { background: transparent; border: 0; box-shadow: none; }\n'
            '#XfcePanelWindowWrapper { background: transparent; border: 0; box-shadow: none; }\n'
            '#docklike-910 { background: transparent; }\n'
            '#docklike-plugin { background: ' + surface + '; border-radius: 18px; '
            'border: 1px solid ' + outline + '; margin: 4px 6px 10px; padding: 4px 7px; '
            'box-shadow: 0 2px 5px rgba(0, 0, 0, 0.18); }\n')
    dock = home / '.config/xfce4/panel/docklike-910.rc'
    if dock.exists():
        existing = configparser.ConfigParser(interpolation=None, delimiters=('=',))
        existing.optionxform = str
        existing.read_string(dock.read_text())
        desired = configparser.ConfigParser(interpolation=None, delimiters=('=',))
        desired.optionxform = str
        desired.read_string(files[dock])
        if not existing.has_section('user'):
            existing.add_section('user')
        for key, value in desired['user'].items():
            existing.set('user', key, value)
        output = io.StringIO()
        existing.write(output, space_around_delimiters=False)
        files[dock] = output.getvalue()
    return files
