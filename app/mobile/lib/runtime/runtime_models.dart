import 'package:personal_agent_mobile/l10n/l10n.dart';

enum RuntimeProfile {
  remote('remote', 'Remote Only'),
  coreLocal('core-local', 'Core Local (基础方案)'),
  linuxCli('linux-cli', 'Linux CLI (扩展 A)'),
  xfceDesktop('xfce-desktop', 'XFCE 副桌面 (扩展 B)');

  const RuntimeProfile(this.id, this._label);
  final String id;
  final String _label;
  String get label => tr(_label);
}

class MirrorSpec {
  const MirrorSpec({required this.id, required this.baseUrl});

  final String id;
  final String baseUrl;

  factory MirrorSpec.fromJson(Map<String, dynamic> json) => MirrorSpec(
    id: json['id'] as String? ?? 'unknown',
    baseUrl: (json['base_url'] as String? ?? '').replaceAll(RegExp(r'/+$'), ''),
  );
}

class ArtifactSpec {
  const ArtifactSpec({
    required this.id,
    required this.version,
    required this.path,
    required this.sha256,
    required this.sizeBytes,
    this.platform = 'linux-arm64',
    this.githubTag = '',
  });

  final String id;
  final String version;
  final String path;
  final String sha256;
  final int sizeBytes;
  final String platform;
  final String githubTag;

  factory ArtifactSpec.fromJson(String id, Map<String, dynamic> json) =>
      ArtifactSpec(
        id: id,
        version: json['version'] as String? ?? '0.0.0',
        path: (json['path'] as String? ?? '').replaceAll(RegExp(r'^/+'), ''),
        sha256: (json['sha256'] as String? ?? '').toLowerCase(),
        sizeBytes: (json['size_bytes'] as num?)?.toInt() ?? 0,
        platform: json['platform'] as String? ?? 'linux-arm64',
        githubTag: json['github_tag'] as String? ?? '',
      );
}

class RuntimeManifest {
  const RuntimeManifest({
    required this.schemaVersion,
    required this.mirrors,
    required this.artifacts,
    this.releaseSequence = 0,
    this.channel = 'stable',
    this.minAppBuild = 1,
    this.dataEpoch = 1,
    this.rootfsVersions = const [],
    this.githubRepo = '',
    this.githubTag = '',
    this.productVersion = '',
    this.releaseNotes = '',
    this.appBuild = 0,
    this.appArtifact,
  });

  final int schemaVersion;
  final List<MirrorSpec> mirrors;
  final Map<String, ArtifactSpec> artifacts;
  final int releaseSequence;
  final String channel;
  final int minAppBuild;
  final int dataEpoch;
  final List<String> rootfsVersions;
  final String githubRepo;
  final String githubTag;
  final String productVersion;
  final String releaseNotes;
  final int appBuild;
  final ArtifactSpec? appArtifact;

  factory RuntimeManifest.fromJson(Map<String, dynamic> json) {
    final rawMirrors = (json['mirrors'] as List<dynamic>? ?? const [])
        .whereType<Map<String, dynamic>>()
        .map(MirrorSpec.fromJson)
        .where((m) => m.baseUrl.isNotEmpty)
        .toList();
    final rawArtifacts = json['artifacts'] as Map<String, dynamic>? ?? const {};
    final artifacts = <String, ArtifactSpec>{};
    for (final entry in rawArtifacts.entries) {
      if (entry.value is Map<String, dynamic>) {
        artifacts[entry.key] = ArtifactSpec.fromJson(
          entry.key,
          entry.value as Map<String, dynamic>,
        );
      }
    }
    return RuntimeManifest(
      schemaVersion: (json['schema_version'] as num?)?.toInt() ?? 1,
      mirrors: rawMirrors,
      artifacts: artifacts,
      releaseSequence: (json['release_sequence'] as num?)?.toInt() ?? 0,
      channel: json['channel'] as String? ?? 'stable',
      minAppBuild: (json['min_app_build'] as num?)?.toInt() ?? 1,
      dataEpoch: (json['data_epoch'] as num?)?.toInt() ?? 1,
      rootfsVersions: (json['rootfs_versions'] as List? ?? []).cast<String>(),
      githubRepo: json['github_repo'] as String? ?? '',
      githubTag: json['github_tag'] as String? ?? '',
      productVersion: json['product_version'] as String? ?? '',
      releaseNotes: json['release_notes'] as String? ?? '',
      appBuild: (json['app']?['build'] as num?)?.toInt() ?? 0,
      appArtifact: json['app'] == null
          ? null
          : ArtifactSpec.fromJson('apk', json['app'] as Map<String, dynamic>),
    );
  }

