import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../device_bridge/device_bridge_controller.dart';
import '../../runtime/runtime_controller.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

List<(String, String, String)> get _regularPermissions =>
    <(String, String, String)>[
      ('files', 'folder', tr('文件访问')),
      ('recent_media', 'images', tr('相册')),
      ('calendar', 'calendar-blank', tr('日历')),
      ('location', 'map-pin', tr('位置')),
      ('contacts', 'address-book', tr('通讯录')),
    ];

List<(String, String, String)> get _deepPermissions =>
    <(String, String, String)>[
      ('notification_listener', 'bell', tr('读取应用通知')),
      ('sms', 'chat-circle-dots', tr('短信')),
      ('usage_stats', 'chart-bar', tr('应用使用情况')),
    ];

/// Device OS privacy permissions split into regular and deep-access groups.
class SystemPermissionsPage extends StatefulWidget {
  const SystemPermissionsPage({super.key, this.controller, this.runtime});

  final DeviceBridgeController? controller;
  final RuntimeController? runtime;

  @override
  State<SystemPermissionsPage> createState() => _SystemPermissionsPageState();
}

class _SystemPermissionsPageState extends State<SystemPermissionsPage>
    with WidgetsBindingObserver {
  late final DeviceBridgeController _bridge;
  late final bool _ownsBridge;
  late final RuntimeController _runtime;
  bool? _batteryExempt;
  bool _batteryReadFailed = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _ownsBridge = widget.controller == null;
    _bridge = widget.controller ?? DeviceBridgeController();
    _bridge.addListener(_changed);
    _runtime = widget.runtime ?? RuntimeController();
    unawaited(_refresh());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_refresh());
    }
  }

  Future<void> _refresh() async {
    await Future.wait([_bridge.refresh(), _refreshBattery()]);
  }

  Future<void> _refreshBattery() async {
    try {
      final exempt = await _runtime.isBatteryOptimizationExempt();
      if (mounted) {
        setState(() {
          _batteryExempt = exempt;
          _batteryReadFailed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _batteryReadFailed = true);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _bridge.removeListener(_changed);
    if (_ownsBridge) _bridge.dispose();
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  bool _isGranted(String id) =>
      _bridge.snapshot.capabilities[id]?.isGranted == true;

  Future<void> _tapPermission(String id) async {
    if (_isGranted(id) &&
        id != 'files' &&
        id != 'notification_listener' &&
        id != 'usage_stats') {
      await _bridge.openAppSettings();
      return;
    }
    await _bridge.requestPermission(id);
    await _bridge.refresh();
  }

  Widget _buildRow(SettingsStyle s, String id, String icon, String label) {
    final capability = _bridge.snapshot.capabilities[id];
    final granted = capability?.isGranted == true;
    return SettingsRow(
      icon: icon,
      label: label,
      statusDot: granted ? s.online : null,
      value: capability == null
          ? (_bridge.loading ? '…' : tr('未就绪'))
          : !capability.supported
          ? tr('不支持')
          : granted
          ? tr('已授权')
          : tr('未授权'),
      enabled: capability?.supported == true && !_bridge.loading,
      onTap: () => unawaited(_tapPermission(id)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    return SettingsSubpage(
      title: tr('权限与后台'),
      children: [
        SettingsGroup(
          label: tr('基础权限'),
          children: [
            for (final (id, icon, label) in _regularPermissions)
              _buildRow(s, id, icon, label),
          ],
        ),
        const SizedBox(height: SettingsStyle.groupGap),
        SettingsGroup(
          label: tr('扩展权限'),
          children: [
            for (final (id, icon, label) in _deepPermissions)
              _buildRow(s, id, icon, label),
          ],
        ),
        const SizedBox(height: SettingsStyle.groupGap),
        SettingsGroup(
          label: tr('后台运行'),
          children: [
            SettingsRow(
              icon: 'lightning',
              label: tr('忽略电池优化'),
              statusDot: _batteryExempt == true ? s.online : null,
              value: _batteryExempt == null
                  ? (_batteryReadFailed ? tr('未就绪') : '…')
                  : _batteryExempt!
                  ? tr('已开启')
                  : tr('未开启'),
              onTap: () => _runtime.openBatteryProtectionSettings(),
            ),
            SettingsRow(
              icon: 'gear-six',
              label: tr('应用系统设置'),
              onTap: () => _bridge.openAppSettings(),
            ),
          ],
        ),
        if (_bridge.errorText != null || _batteryReadFailed)
          SettingsRow(
            icon: 'arrow-clockwise',
            label: tr('部分状态读取失败，点击重试'),
            showChevron: false,
            enabled: !_bridge.loading,
            onTap: _refresh,
          ),
      ],
    );
  }
}
