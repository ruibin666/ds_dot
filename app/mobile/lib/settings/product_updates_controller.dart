import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../runtime/image_manager.dart';
import '../runtime/update_sources.dart';
import '../runtime/runtime_controller.dart';
import '../runtime/runtime_models.dart';

class ProductUpdatesController extends ChangeNotifier {
  ProductUpdatesController({RuntimeController? runtime})
    : runtime = runtime ?? RuntimeController();
  static final instance = ProductUpdatesController();
  final RuntimeController runtime;
  late final images = ImageManager(runtime);
  Future<void>? _bootstrap;
  bool checking = false;
  bool updating = false;
  bool enabled = false;
  String skipped = '';
  String currentVersion = '';
  int currentBuild = 0;
  String message = '';
  RuntimeManifest? release;
  List<String> changes = [];
  String? downloadedApk;
  double? progress;
  bool get hasUpdate => changes.isNotEmpty;
  String get releaseId => '${release?.githubRepo}/${release?.githubTag}';
  bool get needsApp =>
      (release?.appBuild ?? 0) > currentBuild && release?.appArtifact != null;

  Future<void> load() async {
    final info = await runtime.productUpdateInfo();
    enabled = onlineUpdatesEnabled && (info['enabled'] as bool);
    skipped = info['skipped'] as String;
    currentVersion = info['version'] as String;
    currentBuild = (info['build'] as num).toInt();
    notifyListeners();
  }

  Future<void> ensureBase() =>
      _bootstrap ??= _installBase().catchError((Object error) {
        _bootstrap = null;
        message = tr('基础环境准备失败，请重试');
        notifyListeners();
        throw error;
      });
  Future<void> _installBase() async {
    message = tr('正在准备本地环境…');
    notifyListeners();
    await images.bootstrapBundled(onProgress: _progress);
    message = '';
    progress = null;
    notifyListeners();
  }

  void _progress(int received, int total, String phase) {
    message = phase;
    progress = total > 0 ? received / total : null;
    notifyListeners();
  }

  Future<bool> check({bool manual = false}) async {
    if (!onlineUpdatesEnabled || checking || updating) return false;
    await load();
    if (!manual && !enabled) return false;
    checking = true;
    message = tr('正在检查更新…');
    notifyListeners();
    try {
      final previous = releaseId;
      release = (await images.fetchManifestWithFallback()).manifest;
      if (previous != releaseId) downloadedApk = null;
      final installed = await runtime.inspectInstalled();
      changes = [
        if (needsApp) tr("客户端 {arg0}", [release!.appArtifact!.version]),
        if (installed.kernelInstalled &&
            installed.kernelVersion != release!.artifacts['kernel']!.version)
          tr('Agent 内核'),
        if (installed.xfceDesktopInstalled &&
            release!.artifacts['xfce4-desktop'] != null &&
            installed.xfceDesktopVersion !=
                release!.artifacts['xfce4-desktop']!.version)
          tr('桌面与浏览器'),
      ];
      message = hasUpdate
          ? tr("发现新版本 {arg0}", [
              release!.productVersion.isEmpty
                  ? release!.githubTag
                  : release!.productVersion,
            ])
          : tr('已是最新版本');
      return hasUpdate && (manual || skipped != releaseId);
    } catch (error) {
      message = tr('检查更新失败，请检查网络和下载源');
      return false;
    } finally {
      checking = false;
      notifyListeners();
    }
  }

  Future<void> skip() async {
    skipped = releaseId;
    await runtime.saveProductUpdatePreferences(skipped: skipped);
    notifyListeners();
  }

  Future<void> setEnabled(bool value) async {
    if (!onlineUpdatesEnabled) return;
    enabled = value;
    await runtime.saveProductUpdatePreferences(enabled: value);
    notifyListeners();
  }

  Future<void> apply() async {
    if (!onlineUpdatesEnabled || updating || release == null) return;
    updating = true;
    notifyListeners();
    try {
      if (needsApp) {
        downloadedApk ??= await images.downloadApp(
          release!,
          onProgress: _progress,
        );
        final opened = await runtime.installApp(downloadedApk!);
        message = opened ? tr('请在系统页面确认安装') : tr('允许安装后，返回点击“安装更新”');
        return;
      }
      final installed = await runtime.inspectInstalled();
      final kernel = release!.artifacts['kernel']!;
      if (installed.kernelVersion != kernel.version) {
        await images.installArtifact(
          manifest: release!,
          artifact: kernel,
          slot: 'kernel',
          onProgress: _progress,
        );
      }
      final desktop = release!.artifacts['xfce4-desktop'];
      if (installed.xfceDesktopInstalled &&
          desktop != null &&
          installed.xfceDesktopVersion != desktop.version) {
        await images.installOverlayLayer(
          manifest: release!,
          artifact: desktop,
          onProgress: _progress,
        );
      }
      changes = [];
      message = tr('更新完成');
    } catch (error) {
      message = tr('更新未完成，请重试');
    } finally {
      updating = false;
      progress = null;
      notifyListeners();
    }
  }
}
