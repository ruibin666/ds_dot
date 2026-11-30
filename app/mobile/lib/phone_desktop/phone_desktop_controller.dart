import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

class PhoneDesktopStatus {
  const PhoneDesktopStatus({
    this.androidOk = false,
    this.sdkInt = 0,
    this.wirelessDebugging,
    this.paired = false,
    this.pairPort = 0,
    this.connectPort = 0,
    this.connected = false,
    this.displayActive = false,
    this.controlEnabled = false,
    this.displayId = -1,
    this.width = 720,
    this.height = 1560,
    this.bridgePort = 0,
    this.lastError,
  });

  final bool androidOk;
  final int sdkInt;
  final bool? wirelessDebugging;
  final bool paired;
  final int pairPort;
  final int connectPort;
  final bool connected;
  final bool displayActive;
  final bool controlEnabled;
  final int displayId;
  final int width;
  final int height;
  final int bridgePort;
  final String? lastError;

  String get summaryLabel {
    if (displayActive) return tr("运行中 · #{arg0}", [displayId]);
    if (!androidOk) return tr('需 Android 14+');
    if (!paired) return tr('未配对无线调试');
    if (wirelessDebugging == false) return tr('无线调试未开启');
    return tr('已配对 · 待启动');
  }

  factory PhoneDesktopStatus.fromMap(Map<Object?, Object?> map) =>
      PhoneDesktopStatus(
        androidOk: map['android_ok'] as bool? ?? false,
        sdkInt: (map['sdk_int'] as num?)?.toInt() ?? 0,
        wirelessDebugging: map['wireless_debugging'] as bool?,
        paired: map['paired'] as bool? ?? false,
        pairPort: (map['pair_port'] as num?)?.toInt() ?? 0,
        connectPort: (map['connect_port'] as num?)?.toInt() ?? 0,
        connected: map['connected'] as bool? ?? false,
        displayActive: map['display_active'] as bool? ?? false,
        controlEnabled:
            map['restore_enabled'] as bool? ??
            map['display_active'] as bool? ??
            false,
        displayId: (map['display_id'] as num?)?.toInt() ?? -1,
        width: (map['width'] as num?)?.toInt() ?? 720,
        height: (map['height'] as num?)?.toInt() ?? 1560,
        bridgePort: (map['bridge_port'] as num?)?.toInt() ?? 0,
        lastError: map['last_error'] as String?,
      );
}

class PhoneAppEntry {
  const PhoneAppEntry({required this.packageName, required this.label});

  final String packageName;
  final String label;

  factory PhoneAppEntry.fromMap(Map<Object?, Object?> map) => PhoneAppEntry(
    packageName: map['package'] as String? ?? '',
    label: map['label'] as String? ?? '',
  );
}

class PhoneDesktopFrame {
  const PhoneDesktopFrame({
    required this.seq,
    required this.state,
    required this.width,
    required this.height,
    this.jpeg,
    this.error,
  });

  final int seq;
  final String state;
  final int width;
  final int height;
  final Uint8List? jpeg;
  final String? error;

  factory PhoneDesktopFrame.fromMap(Map<Object?, Object?> map) =>
      PhoneDesktopFrame(
        seq: (map['seq'] as num?)?.toInt() ?? 0,
        state: map['state'] as String? ?? 'waiting',
        width: (map['width'] as num?)?.toInt() ?? 720,
        height: (map['height'] as num?)?.toInt() ?? 1560,
        jpeg: map['jpeg'] as Uint8List?,
        error: map['error'] as String?,
      );
}

/// Controller for Self-ADB (zero third-party apps) Android Phone Virtual Desktop.
class PhoneDesktopController extends ChangeNotifier {
  PhoneDesktopController({
    MethodChannel? methodChannel,
    EventChannel? frameChannel,
  }) : _method =
           methodChannel ??
           const MethodChannel('dev.personalagent/phone_desktop'),
       _frames =
           frameChannel ??
           const EventChannel('dev.personalagent/phone_desktop_frames');

  final MethodChannel _method;
  final EventChannel _frames;

  PhoneDesktopStatus _status = const PhoneDesktopStatus();
  bool _busy = false;
  String mode = 'ask';
  Map<String, String> appRules = {};
  Map<String, String> defaultApps = {};
  bool policiesLoaded = false;

