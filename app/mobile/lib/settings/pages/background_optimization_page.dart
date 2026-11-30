import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../device_bridge/device_bridge_controller.dart';
import '../../runtime/runtime_controller.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

/// Background keep-alive settings: battery optimization exemption + OS app
/// launch management shortcut.
class BackgroundOptimizationPage extends StatefulWidget {
  const BackgroundOptimizationPage({
    super.key,
    this.runtime,
    this.bridgeController,
  });

  final RuntimeController? runtime;
  final DeviceBridgeController? bridgeController;

  @override
  State<BackgroundOptimizationPage> createState() =>
      _BackgroundOptimizationPageState();
}

class _BackgroundOptimizationPageState extends State<BackgroundOptimizationPage>
    with WidgetsBindingObserver {
  late final RuntimeController _runtime;
  late final DeviceBridgeController _bridge;
  late final bool _ownsBridge;
  bool _batteryExempt = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _runtime = widget.runtime ?? RuntimeController();
    _ownsBridge = widget.bridgeController == null;
    _bridge = widget.bridgeController ?? DeviceBridgeController();
    unawaited(_refresh());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_refresh());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    if (_ownsBridge) _bridge.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    try {
      final exempt = await _runtime.isBatteryOptimizationExempt();
      if (mounted) setState(() => _batteryExempt = exempt);
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    return SettingsSubpage(
      title: tr('后台运行'),
      children: [
        SettingsGroup(
          label: tr('保活'),
          children: [
            SettingsRow(
              icon: 'lightning',
              label: tr('忽略电池优化'),
              statusDot: _batteryExempt ? s.online : s.offline,
              value: _batteryExempt ? tr('已开启') : tr('去开启'),
              showChevron: !_batteryExempt,
              onTap: () async {
                await _runtime.openBatteryProtectionSettings();
              },
            ),
            SettingsRow(
              icon: 'gear-six',
              label: tr('应用系统设置'),
              onTap: () => unawaited(_bridge.openAppSettings()),
            ),
          ],
        ),
      ],
    );
  }
}
