import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../runtime/connection_prefs.dart';
import '../runtime/image_manager.dart';
import '../runtime/update_sources.dart';
import '../runtime/runtime_controller.dart';
import '../runtime/runtime_models.dart';

enum EnvironmentTask {
  installKernel,
  startKernel,
  stopKernel,
  installDesktop,
  updateDesktop,
  startDesktop,
  stopDesktop,
  checkUpdates,
  updateKernel;

  bool get desktop =>
      this == installDesktop ||
      this == updateDesktop ||
      this == startDesktop ||
      this == stopDesktop;
}

/// Manages only this phone's environment, independent of the selected Gateway.
class RuntimeEnvironmentController extends ChangeNotifier {
  RuntimeEnvironmentController({
    RuntimeController? runtime,
    ImageManager? images,
    ConnectionPrefsStore? prefsStore,
  }) : runtime = runtime ?? RuntimeController(),
       _images = images ?? ImageManager(runtime ?? RuntimeController()),
       _prefs = prefsStore ?? ConnectionPrefsStore(runtime: runtime);

  final RuntimeController runtime;
  final ImageManager _images;
  final ConnectionPrefsStore _prefs;
  InstalledRuntimeInfo? installed;
  RuntimeStatus? status;
  bool kernelLive = false;
  bool desktopLive = false;
  bool browserDetected = false;
  bool loading = true;
  Future<void>? _refreshFuture;
  bool _disposed = false;
  EnvironmentTask? task;
  EnvironmentTask? failedTask;
  String? error;
  String? details;
  String? notice;
  String? phase;
  double? progress;
  int received = 0;
  int total = 0;
  String customMirrorBase = '';
  KernelUpdateCheck? update;

  bool get busy => task != null;
  bool get baseReady => installed?.readyForLinux == true;
  bool get desktopInstalled => installed?.readyForXfce == true;
  void _emit() {
    if (!_disposed) notifyListeners();
  }

  Future<void> refresh() {
    if (_disposed) return Future.value();
    return _refreshFuture ??= _readEnvironment().whenComplete(
      () => _refreshFuture = null,
    );
  }

  Future<void> _readEnvironment() async {
    try {
      final info = await runtime.inspectInstalled();
      final current = await runtime.getStatus();
      final paths = await runtime.getPaths();
      final discovery = current.running
          ? await runtime.readLocalDiscovery()
          : null;
      final live =
          discovery != null &&
          await runtime.probeHealth(discovery.origin.toString());
      final desktop =
          live &&
          current.profile == RuntimeProfile.xfceDesktop.id &&
          await _probeDesktop(current.vncPort > 0 ? current.vncPort : 6080);
      final browser = [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
      ].any((path) => File('${paths.rootfsDir}$path').existsSync());
      if (failedTask == null && !busy) {
        error = null;
        details = null;
      }
      installed = info;
      status = current;
      kernelLive = live;
      desktopLive = desktop;
      browserDetected = browser;
    } catch (e) {
      error = tr('读取运行环境失败，请重试。');
      details = '$e';
      kernelLive = false;
      desktopLive = false;
    } finally {
      loading = false;
      _emit();
    }
  }