  void _readPolicies(Map<Object?, Object?> raw) {
    mode = raw['mode'] as String? ?? 'ask';
    appRules = Map<String, String>.from(raw['rules'] as Map? ?? {});
    defaultApps = Map<String, String>.from(raw['defaults'] as Map? ?? {});
    policiesLoaded = true;
  }

  Future<void> setPolicy({String? mode, String? package, String? rule}) async {
    _busy = true;
    _errorText = null;
    _notify();
    try {
      final result = await _method.invokeMethod<Map<Object?, Object?>>(
        'setPolicies',
        {'mode': ?mode, 'package': ?package, 'rule': ?rule},
      );
      _readPolicies(result!);
    } catch (_) {
      _errorText = tr('权限保存失败，请重试');
    } finally {
      _busy = false;
      _notify();
    }
  }

  String? _errorText;
  bool _disposed = false;
  Future<void>? _refreshing;

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  PhoneDesktopStatus get status => _status;
  bool get busy => _busy;
  String? get errorText => _errorText;

  static ({double x, double y}) mapTouchToDisplay({
    required double localX,
    required double localY,
    required double boxWidth,
    required double boxHeight,
    required int displayWidth,
    required int displayHeight,
  }) {
    if (boxWidth <= 0 || boxHeight <= 0) return (x: 0, y: 0);
    final nx = (localX / boxWidth).clamp(0.0, 1.0);
    final ny = (localY / boxHeight).clamp(0.0, 1.0);
    return (x: nx * displayWidth, y: ny * displayHeight);
  }

  Stream<PhoneDesktopFrame> frameStream() =>
      _frames.receiveBroadcastStream().map((event) {
        if (event is Map<Object?, Object?>) {
          return PhoneDesktopFrame.fromMap(event);
        }
        return const PhoneDesktopFrame(
          seq: 0,
          state: 'unavailable',
          width: 720,
          height: 1560,
        );
      });

  Future<void> refresh() =>
      _refreshing ??= _refresh().whenComplete(() => _refreshing = null);

  Future<void> _refresh() async {
    _errorText = null;
    try {
      final raw = await _method.invokeMethod<Map<Object?, Object?>>(
        'getStatus',
      );
      _status = PhoneDesktopStatus.fromMap(raw ?? const {});
      final policies = await _method.invokeMethod<Map<Object?, Object?>>(
        'getPolicies',
      );
      if (policies != null) _readPolicies(policies);
      _notify();
    } catch (e) {
      _errorText = tr("读取手机副桌面状态失败：{arg0}", [e]);
      _notify();
    }
  }

  Future<void> startDiscovery() async {
    try {
      await _method.invokeMethod<Map<Object?, Object?>>('startDiscovery');
    } catch (_) {}
  }

  Future<void> stopDiscovery() async {
    try {
      await _method.invokeMethod<bool>('stopDiscovery');
    } catch (_) {}
  }

  Future<void> openWirelessSettings() async {
    try {
      await _method.invokeMethod<bool>('openWirelessSettings');
    } catch (_) {}
  }

  Future<void> beginNotificationPairing() async {
    try {
      await _method.invokeMethod<bool>('beginNotificationPairing');
    } catch (_) {}
  }

  Future<void> dismissPairingNotification() async {
    try {
      await _method.invokeMethod<bool>('dismissPairingNotification');
    } catch (_) {}
  }

  Future<bool> pair({required String code, int? port}) async {
    _busy = true;
    _errorText = null;
    _notify();
    try {
      final res = await _method.invokeMethod<Map<Object?, Object?>>('pair', {
        'code': code.trim(),
        if (port != null && port > 0) 'port': port,
      });
      final ok = res?['ok'] as bool? ?? false;
      if (!ok) {
        _errorText = _friendlyError(res?['error'] as String?);
      }
      await refresh();
      return ok;
    } catch (e) {
      _errorText = tr("无线调试配对失败：{arg0}", [e]);
      return false;
    } finally {
      _busy = false;
      _notify();
    }
  }

  Future<bool> startDisplay({
    int width = 720,
    int height = 1560,
    int dpi = 320,
    int? connectPort,
  }) async {
    _busy = true;
    _errorText = null;
    _notify();
    try {
      final res = await _method.invokeMethod<Map<Object?, Object?>>(
        'startDisplay',
        {
          'width': width,
          'height': height,
          'dpi': dpi,
          if (connectPort != null && connectPort > 0)
            'connectPort': connectPort,
        },
      );
      final ok = res?['ok'] as bool? ?? false;
      if (!ok) {
        _errorText = _friendlyError(res?['error'] as String?);
      }
      await refresh();
      return ok;
    } catch (e) {
      _errorText = tr("启动手机副桌面失败：{arg0}", [e]);
      return false;
    } finally {
      _busy = false;
      _notify();
    }
  }

