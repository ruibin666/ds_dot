import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:convert';
import 'dart:io';

import 'runtime_controller.dart';
import 'runtime_models.dart';

enum ConnectionMode {
  local('local', '本机引擎'),
  remote('remote', '远程服务器');

  const ConnectionMode(this.id, this._label);
  final String id;
  final String _label;
  String get label => tr(_label);

  static ConnectionMode fromId(String? id) => switch (id) {
    'remote' => ConnectionMode.remote,
    _ => ConnectionMode.local,
  };
}

class ConnectionPrefs {
  const ConnectionPrefs({
    this.mode = ConnectionMode.local,
    this.autoStartLocal = true,
    this.localProfile = RuntimeProfile.linuxCli,
    this.remoteUrl = '',
    this.remoteUsername = '',
  });

  final ConnectionMode mode;
  final bool autoStartLocal;
  final RuntimeProfile localProfile;
  final String remoteUrl;
  final String remoteUsername;

  ConnectionPrefs copyWith({
    ConnectionMode? mode,
    bool? autoStartLocal,
    RuntimeProfile? localProfile,
    String? remoteUrl,
    String? remoteUsername,
  }) => ConnectionPrefs(
    mode: mode ?? this.mode,
    autoStartLocal: autoStartLocal ?? this.autoStartLocal,
    localProfile: localProfile ?? this.localProfile,
    remoteUrl: remoteUrl ?? this.remoteUrl,
    remoteUsername: remoteUsername ?? this.remoteUsername,
  );

  Map<String, dynamic> toJson() => {
    'mode': mode.id,
    'auto_start_local': autoStartLocal,
    'local_profile': localProfile.id,
    'remote_url': remoteUrl,
    'remote_username': remoteUsername,
  };

  factory ConnectionPrefs.fromJson(Map<String, dynamic> json) {
    final profileId = json['local_profile'] as String?;
    final profile = RuntimeProfile.values.firstWhere(
      (p) => p.id == profileId && p != RuntimeProfile.remote,
      orElse: () => RuntimeProfile.linuxCli,
    );
    return ConnectionPrefs(
      mode: ConnectionMode.fromId(json['mode'] as String?),
      autoStartLocal: json['auto_start_local'] as bool? ?? true,
      localProfile: profile,
      remoteUrl: (json['remote_url'] as String? ?? '').trim(),
      remoteUsername: (json['remote_username'] as String? ?? '').trim(),
    );
  }
}

/// Persists local/remote node mode and cold-start auto-launch preferences in
/// `<filesDir>/connection-prefs.json` without any third-party storage plugin.
class ConnectionPrefsStore {
  ConnectionPrefsStore({RuntimeController? runtime, this.overrideFile})
    : _runtime = runtime ?? RuntimeController();

  final RuntimeController _runtime;
  final File? overrideFile;

  Future<File> _resolveFile() async {
    if (overrideFile != null) return overrideFile!;
    final paths = await _runtime.getPaths();
    return File('${paths.filesDir}/connection-prefs.json');
  }

  Future<ConnectionPrefs> load() async {
    try {
      final file = await _resolveFile();
      if (!file.existsSync()) return const ConnectionPrefs();
      final decoded = jsonDecode(file.readAsStringSync());
      if (decoded is Map<String, dynamic>) {
        return ConnectionPrefs.fromJson(decoded);
      }
    } catch (_) {}
    return const ConnectionPrefs();
  }

  Future<void> save(ConnectionPrefs prefs) async {
    final file = await _resolveFile();
    file.parent.createSync(recursive: true);
    final tmp = File('${file.path}.tmp');
    tmp.writeAsStringSync(
      const JsonEncoder.withIndent('  ').convert(prefs.toJson()),
    );
    tmp.renameSync(file.path);
  }
}