  Future<bool> _probeDesktop(int port) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 2);
    try {
      final req = await client.getUrl(
        Uri.parse('http://127.0.0.1:$port/vnc_lite.html'),
      );
      final res = await req.close().timeout(const Duration(seconds: 2));
      await res.drain<void>().timeout(const Duration(seconds: 2));
      return res.statusCode == 200;
    } catch (_) {
      return false;
    } finally {
      client.close(force: true);
    }
  }

  Future<void> perform(EnvironmentTask next) async {
    if (!onlineUpdatesEnabled &&
        (next == EnvironmentTask.checkUpdates ||
            next == EnvironmentTask.updateKernel ||
            next == EnvironmentTask.updateDesktop)) {
      return;
    }
    if (busy || loading) return;
    task = next;
    failedTask = null;
    error = null;
    details = null;
    notice = null;
    phase = tr('正在检查运行环境…');
    progress = null;
    received = total = 0;
    _emit();
    try {
      await refresh();
      if (installed == null || error != null) {
        throw StateError(details ?? tr('无法检测运行环境'));
      }
      switch (next) {
        case EnvironmentTask.installKernel:
          await _install(desktop: false);
        case EnvironmentTask.installDesktop:
          if (!baseReady) throw StateError(tr('请先安装运行内核'));
          await _install(desktop: true);
        case EnvironmentTask.updateDesktop:
          if (!desktopInstalled) throw StateError(tr('请先安装桌面环境'));
          await _install(desktop: true, updateDesktop: true);
        case EnvironmentTask.startKernel:
          if (!baseReady) throw StateError(tr('请先安装运行内核'));
          await _start(RuntimeProfile.linuxCli);
        case EnvironmentTask.startDesktop:
          if (!desktopInstalled) throw StateError(tr('请先安装桌面环境'));
          await _start(RuntimeProfile.xfceDesktop);
        case EnvironmentTask.stopKernel:
          await _stop();
          final prefs = await _prefs.load();
          await _prefs.save(prefs.copyWith(autoStartLocal: false));
        case EnvironmentTask.stopDesktop:
          if (status?.profile == RuntimeProfile.xfceDesktop.id) {
            await _start(RuntimeProfile.linuxCli);
          }
        case EnvironmentTask.checkUpdates:
          phase = tr('正在检查内核更新…');
          _emit();
          update = await _images.checkKernelUpdate(customMirrorBase: _mirror);
          notice = update!.hasUpdate
              ? tr("发现内核新版本 {arg0}，可在上方更新。", [update!.artifact.version])
              : tr('运行内核已是当前下载源的最新版本。');
        case EnvironmentTask.updateKernel:
          if (update == null || !update!.hasUpdate) {
            throw StateError(tr('请先检查更新'));
          }
          await _images.updateKernelOnly(
            check: update!,
            customMirrorBase: _mirror,
            onProgress: _onProgress,
          );
          await refresh();
          if (installed?.kernelVersion != update!.artifact.version) {
            throw StateError(tr('更新后版本检测未通过'));
          }
          update = null;
      }
      if (next != EnvironmentTask.checkUpdates) notice = tr('操作完成。');
    } catch (e) {
      failedTask = next;
      error = switch (next) {
        EnvironmentTask.installKernel ||
        EnvironmentTask.installDesktop => tr('安装未完成，请重试。已安装的组件会保留。'),
        EnvironmentTask.startKernel ||
        EnvironmentTask.startDesktop => tr('启动失败，请重试。'),
        EnvironmentTask.checkUpdates => tr('检查更新失败，请检查网络或下载源后重试。'),
        EnvironmentTask.updateKernel ||
        EnvironmentTask.updateDesktop => tr('更新未完成，请重试。'),
        _ => tr('操作未完成，请重试。'),
      };
      details = '$e';
    } finally {
      await refresh();
      task = null;
      phase = null;
      progress = null;
      _emit();
    }
  }

  String? get _mirror =>
      customMirrorBase.trim().isEmpty ? null : customMirrorBase.trim();
  RuntimeProfile? get _runningProfile => status?.running == true
      ? (status?.profile == RuntimeProfile.xfceDesktop.id
            ? RuntimeProfile.xfceDesktop
            : RuntimeProfile.linuxCli)
      : null;

  Future<void> _install({
    required bool desktop,
    bool updateDesktop = false,
  }) async {
    phase = tr('正在获取安装信息…');
    _emit();
    final bundled = desktop && !updateDesktop
        ? await _images.bundledDesktopManifest()
        : null;
    final manifest =
        bundled ??
        (await _images.fetchManifestWithFallback(customMirrorBase: _mirror))
            .manifest;
    if (desktop && !manifest.artifacts.containsKey('xfce4-desktop')) {
      throw StateError(tr('安装源缺少组件：xfce4-desktop'));
    }
    final required = <String>[
      if (!installed!.rootfsInstalled) 'android-proot-base',
      if (!installed!.kernelInstalled) 'kernel',
      if (desktop &&
          (!desktopInstalled ||
              (updateDesktop &&
                  installed!.xfceDesktopVersion !=
                      manifest.artifacts['xfce4-desktop']!.version)))
        'xfce4-desktop',
    ];
    // Validate every dependency before changing the existing environment.
    for (final id in required) {
      if (!manifest.artifacts.containsKey(id)) {
        throw StateError(tr("安装源缺少组件：{arg0}", [id]));
      }
    }
    final previous = _runningProfile;
    if (previous != null && required.contains('android-proot-base')) {
      await _stop();
    }
    for (final id in required) {
      final artifact = manifest.artifacts[id]!;
      if (id == 'xfce4-desktop') {
        await _images.installOverlayLayer(
          bundled: bundled != null,
          manifest: manifest,
          artifact: artifact,
          customMirrorBase: _mirror,
          onProgress: _onProgress,
        );
      } else {
        await _images.installArtifact(
          manifest: manifest,
          artifact: artifact,
          slot: id == 'kernel' ? 'kernel' : 'rootfs',
          customMirrorBase: _mirror,
          onProgress: _onProgress,
        );
      }
    }
    await refresh();
    if (!baseReady || (desktop && !desktopInstalled)) {
      throw StateError(tr('安装后组件检测未通过'));
    }
    if (previous != null && required.isNotEmpty) await _start(previous);
    // A fresh installation stays stopped until the user chooses Start.
  }

  Future<void> _stop() async {
    phase = tr('正在停止本地服务…');
    _emit();
    await runtime.stop();
    final deadline = DateTime.now().add(const Duration(seconds: 10));
    while ((await runtime.getStatus()).running) {
      if (DateTime.now().isAfter(deadline)) throw StateError(tr('停止服务超时'));
      await Future<void>.delayed(const Duration(milliseconds: 200));
    }
  }

  Future<void> _start(RuntimeProfile profile) async {
    phase = profile == RuntimeProfile.xfceDesktop
        ? tr('正在启动并验证桌面…')
        : tr('正在启动并验证运行内核…');
    progress = null;
    _emit();
    if ((await runtime.getStatus()).running) await _stop();
    await runtime.startProfile(profile);
    final discovery = await runtime.waitForLocalDiscovery(
      timeout: const Duration(seconds: 30),
    );
    if (discovery == null) throw StateError(tr('本地服务启动超时'));
    if (profile == RuntimeProfile.xfceDesktop) {
      final deadline = DateTime.now().add(const Duration(seconds: 35));
      var ready = false;
      while (!ready && DateTime.now().isBefore(deadline)) {
        final current = await runtime.getStatus();
        ready = await _probeDesktop(
          current.vncPort > 0 ? current.vncPort : 6080,
        );
        if (!ready) {
          await Future<void>.delayed(const Duration(milliseconds: 500));
        }
      }
      if (!ready) throw StateError(tr('桌面连接验证超时'));
    }
    final prefs = await _prefs.load();
    // Never silently switch a remotely connected user to the local account.
    await _prefs.save(
      prefs.copyWith(localProfile: profile, autoStartLocal: true),
    );
  }

  void _onProgress(int bytes, int expected, String stage) {
    received = bytes;
    total = expected;
    final downloading = stage.contains(tr('下载')) || stage.contains(tr('缓存'));
    progress = downloading && expected > 0
        ? (bytes / expected).clamp(0.0, 1.0)
        : null;
    phase = stage.contains(tr('校验'))
        ? tr('正在校验安装包…')
        : stage.contains(tr('解压'))
        ? tr('正在安装组件…')
        : stage.contains(tr('重启'))
        ? tr('正在重启本地服务…')
        : stage.startsWith(tr('已安装'))
        ? tr('正在验证安装结果…')
        : tr('正在下载安装包…');
    _emit();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
