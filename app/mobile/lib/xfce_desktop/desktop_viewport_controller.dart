import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../gateway/gateway_client.dart';
import '../runtime/connection_prefs.dart';
import '../runtime/image_manager.dart';
import '../runtime/runtime_controller.dart';
import '../runtime/runtime_models.dart';

/// Reusable controller for the offline macOS-styled XFCE virtual desktop (Profile 3).
/// Manages on-demand overlay installation, Xvnc/noVNC lifecycle, and readiness probing.
class DesktopViewportController extends ChangeNotifier {
  DesktopViewportController({
    RuntimeController? runtime,
    ImageManager? images,
    ConnectionPrefsStore? prefsStore,
    Future<bool> Function(int port)? probeNoVnc,
  }) : _runtime = runtime ?? RuntimeController(),
       _images = images ?? ImageManager(runtime ?? RuntimeController()),
       _prefsStore =
           prefsStore ??
           ConnectionPrefsStore(runtime: runtime ?? RuntimeController()),
       _probeOverride = probeNoVnc;

  final RuntimeController _runtime;
  final ImageManager _images;
  final ConnectionPrefsStore _prefsStore;
  final Future<bool> Function(int port)? _probeOverride;

  InstalledRuntimeInfo? installed;
  RuntimeStatus? status;
  bool vncReachable = false;
  String? desktopState;
  GatewayClient? _desktopClient;
  int desktopRevision = 0;
  bool get isDesktopPaused => desktopState == 'paused';
  bool busy = false;
  double? progress;
  String? progressStage;
  String? errorText;
  bool _disposed = false;
  Future<void>? _inFlightRefresh;
  Timer? _heartbeatTimer;

  bool get isXfceInstalled => installed?.xfceDesktopInstalled == true;
  bool get isBaseInstalled => installed?.readyForLinux == true;
  bool get isXfceRunning => desktopState != null
      ? desktopState == 'running'
      : status?.running == true &&
            status?.profile == RuntimeProfile.xfceDesktop.id;
  int get vncPort => (status?.vncPort ?? 0) > 0 ? status!.vncPort : 6080;

  void _emit() {
    if (!_disposed) notifyListeners();
  }

  /// Starts periodic liveness polling while the viewport page is visible so an
  /// unexpected PRoot/noVNC failure reaches the existing error feedback.
  void startMonitoring({Duration interval = const Duration(seconds: 3)}) {
    _heartbeatTimer?.cancel();
    _heartbeatTimer = Timer.periodic(interval, (_) {
      if (!busy && !_disposed) {
        unawaited(refresh());
      }
    });
  }

  void stopMonitoring() {
    _heartbeatTimer?.cancel();
    _heartbeatTimer = null;
  }

  @override
  void dispose() {
    _disposed = true;
    stopMonitoring();
    _desktopClient?.close(force: true);
    super.dispose();
  }

  String get summaryLabel {
    if (isDesktopPaused) return tr('已暂停');
    if (isXfceRunning && vncReachable) return tr('运行中');
    if (isXfceRunning) return tr('启动中');
    if (isXfceInstalled) return tr('已安装');
    return tr('未安装');
  }

  /// Auto-connecting, viewport-scaled noVNC URL hosted inside local PRoot.
  Uri get noVncUrl => Uri.parse(
    'http://127.0.0.1:$vncPort/vnc_lite.html?autoconnect=true&resize=scale&reconnect=true&reconnect_delay=1000',
  );

  Future<void> refresh() {
    final existing = _inFlightRefresh;
    if (existing != null) return existing;
    final future = _doRefresh();
    _inFlightRefresh = future;
    future.whenComplete(() {
      if (identical(_inFlightRefresh, future)) {
        _inFlightRefresh = null;
      }
    });
    return future;
  }

  Future<void> _doRefresh() async {
    try {
      installed = await _runtime.inspectInstalled();
      status = await _runtime.getStatus();
      if (_desktopClient != null) {
        desktopState =
            (await _desktopClient!.desktopStatus())['state'] as String;
      }
      vncReachable = isXfceRunning ? await probeNoVnc(vncPort) : false;
      if (isXfceRunning && !vncReachable && !busy) {
        errorText = tr('电脑桌面连接失败，请重试启动或重启');
      } else if (vncReachable) {
        errorText = null;
      }
      _emit();
    } catch (e) {
      errorText = tr('电脑桌面操作未完成，请重试');
      _emit();
    }
  }

