#!/usr/bin/env python3
"""Build the pinned GTK/XFWM, static icon and Xcursor assets; no runtime downloads.

Requires Python 3.11+, ca-certificates, sassc, librsvg2-bin, xmlstarlet and
x11-apps (xcursorgen). Only the two archives named in upstream-lock.json are
fetched. --source-dir may supply already downloaded, still hash-checked archives.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
SVG = '{http://www.w3.org/2000/svg}'
CONTEXTS = {'apps': 'Applications', 'places': 'Places', 'mimetypes': 'MimeTypes',
            'devices': 'Devices', 'status': 'Status', 'actions': 'Actions'}
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.+-]*\Z')
LOCAL_REF = re.compile(r'url\(\s*([\'\"]?)#([A-Za-z_][A-Za-z0-9_.:-]*)\1\s*\)', re.I)


def verify_sha(path, expected):
    if not re.fullmatch(r'[0-9a-f]{64}', expected or ''):
        raise ValueError(f'Invalid SHA256 for {path}')
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f'SHA256 mismatch: {path}')


def load_manifest(base=HERE):
    """Validate all inputs before creating any installed output."""
    data = json.loads((base / 'icons.json').read_text())
    if not isinstance(data.get('icons'), list) or not data['icons']:
        raise ValueError('Empty icon manifest')
    seen = set()
    for item in data['icons']:
        for field, digest in (('file', 'sha256'), ('symbolic_file', 'symbolic_sha256')):
            if field not in item:
                continue
            relative = Path(item[field])
            if relative.is_absolute() or '..' in relative.parts or not relative.parts or relative.parts[0] != 'icons':
                raise ValueError('Invalid icon path')
            path = base / relative
            if not path.is_file():
                raise ValueError(f'Missing icon: {relative}')
            verify_sha(path, item[digest])
            validate_svg(path.read_bytes(), relative)
        if item.get('render', 'neutral') not in {'original', 'neutral'}:
            raise ValueError('Invalid icon render mode')
        if item.get('render') == 'original' and not item.get('symbolic_file'):
            raise ValueError('Rich icon requires separate symbolic artwork')
        if item.get('context') not in CONTEXTS or not item.get('source') or not item.get('names'):
            raise ValueError('Invalid icon mapping')
        for name in item['names']:
            if not NAME.fullmatch(name):
                raise ValueError(f'Invalid icon name: {name}')
            if name in seen:
                raise ValueError(f'Duplicate icon name: {name}')
            seen.add(name)
    listed = {item[field] for item in data['icons'] for field in ('file', 'symbolic_file') if field in item}
    actual = {str(path.relative_to(base)) for path in (base / 'icons').glob('*.svg')}
    if listed != actual:
        raise ValueError('Unregistered icon input')
    return data


def validate_svg(content, relative):
    """Allow static local gradients/masks, rejecting external or dangling refs."""
    try:
        svg = ET.fromstring(content)
    except ET.ParseError as error:
        raise ValueError(f'Malformed SVG: {relative}') from error
    if svg.tag != SVG + 'svg' or 'viewBox' not in svg.attrib:
        raise ValueError(f'Invalid SVG: {relative}')
    ids = [node.get('id') for node in svg.iter() if node.get('id')]
    if len(ids) != len(set(ids)):
        raise ValueError('Duplicate SVG id')
    allowed = {'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline',
               'polygon', 'defs', 'clipPath', 'mask', 'linearGradient', 'radialGradient', 'stop'}
    for node in svg.iter():
        if node.tag.removeprefix(SVG) not in allowed:
            raise ValueError(f'Unsupported SVG element: {node.tag}')
        for key, value in node.attrib.items():
            mask_style = node.tag == SVG + 'mask' and re.sub(r'\s+', '', value).rstrip(';') == 'mask-type:alpha'
            if key.lower().startswith('on') or (key == 'style' and not mask_style) or key == '{http://www.w3.org/XML/1998/namespace}base':
                raise ValueError('External or executable SVG reference')
            if 'href' in key:
                if not value.startswith('#') or value[1:] not in ids:
                    raise ValueError('External or dangling SVG reference')
            references = LOCAL_REF.findall(value)
            if re.search(r'url\s*\(', LOCAL_REF.sub('', value), re.I):
                raise ValueError('External SVG reference')
            if any(target not in ids for _, target in references):
                raise ValueError('Dangling SVG reference')


def recolor(content, folder=False, symbolic=False):
    svg = ET.fromstring(content)
    mask_nodes = {node for mask in svg.iter(SVG + 'mask') for node in mask.iter()}
    for node in svg.iter():
        if node in mask_nodes:
            continue
        for attr in ('fill', 'stroke'):
            value = node.get(attr)
            if value and value != 'none':
                if symbolic:
                    # Filled plates must not swallow the interior white glyph.
                    plate = attr == 'fill' and value.lower() in {'#2f88ff', '#43ccf8'} and node.get('stroke', 'none') != 'none'
                    node.set(attr, 'none' if plate else '#bebebe')
                    node.set('class', 'ColorScheme-Text')
                else:
                    palette = {'black': '#525965', '#000': '#525965', '#000000': '#525965',
                               'white': '#fafbfc', '#fff': '#fafbfc', '#ffffff': '#fafbfc',
                               '#2f88ff': '#4b89d0' if folder else '#707782',
                               '#43ccf8': '#b8d1ea' if folder else '#aeb4bf'}
                    node.set(attr, palette.get(value.lower(), '#707782'))
    ET.register_namespace('', SVG[1:-1])
    return ET.tostring(svg, encoding='unicode') + '\n'


def install_icons(base, manifest, dest):
    target = dest / 'usr/share/icons/Hermes'
    directories = []
    for variant in ('scalable', 'symbolic'):
        for context in sorted({item['context'] for item in manifest['icons']}):
            relative = f'{variant}/{context}'
            (target / relative).mkdir(parents=True, exist_ok=True)
            directories.append(relative)
    for item in manifest['icons']:
        content = (base / item['file']).read_bytes()
        for variant in ('scalable', 'symbolic'):
            suffix = '-symbolic' if variant == 'symbolic' else ''
            path = target / variant / item['context'] / (item['names'][0] + suffix + '.svg')
            if variant == 'scalable' and item.get('render') == 'original':
                path.write_bytes(content)
            else:
                artwork = (base / item['symbolic_file']).read_bytes() if variant == 'symbolic' and 'symbolic_file' in item else content
                path.write_text(recolor(artwork, folder=item['file'].split('/')[-1].startswith('folder-'),
                                        symbolic=variant == 'symbolic'))
            for alias in item['names'][1:]:
                (path.parent / (alias + suffix + '.svg')).symlink_to(path.name)
    index = '[Icon Theme]\nName=Hermes\nComment=Fluent color artwork and restrained IconPark symbols for XFCE\nInherits=hicolor\n'
    index += 'Directories=' + ','.join(directories) + '\n'
    for directory in directories:
        index += f'\n[{directory}]\nSize=48\nType=Scalable\nMinSize=8\nMaxSize=512\nContext={CONTEXTS[directory.split("/")[1]]}\n'
    (target / 'index.theme').write_text(index)
    return target


def extract_archive(path, expected, dest):
    verify_sha(path, expected)
    with tarfile.open(path) as archive:
        roots = set()
        for member in archive.getmembers():
            name = Path(member.name)
            if name.is_absolute() or '..' in name.parts or not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                raise ValueError(f'Unsafe archive member: {member.name}')
            if name.parts:
                roots.add(name.parts[0])
        if len(roots) != 1:
            raise ValueError('Expected one archive root')
        root = roots.copy().pop()
        member_names = {str(Path(item.name)) for item in archive.getmembers()}
        for member in archive.getmembers():
            if member.issym() or member.islnk():
                # Symlinks resolve from their parent; tar hardlinks from archive root.
                link = Path(member.linkname)
                resolved = (Path(member.name).parent / link if member.issym() else link)
                parts = []
                for part in resolved.parts:
                    if part == '..':
                        if not parts:
                            raise ValueError('Archive link escapes root')
                        parts.pop()
                    elif part != '.':
                        parts.append(part)
                if link.is_absolute() or not parts or parts[0] != root:
                    raise ValueError('Archive link escapes root')
                if str(Path(*parts)) not in member_names:
                    raise ValueError('Archive link target missing')
        archive.extractall(dest, filter='data')
    return dest / roots.pop()


def install_whitesur(source, dest):
    """Use the pinned upstream GTK3 recipe, omitting unused desktop engines."""
    src = source / 'src'
    base = (src / 'sass/_gtk-base.scss').read_text()
    if "$trans: 'true';" not in base:
        raise ValueError('WhiteSur solid variant source changed')
    (src / 'sass/_gtk-base-temp.scss').write_text(base.replace("$trans: 'true';", "$trans: 'false';"))
    shutil.copy2(src / 'sass/_theme-options.scss', src / 'sass/_theme-options-temp.scss')
    for mode in ('Dark', 'Light'):
        name = f'WhiteSur-{mode}-solid'
        theme = dest / 'usr/share/themes' / name
        gtk = theme / 'gtk-3.0'
        gtk.mkdir(parents=True)
        shutil.copytree(src / 'assets/gtk/common-assets/assets', gtk / 'assets')
        for path in (src / 'assets/gtk/common-assets/sidebar-assets').glob('*.png'):
            shutil.copy2(path, gtk / 'assets' / path.name)
        shutil.copytree(src / 'assets/gtk/scalable', gtk / 'assets/scalable')
        shutil.copytree(src / 'assets/gtk/windows-assets/titlebutton', gtk / 'windows-assets')
        for input_mode, output in ((mode, 'gtk.css'), ('Dark', 'gtk-dark.css')):
            subprocess.run(['sassc', '-t', 'compressed', str(src / f'main/gtk-3.0/gtk-{input_mode}.scss'), str(gtk / output)], check=True)
        shutil.copy2(src / f'assets/gtk/thumbnails/thumbnail-{mode}.png', gtk / 'thumbnail.png')
        xfwm = theme / 'xfwm4'
        xfwm.mkdir()
        for path in (src / f'assets/xfwm4/assets-{mode}').glob('*.png'):
            shutil.copy2(path, xfwm / path.name)
        shutil.copy2(src / f'main/xfwm4/themerc-{mode}', xfwm / 'themerc')
        (theme / 'index.theme').write_text(f'[Desktop Entry]\nType=X-GNOME-Metatheme\nName={name}\n\n[X-GNOME-Metatheme]\nGtkTheme={name}\nMetacityTheme={name}\nIconTheme=Hermes\nCursorTheme=Hermes-Cursor\nButtonLayout=close,minimize,maximize:menu\n')
        shutil.copy2(source / 'COPYING', theme / 'COPYING')
        if not any(xfwm.glob('*.png')) or not (gtk / 'gtk.css').stat().st_size:
            raise ValueError(f'Incomplete theme: {name}')


def install_cursor(source, dest):
    themes = source / 'src/themes.txt'
    selected = [line for line in themes.read_text().splitlines() if line.startswith('Mocu-Black-Right ')]
    if len(selected) != 1:
        raise ValueError('Mocu black-right variant missing')
    themes.write_text(selected[0] + '\n')
    subprocess.run(['bash', 'make.sh'], cwd=source, check=True)
    target = dest / 'usr/share/icons/Hermes-Cursor'
    shutil.copytree(source / 'dist/Mocu-Black-Right', target, symlinks=True)
    (target / 'index.theme').write_text('[Icon Theme]\nName=Hermes-Cursor\nComment=Mocu Black Right, CC0\n')
    for name in ('left_ptr', 'default', 'text', 'pointer', 'watch'):
        if not (target / 'cursors' / name).is_file():
            raise ValueError(f'Missing cursor: {name}')


def build(dest, source_dir=None):
    manifest = load_manifest()
    lock = json.loads((HERE.parent / 'upstream-lock.json').read_text())
    dest = Path(dest).resolve()
    if dest.exists() and any(dest.iterdir()):
        raise ValueError('Build destination must be empty')
    with tempfile.TemporaryDirectory(prefix='hermes-assets-') as tmp:
        work = Path(tmp)
        sources = {}
        for key in ('whitesur', 'mocu'):
            pin = lock[key]
            archive = Path(source_dir) / (key + '.tar.gz') if source_dir else work / (key + '.tar.gz')
            if not source_dir:
                with urllib.request.urlopen(pin['archive_url'], timeout=60) as response, archive.open('wb') as out:
                    shutil.copyfileobj(response, out)
            sources[key] = extract_archive(archive, pin['sha256'], work / key)
        # All source digests have passed before output creation.
        install_icons(HERE, manifest, dest)
        install_whitesur(sources['whitesur'], dest)
        install_cursor(sources['mocu'], dest)
        licenses = dest / 'usr/share/doc/hermes-desktop/licenses'
        shutil.copytree(HERE / 'licenses', licenses)
        shutil.copy2(sources['whitesur'] / 'COPYING', licenses / 'WhiteSur-MIT.txt')
        shutil.copy2(sources['mocu'] / 'LICENSE.txt', licenses / 'Mocu-CC0-1.0.txt')
        shutil.copy2(HERE / 'icons.json', licenses / 'icon-sources.json')
        shutil.copy2(HERE.parent / 'upstream-lock.json', licenses / 'upstream-lock.json')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dest', type=Path, required=True)
    parser.add_argument('--source-dir', type=Path, help='Directory containing whitesur.tar.gz and mocu.tar.gz')
    args = parser.parse_args()
    build(args.dest, args.source_dir)