  Future<void> stopDisplay() async {
    _busy = true;
    _errorText = null;
    _notify();
    try {
      final result = await _method.invokeMethod<Map<Object?, Object?>>(
        'stopDisplay',
      );
      if (result?['ok'] != true) {
        _errorText = _friendlyError(result?['error'] as String?);
      }
      await refresh();
    } catch (e) {
      _errorText = tr("关闭手机副桌面失败：{arg0}", [e]);
    } finally {
      _busy = false;
      _notify();
    }
  }

  Future<bool> launchApp(String packageName) async {
    _errorText = null;
    try {
      final res = await _method.invokeMethod<Map<Object?, Object?>>(
        'launchApp',
        {'package': packageName},
      );
      final ok = res?['ok'] as bool? ?? false;
      if (!ok) _errorText = _friendlyError(res?['error'] as String?);
      await refresh();
      return ok;
    } catch (e) {
      _errorText = tr("在副桌面启动应用失败：{arg0}", [e]);
      _notify();
      return false;
    }
  }

  Future<Uint8List?> loadAppIcon(String packageName) async {
    try {
      return await _method.invokeMethod<Uint8List>('appIcon', {
        'package': packageName,
      });
    } on PlatformException {
      return null;
    }
  }

  Future<List<PhoneAppEntry>> listApps() async {
    _errorText = null;
    try {
      final raw =
          await _method.invokeMethod<List<Object?>>('listApps') ?? const [];
      return raw
          .whereType<Map<Object?, Object?>>()
          .map(PhoneAppEntry.fromMap)
          .where((e) => e.packageName.isNotEmpty)
          .toList();
    } catch (_) {
      _errorText = tr('读取应用列表失败，请检查副桌面连接后重试');
      _notify();
      return [];
    }
  }

  Future<void> _control(String method, Map<String, Object> arguments) async {
    try {
      final result = await _method.invokeMethod<Map<Object?, Object?>>(
        method,
        arguments,
      );
      _errorText = result?['ok'] == true
          ? null
          : _friendlyError(result?['error'] as String?);
    } catch (_) {
      _errorText = tr('副桌面连接已中断，请刷新状态并重新开启');
    }
    _notify();
  }

  Future<void> tap(double x, double y) async {
    await _control('tap', {'x': x, 'y': y});
  }

  Future<void> swipe(
    double x1,
    double y1,
    double x2,
    double y2, {
    int durationMs = 260,
  }) async {
    await _control('swipe', {
      'x1': x1,
      'y1': y1,
      'x2': x2,
      'y2': y2,
      'durationMs': durationMs,
    });
  }

  Future<void> sendKey(String key) async {
    await _control('key', {'key': key});
  }

  Future<void> inputText(String text) async {
    if (text.isEmpty) return;
    await _control('inputText', {'text': text});
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }

  static String _friendlyError(String? code) => switch (code) {
    'android_14_required' => tr('手机副桌面需要 Android 14 及以上系统'),
    'invalid_code' => tr('请输入 6 位数字配对码'),
    'pair_port_missing' => tr('未自动发现配对端口，请手动填写「无线调试」里显示的 5 位端口号'),
    'pair_rejected' => tr('配对失败，请确认 6 位配对码和端口号与当前弹窗一致'),
    'adb_not_paired' => tr('请先完成一次「无线调试」6 位配对码配对'),
    'adb_connect_failed' => tr('未能连上本机无线调试，请确认已开启「无线调试」或手动填写连接端口'),
    'display_not_ready' || 'adb_disconnected' => tr('副桌面连接已中断，请刷新状态并重新开启'),
    'input_rejected' => tr('系统未接受本次操作，请确认副桌面仍在运行后重试'),
    'app_process_handshake_failed' => tr('Shell 副屏宿主启动失败，请重试'),
    'virtual_display_flags_unsupported' => tr('当前系统 ROM 不支持非抢焦虚拟副屏标志'),
    null || '' => tr('操作未成功，请重试'),
    _ => tr("操作失败：{arg0}", [code]),
  };
}