  Future<bool> probeNoVnc(int port) async {
    if (_probeOverride != null) return _probeOverride(port);
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 2);
    try {
      final req = await client
          .getUrl(Uri.parse('http://127.0.0.1:$port/vnc_lite.html'))
          .timeout(const Duration(seconds: 2));
      final res = await req.close().timeout(const Duration(seconds: 2));
      await res.drain<void>().timeout(const Duration(seconds: 2));
      return res.statusCode == HttpStatus.ok;
    } catch (_) {
      return false;
    } finally {
      client.close(force: true);
    }
  }

  /// Installs missing base/XFCE overlay layers (if needed) and starts `xfce-desktop` profile.
  Future<bool> installAndStart({String? customMirrorBase}) async {
    if (busy) return false;
    busy = true;
    errorText = null;
    progress = null;
    progressStage = tr('正在检查运行环境...');
    notifyListeners();

    try {
      installed = await _runtime.inspectInstalled();
      final needsBase = installed?.readyForLinux != true;
      final needsXfce = installed?.xfceDesktopInstalled != true;

      if (needsBase || needsXfce) {
        progressStage = tr('正在连接镜像源...');
        notifyListeners();
        final fetched = await _images.fetchManifestWithFallback(
          customMirrorBase: customMirrorBase,
        );
        final manifest = fetched.manifest;

        if (installed?.kernelInstalled != true) {
          final kernel = manifest.artifacts['kernel'];
          if (kernel == null) throw StateError(tr('镜像清单中缺少 kernel'));
          await _images.installArtifact(
            manifest: manifest,
            artifact: kernel,
            slot: 'kernel',
            customMirrorBase: customMirrorBase,
            onProgress: _onProgress,
          );
        }
        if (installed?.rootfsInstalled != true) {
          final rootfs = manifest.artifacts['android-proot-base'];
          if (rootfs == null) {
            throw StateError(tr('镜像清单中缺少 android-proot-base'));
          }
          await _images.installArtifact(
            manifest: manifest,
            artifact: rootfs,
            slot: 'rootfs',
            customMirrorBase: customMirrorBase,
            onProgress: _onProgress,
          );
        }
        if (needsXfce) {
          final xfce = manifest.artifacts['xfce4-desktop'];
          if (xfce == null) {
            throw StateError(tr('镜像清单中尚未发布 xfce4-desktop 桌面扩展包'));
          }
          await _images.installOverlayLayer(
            manifest: manifest,
            artifact: xfce,
            customMirrorBase: customMirrorBase,
            onProgress: _onProgress,
          );
        }
      }

      progress = null;
      progressStage = tr('正在启动云电脑...');
      notifyListeners();

      await _runtime.startProfile(RuntimeProfile.xfceDesktop);
      final discovery = await _runtime.waitForLocalDiscovery(
        timeout: const Duration(seconds: 30),
      );
      if (discovery == null) {
        throw StateError(tr('本地引擎启动超时，请在「本地引擎 → 高级与日志」排查'));
      }

      // Wait for noVNC loopback HTTP server to come online (first boot compiles GTK caches)
      progressStage = tr('首次启动正在初始化主题与字体缓存...');
      notifyListeners();
      final ready = await _waitForNoVnc(
        vncPort,
        timeout: const Duration(seconds: 35),
      );
      if (!ready) {
        throw StateError(tr('noVNC 服务启动超时，请稍后刷新或查看引擎日志'));
      }

      final prefs = await _prefsStore.load();
      await _prefsStore.save(
        prefs.copyWith(
          mode: ConnectionMode.local,
          autoStartLocal: true,
          localProfile: RuntimeProfile.xfceDesktop,
        ),
      );
      await refresh();
      return true;
    } catch (e) {
      errorText = tr('电脑桌面操作未完成，请重试');
      await refresh();
      return false;
    } finally {
      busy = false;
      progress = null;
      progressStage = null;
      notifyListeners();
    }
  }

  /// Stops XFCE/Xvnc and switches the local engine back to lightweight `linux-cli` mode.
  Future<void> switchBackToCliMode() async {
    if (busy) return;
    busy = true;
    errorText = null;
    progressStage = tr('正在关闭副桌面并切回节能 CLI 模式...');
    notifyListeners();
    try {
      await _runtime.startProfile(RuntimeProfile.linuxCli);
      await _runtime.waitForLocalDiscovery(
        timeout: const Duration(seconds: 20),
      );
      final prefs = await _prefsStore.load();
      await _prefsStore.save(
        prefs.copyWith(localProfile: RuntimeProfile.linuxCli),
      );
    } catch (e) {
      errorText = tr('电脑桌面操作未完成，请重试');
    } finally {
      busy = false;
      progressStage = null;
      await refresh();
    }
  }

  Future<void> connectDesktopControls() async {
    try {
      final discovery = await _runtime.readLocalDiscovery();
      if (discovery == null) throw StateError(tr('本地引擎未启动'));
      final session = await _runtime.exchangeLocalSession(discovery);
      _desktopClient?.close();
      _desktopClient = GatewayClient(
        requestTimeout: const Duration(seconds: 90),
      )..selectServer(discovery.origin, existingSession: session);
      await refresh();
    } catch (e) {
      errorText = tr('电脑桌面操作未完成，请重试');
      _emit();
    }
  }

  Future<void> controlDesktop(String action) async {
    if (busy) return;
    busy = true;
    errorText = null;
    _emit();
    try {
      if (_desktopClient == null) await connectDesktopControls();
      final client = _desktopClient;
      if (client == null) throw StateError(errorText ?? tr('本地引擎未连接'));
      desktopState = (await client.controlDesktop(action))['state'] as String;
      desktopRevision++;
      await refresh();
    } catch (e) {
      errorText = tr('电脑桌面操作未完成，请重试');
    } finally {
      busy = false;
      _emit();
    }
  }

  Future<bool> openInSystemBrowser() => _runtime.openBrowser(noVncUrl);

  Future<bool> _waitForNoVnc(
    int port, {
    Duration timeout = const Duration(seconds: 30),
  }) async {
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      if (await probeNoVnc(port)) return true;
      await Future<void>.delayed(const Duration(milliseconds: 500));
    }
    return false;
  }

  void _onProgress(int received, int total, String stage) {
    progress = total > 0 ? (received / total).clamp(0.0, 1.0) : null;
    progressStage = stage;
    notifyListeners();
  }
}