  List<Uri> candidateUrlsFor(
    ArtifactSpec artifact, {
    String? customMirrorBase,
  }) {
    final bases = <String>[
      if (customMirrorBase != null && customMirrorBase.trim().isNotEmpty)
        customMirrorBase.trim().replaceAll(RegExp(r'/+$'), ''),
      ...mirrors.map((m) => m.baseUrl),
    ];
    return bases.map((base) => Uri.parse('$base/${artifact.path}')).toList();
  }
}

class RuntimePaths {
  const RuntimePaths({
    required this.filesDir,
    required this.cacheDir,
    required this.nativeLibDir,
    required this.dshHome,
    required this.kernelDir,
    required this.rootfsDir,
    required this.abi,
    required this.hasProot,
    this.appBuild = 1,
  });

  final String filesDir;
  final String cacheDir;
  final String nativeLibDir;
  final String dshHome;
  final String kernelDir;
  final String rootfsDir;
  final String abi;
  final bool hasProot;
  final int appBuild;

  factory RuntimePaths.fromMap(Map<Object?, Object?> map) => RuntimePaths(
    filesDir: map['files_dir'] as String? ?? '',
    cacheDir: map['cache_dir'] as String? ?? '',
    nativeLibDir: map['native_lib_dir'] as String? ?? '',
    dshHome: map['dsh_home'] as String? ?? '',
    kernelDir: map['kernel_dir'] as String? ?? '',
    rootfsDir: map['rootfs_dir'] as String? ?? '',
    abi: map['abi'] as String? ?? 'unknown',
    hasProot: map['has_proot'] as bool? ?? false,
    appBuild: (map['app_build'] as num?)?.toInt() ?? 1,
  );
}

class RuntimeStatus {
  const RuntimeStatus({
    required this.running,
    required this.profile,
    required this.port,
    required this.vncPort,
    this.hitlConnected = false,
    this.lastError,
    this.recentLogs = const [],
  });

  final bool running;
  final String profile;
  final int port;
  final int vncPort;
  final bool hitlConnected;
  final String? lastError;
  final List<String> recentLogs;

  factory RuntimeStatus.fromMap(Map<Object?, Object?> map) => RuntimeStatus(
    running: map['running'] as bool? ?? false,
    profile: map['profile'] as String? ?? 'stopped',
    port: (map['port'] as num?)?.toInt() ?? 3090,
    vncPort: (map['vnc_port'] as num?)?.toInt() ?? 0,
    hitlConnected: map['hitl_connected'] as bool? ?? false,
    lastError: map['last_error'] as String?,
    recentLogs: (map['recent_logs'] as List<dynamic>? ?? const [])
        .map((e) => e.toString())
        .toList(),
  );
}

class GatewayCapabilities {
  const GatewayCapabilities({
    required this.runtime,
    required this.profile,
    required this.shell,
    required this.browser,
    required this.desktopEnabled,
    this.vncWsPath,
    required this.concurrencyMode,
    required this.maxBackgroundRuns,
    required this.kernelVersion,
  });

  final String runtime;
  final String profile;
  final String shell;
  final String browser;
  final bool desktopEnabled;
  final String? vncWsPath;
  final String concurrencyMode;
  final int maxBackgroundRuns;
  final String kernelVersion;

  factory GatewayCapabilities.fromJson(Map<String, dynamic> json) {
    final desktop = json['desktop'] as Map<String, dynamic>? ?? const {};
    final concurrency =
        json['concurrency'] as Map<String, dynamic>? ?? const {};
    return GatewayCapabilities(
      runtime: json['runtime'] as String? ?? 'unknown',
      profile: json['profile'] as String? ?? 'unknown',
      shell: json['shell'] as String? ?? 'none',
      browser: json['browser'] as String? ?? 'none',
      desktopEnabled: desktop['enabled'] as bool? ?? false,
      vncWsPath: desktop['vnc_ws_path'] as String?,
      concurrencyMode: concurrency['mode'] as String? ?? 'process',
      maxBackgroundRuns:
          (concurrency['max_background_runs'] as num?)?.toInt() ?? 1,
      kernelVersion: json['kernel_version'] as String? ?? '0.0.0',
    );
  }
}
