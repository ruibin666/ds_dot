"""Explicit complete XFCE presets, with live-field and file recovery records."""

import argparse
import base64
import json
import os
import stat
import re
import subprocess
import uuid
import time
from pathlib import Path

from .appearance_defaults import PRESETS, EFFECTS, DEFAULT_EFFECTS, fields, managed_files


def _write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600
    descriptor = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8', newline='') as output:
            output.write(content)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def _snapshot(path):
    entry = {'path': str(path), 'exists': path.exists() or path.is_symlink()}
    if entry['exists']:
        entry['mode'] = stat.S_IMODE(path.lstat().st_mode)
        if path.is_symlink():
            entry['symlink'] = os.readlink(path)
        entry['content'] = base64.b64encode(path.read_bytes()).decode('ascii')
    return entry



def _panel_running(run, options):
    result = run(['pgrep', '-u', str(os.getuid()), '-x', 'xfce4-panel'], check=False, **options)
    if result.returncode not in (0, 1):
        raise RuntimeError('could not inspect current-user panel')
    return result.returncode == 0


def _stop_panel(run, options):
    if _panel_running(run, options):
        # The panel's documented quit discards its XSMP client, preventing session
        # manager restart; do not signal/kill any process or session ourselves.
        run(['xfce4-panel', '--quit'], check=True, **options)
        for _ in range(50):
            if not _panel_running(run, options):
                return
            time.sleep(0.1)
        raise RuntimeError('current-user panel did not exit; configuration retained')


def _start_panel(run, options):
    # A constant command, with no interpolated input; only this GUI component
    # detaches. Its DBus service must respond before application is complete.
    run(['sh', '-c', 'xfce4-panel </dev/null >/dev/null 2>&1 &'], check=True, **options)
    for _ in range(50):
        if _panel_running(run, options):
            ping = run(['gdbus', 'call', '--session', '--dest', 'org.xfce.Panel',
                        '--object-path', '/org/xfce/Panel', '--method',
                        'org.freedesktop.DBus.Peer.Ping'], check=False, **options)
            if ping.returncode == 0:
                return
        time.sleep(0.1)
    raise RuntimeError('new current-user panel failed to become ready')



def _xfconf_call(method, channel, name):
    return ['gdbus', 'call', '--session', '--dest', 'org.xfce.Xfconf',
            '--object-path', '/org/xfce/Xfconf', '--method',
            'org.xfce.Xfconf.' + method, channel, name]


def _snapshot_property(channel, name, run, options):
    # GetProperty returns one variant, not xfconf-query's localized/flattened
    # display text. Keep its serialized type and bytes intact for SetProperty.
    # D-Bus signature and errors: Xfconf 4.20 common/xfconf-dbus.xml.in and
    # common/xfconf-errors.c; this interface is also supported by Xfconf 4.18.
    query = run(_xfconf_call('GetProperty', channel, name), check=False, **options)
    entry = {'channel': channel, 'property': name, 'response': query.stdout}
    if query.returncode == 0:
        response = re.fullmatch(r'\((<.*>),\)\s*', query.stdout, re.DOTALL)
        if response is None:
            raise RuntimeError('could not query active XFCE configuration: malformed GetProperty response')
        variant = response.group(1)
        entry.update(exists=True, gvariant=variant,
                     restore_argv=_xfconf_call('SetProperty', channel, name) + [variant])
    elif re.match(r'^(?:Error: )?GDBus\.Error:org\.xfce\.Xfconf\.Error\.PropertyNotFound:',
                  getattr(query, 'stderr', '')):
        entry.update(exists=False, restore_argv=_xfconf_call('ResetProperty', channel, name) + ['false'])
    else:
        raise RuntimeError('could not query active XFCE configuration: ' + getattr(query, 'stderr', '').strip())
    return entry

