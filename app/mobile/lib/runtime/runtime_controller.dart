import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';

import '../gateway/gateway_models.dart';
import 'runtime_models.dart';

class InstalledRuntimeInfo {
  const InstalledRuntimeInfo({
    required this.kernelInstalled,
    required this.rootfsInstalled,
    this.xfceDesktopInstalled = false,
    this.kernelVersion,
    this.rootfsVersion,
    this.xfceDesktopVersion,
  });

  final bool kernelInstalled;
  final bool rootfsInstalled;
  final bool xfceDesktopInstalled;
  final String? kernelVersion;
  final String? rootfsVersion;
  final String? xfceDesktopVersion;

  bool get readyForLinux => kernelInstalled && rootfsInstalled;
  bool get readyForXfce => readyForLinux && xfceDesktopInstalled;
}

/// Mirror of Electron's `dsh-home/runtime/gateway.json` local discovery record.
class LocalGatewayDiscovery {
  const LocalGatewayDiscovery({required this.port, required this.localToken});

  final int port;
  final String localToken;

  Uri get origin => Uri.parse('http://127.0.0.1:$port');
}

/// Platform bridge and Electron-compatible local Gateway discovery facade.
class RuntimeController {
  RuntimeController({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel('dev.personalagent/runtime');

  final MethodChannel _channel;

  Future<Map<String, dynamic>> updateSettings() async =>
      Map<String, dynamic>.from(
        (await _channel.invokeMapMethod<String, dynamic>('getUpdateSettings'))!,
      );

  Future<void> saveUpdateSettings(Map<String, dynamic> settings) async {
    await _channel.invokeMethod<void>('saveUpdateSettings', settings);
  }

  Future<String> updateToken() async =>
      await _channel.invokeMethod<String>('getUpdateToken') ?? '';
  Future<String> verifyRelease(String envelope) async => (await _channel
      .invokeMethod<String>('verifyRelease', {'envelope': envelope}))!;

  Future<void> activateKernel(
    String staging,
    ArtifactSpec artifact,
    RuntimeManifest manifest,
    bool wasRunning, {
    String slot = 'kernel',
    String previousProfile = 'linux-cli',
    bool baseRootfs = false,
  }) async {
    await _channel.invokeMethod<void>('activateKernel', {
      'staging': staging,
      'version': artifact.version,
      'sequence': manifest.releaseSequence,
      'data_epoch': manifest.dataEpoch,
      'was_running': wasRunning,
      'slot': slot,
      'previous_profile': previousProfile,
      'base_rootfs': baseRootfs,
    });
  }

  Future<Map<String, dynamic>> productUpdateInfo() async =>
      Map<String, dynamic>.from(
        (await _channel.invokeMapMethod<String, dynamic>('productUpdateInfo'))!,
      );
  Future<void> saveProductUpdatePreferences({
    bool? enabled,
    String? skipped,
  }) async {
    await _channel.invokeMethod<void>('productUpdatePreferences', {
      'enabled': ?enabled,
      'skipped': ?skipped,
    });
  }

  Future<String> copyBundledBase() async =>
      (await _channel.invokeMethod<String>('copyBundledBase'))!;
  Future<String?> copyBundledDesktop() =>
      _channel.invokeMethod<String>('copyBundledDesktop');
  Future<bool> installApp(String path) async =>
      await _channel.invokeMethod<bool>('installApp', {'path': path}) ?? false;

  Future<void> stageDesktop(String staging) async {
    await _channel.invokeMethod<void>('stageDesktop', {'staging': staging});
  }

  Future<void> verifyDesktop(String version) async {
    final paths = await getPaths();
    final meta = jsonDecode(
      File('${paths.rootfsDir}/pa-desktop-meta.json').readAsStringSync(),
    ) as Map<String, dynamic>;
    if (meta['version'] != version) throw StateError(tr('桌面版本不匹配'));
    final discovery = await waitForLocalDiscovery(
      timeout: const Duration(seconds: 40),
    );
    if (discovery == null) throw StateError(tr('桌面内核启动超时'));
    final capabilities = await fetchCapabilities(
      discovery.origin.toString(),
      discovery.localToken,
    );
    if (!capabilities.desktopEnabled) throw StateError(tr('桌面能力尚未就绪'));
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 5);
    try {
      final deadline = DateTime.now().add(const Duration(seconds: 60));
      var ready = false;
      while (DateTime.now().isBefore(deadline)) {
        try {
          final status = await getStatus();
          final request = await client.getUrl(
            Uri.parse('http://127.0.0.1:${status.vncPort}/vnc_lite.html'),
          );
          final response = await request.close().timeout(
            const Duration(seconds: 3),
          );
          await response.drain<void>().timeout(const Duration(seconds: 3));
          if (response.statusCode == 200) {
            ready = true;
            break;
          }
        } catch (_) {
          /* XFCE first boot initializes font and icon caches. */
        }
        await Future<void>.delayed(const Duration(milliseconds: 500));
      }
      if (!ready) throw StateError(tr('桌面显示服务启动超时'));
      await _channel.invokeMethod<void>('verifyDesktopBrowser');
    } finally {
      client.close(force: true);
    }
  }

  Future<void> confirmKernel(String version) async {
    await _channel.invokeMethod<void>('confirmKernel', {'version': version});
  }

  Future<void> rollbackKernel() async {
    await _channel.invokeMethod<void>('rollbackKernel');
  }

  Future<void> stopAndWait() async {
    await stop();
    final deadline = DateTime.now().add(const Duration(seconds: 15));
    while ((await getStatus()).running) {
      if (DateTime.now().isAfter(deadline)) throw StateError(tr('停止本地服务超时'));
      await Future<void>.delayed(const Duration(milliseconds: 200));
    }
  }

  Future<void> verifyRunningKernel(String version) async {
    final discovery = await waitForLocalDiscovery(
      timeout: const Duration(seconds: 40),
    );
    if (discovery == null) throw StateError(tr('新内核启动超时'));
    final capabilities = await fetchCapabilities(
      discovery.origin.toString(),
      discovery.localToken,
    );
    if (capabilities.kernelVersion != version) {
      throw StateError(tr('实际运行内核版本不匹配'));
    }
    final client = HttpClient();
    try {
      final request = await client.getUrl(
        discovery.origin.replace(path: '/health/ready'),
      );
      final response = await request.close().timeout(
        const Duration(seconds: 5),
      );
      await response.drain<void>();
      if (response.statusCode != 200) throw StateError(tr('新内核尚未就绪'));
    } finally {
      client.close(force: true);
    }
  }

  Future<RuntimePaths> getPaths() async {
    final map = await _channel.invokeMethod<Map<Object?, Object?>>('getPaths');
    return RuntimePaths.fromMap(map ?? const {});
  }

  Future<InstalledRuntimeInfo> inspectInstalled() async {
    final paths = await getPaths();
    final kernelEntry = File('${paths.kernelDir}/dsh-cli/bin/ds-dot');
    final rootfsNode = File('${paths.rootfsDir}/usr/local/bin/node');
    final xfceStart = File('${paths.rootfsDir}/usr/local/bin/pa-xfce-start');
    final xvncBin = File('${paths.rootfsDir}/usr/bin/Xvnc');
    final xfceSession = File('${paths.rootfsDir}/usr/bin/xfce4-session');
    final kernelVerFile = File('${paths.filesDir}/kernel/version.txt');
    final rootfsVerFile = File('${paths.filesDir}/rootfs/version.txt');
    final xfceVerFile = File('${paths.rootfsDir}/etc/pa-desktop/version');
    final overlayVerFile = File(
      '${paths.filesDir}/rootfs/overlay-xfce4-desktop.txt',
    );
    String? xfceVer;
    if (overlayVerFile.existsSync() &&
        overlayVerFile.readAsStringSync().trim().isNotEmpty) {
      xfceVer = overlayVerFile.readAsStringSync().trim();
    } else if (xfceVerFile.existsSync()) {
      xfceVer = xfceVerFile.readAsStringSync().trim();
    }
    return InstalledRuntimeInfo(
      kernelInstalled: kernelEntry.existsSync(),
      rootfsInstalled: rootfsNode.existsSync(),
      xfceDesktopInstalled:
          xfceStart.existsSync() &&
          xvncBin.existsSync() &&
          xfceSession.existsSync(),
      kernelVersion: kernelVerFile.existsSync()
          ? kernelVerFile.readAsStringSync().trim()
          : null,
      rootfsVersion: rootfsVerFile.existsSync()
          ? rootfsVerFile.readAsStringSync().trim()
          : null,
      xfceDesktopVersion: xfceVer,
    );
  }

  Future<void> extractTarGz(String archivePath, String targetDir) async {
    await _channel.invokeMethod<void>('extractTarGz', {
      'archive_path': archivePath,
      'target_dir': targetDir,
    });
  }

  /// Starts local Gateway with port=0 (OS auto-selects a free loopback port, matching Electron).
  Future<void> startProfile(
    RuntimeProfile profile, {
    int port = 0,
    int vncPort = 6080,
  }) async {
    if (profile == RuntimeProfile.remote) {
      await stop();
      return;
    }
    await _channel.invokeMethod<void>('startGateway', {
      'profile': profile.id,
      'port': port,
      'vnc_port': vncPort,
    });
  }

  Future<Map<String, dynamic>> readOnboardingDraft() async =>
      jsonDecode(await _channel.invokeMethod<String>('onboardingDraft') ?? '{}')
          as Map<String, dynamic>;

  Future<void> saveOnboardingDraft(Map<String, dynamic> value) async {
    await _channel.invokeMethod<String>('onboardingDraft', {
      'value': jsonEncode(value),
    });
  }

  Future<void> clearOnboardingDraft() async {
    await _channel.invokeMethod<String>('onboardingDraft', {'clear': true});
  }

  Future<void> ensureProfile(RuntimeProfile profile) async {
    await _channel.invokeMethod<void>('ensureGateway', {'profile': profile.id});
  }

  Future<void> stop() async {
    await _channel.invokeMethod<void>('stopGateway');
  }

  Future<RuntimeStatus> getStatus() async {
    final map = await _channel.invokeMethod<Map<Object?, Object?>>('getStatus');
    return RuntimeStatus.fromMap(map ?? const {});
  }

  Future<bool> isBatteryOptimizationExempt() async {
    final map = await _channel.invokeMethod<Map<Object?, Object?>>(
      'getBackgroundPolicy',
    );
    return map?['battery_exempt'] as bool? ?? false;
  }

  Future<void> openBatteryProtectionSettings() async {
    await _channel.invokeMethod<void>('openBatteryProtection');
  }

  Future<bool> openBrowser(Uri url) async {
    try {
      return await _channel.invokeMethod<bool>('openBrowser', {
            'url': url.toString(),
          }) ??
          false;
    } catch (_) {
      return false;
    }
  }

  Future<LocalGatewayDiscovery?> readLocalDiscovery() async {
    final paths = await getPaths();
    final file = File('${paths.dshHome}/runtime/gateway.json');
    if (!file.existsSync()) return null;
    try {
      final parsed =
          jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
      final port = (parsed['port'] as num?)?.toInt();
      final token = parsed['local_token'] as String?;
      if (port == null || port <= 0 || token == null || token.isEmpty) {
        return null;
      }
      return LocalGatewayDiscovery(port: port, localToken: token);
    } catch (_) {
      return null;
    }
  }

  Future<bool> probeHealth(String baseUrl) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 2);
    try {
      final req = await client.getUrl(Uri.parse('$baseUrl/health/live'));
      final res = await req.close().timeout(const Duration(seconds: 5));
      return res.statusCode == HttpStatus.ok;
    } catch (_) {
      return false;
    } finally {
      client.close(force: true);
    }
  }

  /// Auto-polls `gateway.json` and `/health/live` until the auto-assigned port is ready.
  Future<LocalGatewayDiscovery?> waitForLocalDiscovery({
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      final discovery = await readLocalDiscovery();
      if (discovery != null && await probeHealth(discovery.origin.toString())) {
        return discovery;
      }
      await Future<void>.delayed(const Duration(milliseconds: 400));
    }
    return null;
  }

  /// Exchanges local discovery token (`POST /api/v1/login/local`) for a normal Bearer session.
  Future<GatewayAuthSession> exchangeLocalSession(
    LocalGatewayDiscovery discovery,
  ) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 5);
    try {
      final req = await client.postUrl(
        discovery.origin.replace(path: '/api/v1/login/local'),
      );
      req.headers.set(
        HttpHeaders.authorizationHeader,
        'Bearer ${discovery.localToken}',
      );
      final res = await req.close().timeout(const Duration(seconds: 5));
      final body = await res
          .transform(utf8.decoder)
          .join()
          .timeout(const Duration(seconds: 5));
      if (res.statusCode != HttpStatus.ok) {
        throw HttpException('Local login failed (${res.statusCode}): $body');
      }
      return GatewayAuthSession.fromJson(
        jsonDecode(body) as Map<String, dynamic>,
      );
    } finally {
      client.close(force: true);
    }
  }

  Future<GatewayCapabilities> fetchCapabilities(
    String baseUrl,
    String bearerToken,
  ) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 5);
    try {
      final req = await client.getUrl(
        Uri.parse('$baseUrl/api/v1/capabilities'),
      );
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer $bearerToken');
      final res = await req.close().timeout(const Duration(seconds: 5));
      final body = await res
          .transform(utf8.decoder)
          .join()
          .timeout(const Duration(seconds: 5));
      if (res.statusCode != HttpStatus.ok) {
        throw HttpException('Capabilities failed (${res.statusCode}): $body');
      }
      return GatewayCapabilities.fromJson(
        jsonDecode(body) as Map<String, dynamic>,
      );
    } finally {
      client.close(force: true);
    }
  }
}
