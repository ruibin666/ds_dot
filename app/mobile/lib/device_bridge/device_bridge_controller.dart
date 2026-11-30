import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

class DeviceCapabilityState {
  const DeviceCapabilityState({
    required this.id,
    required this.supported,
    required this.permission,
    required this.requiresForeground,
  });

  final String id;
  final bool supported;
  final String permission;
  final bool requiresForeground;

  bool get isGranted => supported && permission == 'granted';

  factory DeviceCapabilityState.fromJson(
    String id,
    Map<String, dynamic> json,
  ) => DeviceCapabilityState(
    id: id,
    supported: json['supported'] as bool? ?? false,
    permission: json['permission'] as String? ?? 'denied',
    requiresForeground: json['requires_foreground'] as bool? ?? false,
  );
}

class ShareInboxItem {
  const ShareInboxItem({
    required this.id,
    required this.receivedAtMs,
    required this.mimeType,
    required this.subject,
    required this.text,
    required this.fileCount,
  });

  final String id;
  final int receivedAtMs;
  final String mimeType;
  final String subject;
  final String text;
  final int fileCount;

  factory ShareInboxItem.fromJson(Map<String, dynamic> json) {
    final files = json['files'] as List<dynamic>? ?? const [];
    return ShareInboxItem(
      id: json['id'] as String? ?? '',
      receivedAtMs: (json['received_at_ms'] as num?)?.toInt() ?? 0,
      mimeType: json['mime_type'] as String? ?? 'text/plain',
      subject: json['subject'] as String? ?? '',
      text: json['text'] as String? ?? '',
      fileCount: files.length,
    );
  }
}

class DeviceBridgeSnapshot {
  const DeviceBridgeSnapshot({
    this.platform = 'unknown',
    this.model = '',
    this.osVersion = '',
    this.batteryPercent = -1,
    this.network = 'unknown',
    this.shareInboxCount = 0,
    this.capabilities = const {},
  });

  final String platform;
  final String model;
  final String osVersion;
  final int batteryPercent;
  final String network;
  final int shareInboxCount;
  final Map<String, DeviceCapabilityState> capabilities;

  int get grantedCount => capabilities.values.where((c) => c.isGranted).length;
  int get totalSupportedCount =>
      capabilities.values.where((c) => c.supported).length;

  String get summaryLabel {
    if (totalSupportedCount == 0) return tr('未就绪');
    return tr("{arg0}/{arg1} 已授权", [grantedCount, totalSupportedCount]);
  }

  factory DeviceBridgeSnapshot.fromJson(Map<String, dynamic> json) {
    final device = json['device'] as Map<String, dynamic>? ?? const {};
    final rawCaps = json['capabilities'] as Map<String, dynamic>? ?? const {};
    final caps = <String, DeviceCapabilityState>{};
    for (final entry in rawCaps.entries) {
      if (entry.value is Map<String, dynamic>) {
        caps[entry.key] = DeviceCapabilityState.fromJson(
          entry.key,
          entry.value as Map<String, dynamic>,
        );
      }
    }
    return DeviceBridgeSnapshot(
      platform: json['platform'] as String? ?? 'unknown',
      model: device['model'] as String? ?? '',
      osVersion: device['os_version'] as String? ?? '',
      batteryPercent: (device['battery_percent'] as num?)?.toInt() ?? -1,
      network: device['network'] as String? ?? 'unknown',
      shareInboxCount: (json['share_inbox_count'] as num?)?.toInt() ?? 0,
      capabilities: caps,
    );
  }
}

/// Platform-neutral Flutter controller for `dev.personalagent/device_bridge`.
/// Shared between Android (Kotlin) and future iOS (Swift) host adapters.
class DeviceBridgeController extends ChangeNotifier {
  DeviceBridgeController({MethodChannel? channel})
    : _channel =
          channel ?? const MethodChannel('dev.personalagent/device_bridge');

  final MethodChannel _channel;

  DeviceBridgeSnapshot snapshot = const DeviceBridgeSnapshot();
  List<ShareInboxItem> shareItems = const [];
  bool loading = false;
  String? errorText;
  bool _disposed = false;

  void _emit() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }

  Future<Map<String, dynamic>> invokeRpc(
    String action, [
    Map<String, dynamic> params = const {},
  ]) async {
    final raw = await _channel.invokeMethod<String>('invoke', {
      'action': action,
      'params': params,
    });
    if (raw == null || raw.isEmpty) return const {};
    return jsonDecode(raw) as Map<String, dynamic>;
  }

  Future<void> refresh() async {
    loading = true;
    errorText = null;
    _emit();
    try {
      final capJson = await invokeRpc('capabilities');
      if (capJson['ok'] != true) throw StateError(tr('无法读取系统权限'));
      if (capJson['ok'] == true) {
        snapshot = DeviceBridgeSnapshot.fromJson(capJson);
      }
      final inboxJson = await invokeRpc('share_inbox_list', {'clear': false});
      if (inboxJson['ok'] != true) throw StateError(tr('无法读取分享收件箱'));
      if (inboxJson['ok'] == true) {
        final rawItems = inboxJson['items'] as List<dynamic>? ?? const [];
        shareItems = rawItems
            .whereType<Map<String, dynamic>>()
            .map(ShareInboxItem.fromJson)
            .toList();
      }
    } catch (e) {
      errorText = '$e';
    } finally {
      loading = false;
      _emit();
    }
  }

  Future<void> requestPermission(String capability) async {
    errorText = null;
    try {
      await _channel.invokeMethod<bool>('requestPermission', {
        'capability': capability,
      });
    } catch (e) {
      errorText = '$e';
      _emit();
    }
  }

  Future<bool> importFile() async =>
      await _channel.invokeMethod<bool>('importFile') ?? false;

  Future<void> openAppSettings() async {
    await _channel.invokeMethod<bool>('openAppSettings');
  }

  Future<void> clearShareInbox() async {
    try {
      await invokeRpc('share_inbox_clear');
      await refresh();
    } catch (e) {
      errorText = '$e';
      _emit();
    }
  }
}