def apply_preset(home: Path, preset: str, run=subprocess.run, *, effects=DEFAULT_EFFECTS):
    configuration = fields(preset, effects)  # Validate before any reads or writes.
    command_options = dict(capture_output=True, text=True, timeout=10)
    # Find actual monitor/workspace paths instead of assuming the initial monitor name.
    listing = run(['xfconf-query', '-c', 'xfce4-desktop', '-l'], check=False, **command_options)
    if listing.returncode not in (0, 1):
        raise RuntimeError('could not list active XFCE desktop properties')
    wallpaper = next(v for c, p, k, v in configuration if p.endswith('/last-image'))
    backdrop_paths = [p for p in listing.stdout.splitlines() if p.endswith('/last-image')]
    if backdrop_paths:
        configuration = [f for f in configuration if not f[1].startswith('/backdrop/')]
        for path in backdrop_paths:
            configuration.extend([('xfce4-desktop', path, 'string', wallpaper),
                                  ('xfce4-desktop', path.rsplit('/', 1)[0] + '/image-style', 'int', '5')])
    original = [_snapshot_property(channel, name, run, command_options)
                for channel, name, kind, value in configuration]
    replacements = managed_files(home, preset, effects=effects)
    marker = home / '.config/hermes-desktop/appearance.json'
    file_backups = [_snapshot(path) for path in [*replacements, marker]]
    backups = marker.parent / 'preset-history'
    backups.mkdir(parents=True, exist_ok=True, mode=0o700)
    backup = backups / (uuid.uuid4().hex + '.json')
    record = {'status': 'prepared', 'requested_preset': preset, 'effects': effects,
              'original': original, 'files': file_backups, 'applied': [],
              'recovery': 'Quit the current-user xfce4-panel and wait for exit. Execute every original.restore_argv as an argv list (no shell interpolation), in reverse order; SetProperty restores the exact typed GVariant, ResetProperty false resets only originally absent properties without removing children. Restore each file from base64 content plus mode, or recreate its recorded symlink; remove only files originally absent. Start xfce4-panel after recovery. Preserve this backup.'}
    browser_scheme = run(['gsettings', 'get', 'org.gnome.desktop.interface', 'color-scheme'],
                         check=True, **command_options).stdout.strip()
    record['browser_color_scheme_restore_argv'] = [
        'gsettings', 'set', 'org.gnome.desktop.interface', 'color-scheme', browser_scheme]
    _write(backup, json.dumps(record, indent=2))
    os.chmod(backup, 0o600)
    panel_stopped = False
    start_attempted = False
    try:
        _write(marker, json.dumps({'status': 'applying', 'backup': str(backup)}))
        _stop_panel(run, command_options)
        panel_stopped = True
        # Configuration changes use the daemon, never its on-disk channel XML.
        for (channel, name, kind, value), previous in zip(configuration, original):
            command = ['xfconf-query', '-c', channel, '-p', name]
            if isinstance(value, list):
                # --force-array keeps single-item launcher/plugin arrays as arrays.
                command += ['--force-array']
                for item in value:
                    command += ['--type', kind, '-s', item]
                if not previous['exists']:
                    command += ['--create']
            else:
                if not previous['exists']:
                    command += ['--create', '--type', kind]
                command += ['-s', value]
            run(command, check=True, **command_options)
            record['applied'].append({'channel': channel, 'property': name})
            _write(backup, json.dumps(record, indent=2))
        run(['gsettings', 'set', 'org.gnome.desktop.interface', 'color-scheme',
             'prefer-dark' if preset.endswith('-dark') else 'prefer-light'],
            check=True, **command_options)
        for path, content in replacements.items():
            _write(path, content)
        if _panel_running(run, command_options):
            raise RuntimeError('panel unexpectedly respawned; refusing to race its settings')
        start_attempted = True
        _start_panel(run, command_options)
        record['status'] = 'complete'
        _write(backup, json.dumps(record, indent=2))
        _write(marker, json.dumps({'status': 'complete', 'preset': preset, 'effects': effects,
                                  'backup': str(backup), 'version': 2}))
    except Exception as error:
        record.update(status='failed', error=str(error))
        if panel_stopped and not start_attempted:
            try:
                _start_panel(run, command_options)
                record['panel_recovery'] = 'started with partial settings; restore backup to undo'
            except Exception as restart_error:
                record['panel_recovery_error'] = str(restart_error)
        _write(backup, json.dumps(record, indent=2))
        _write(marker, json.dumps({'status': 'failed', 'backup': str(backup), 'error': str(error)}))
        raise RuntimeError('appearance application failed; recovery backup: ' + str(backup)) from error
    return {'preset': preset, 'effects': effects, 'backup': str(backup)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('preset', choices=list(PRESETS))
    parser.add_argument('--effects', choices=EFFECTS, default=DEFAULT_EFFECTS)
    args = parser.parse_args()
    print(json.dumps(apply_preset(Path(os.environ['HOME']), args.preset, effects=args.effects)))
