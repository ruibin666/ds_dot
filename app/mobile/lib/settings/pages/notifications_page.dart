import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../chat/widgets/phosphor_icon.dart';
import '../../device_bridge/device_bridge_controller.dart';
import '../../gateway/gateway_client.dart';
import '../settings_gateway_controllers.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

enum ProactivityLevel {
  low('低', 2),
  medium('适中', 5),
  high('高', 10);

  const ProactivityLevel(this._label, this.dailyCap);
  final String _label;
  String get label => tr(_label);
  final int dailyCap;

  static ProactivityLevel fromDailyCap(int cap) {
    if (cap <= 2) return ProactivityLevel.low;
    if (cap >= 8) return ProactivityLevel.high;
    return ProactivityLevel.medium;
  }
}

/// Notifications & Reminders subpage: system notification permission +
/// progressive-disclosure proactive reminders (3-tier level + quiet hours).
class NotificationsPage extends StatefulWidget {
  const NotificationsPage({
    super.key,
    this.client,
    this.proactiveController,
    this.bridgeController,
  });

  final GatewayClient? client;
  final ProactiveSettingsController? proactiveController;
  final DeviceBridgeController? bridgeController;

  @override
  State<NotificationsPage> createState() => _NotificationsPageState();
}

class _NotificationsPageState extends State<NotificationsPage>
    with WidgetsBindingObserver {
  late final DeviceBridgeController _bridge;
  late final bool _ownsBridge;
  ProactiveSettingsController? _proactive;
  bool _ownsProactive = false;
  String? _saveField;
  String? _systemError;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _ownsBridge = widget.bridgeController == null;
    _bridge = widget.bridgeController ?? DeviceBridgeController();
    _bridge.addListener(_changed);
    unawaited(_bridge.refresh());

    if (widget.proactiveController != null) {
      _proactive = widget.proactiveController;
    } else if (widget.client?.origin != null) {
      _proactive = ProactiveSettingsController.forClient(widget.client!);
      _ownsProactive = true;
    }
    _proactive?.addListener(_changed);
    unawaited(_proactive?.load());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_bridge.refresh());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _bridge.removeListener(_changed);
    if (_ownsBridge) _bridge.dispose();
    _proactive?.removeListener(_changed);
    if (_ownsProactive) _proactive?.dispose();
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  bool get _sysGranted =>
      _bridge.snapshot.capabilities['notifications']?.isGranted == true;

  Future<void> _handleSystemTap() async {
    setState(() => _systemError = null);
    try {
      await _bridge.openAppSettings();
    } catch (_) {
      if (mounted) setState(() => _systemError = tr('打开失败，请重试'));
    }
  }

  Future<void> _save(ProactiveConfig config, String field) async {
    setState(() => _saveField = field);
    await _proactive!.update(config);
  }

  String? _saveError(String field) =>
      _saveField == field && _proactive?.error != null ? tr('保存失败，请重试') : null;

  Future<void> _pickLevel(ProactiveConfig cfg) async {
    final current = ProactivityLevel.fromDailyCap(cfg.maxDailyProactive);
    final s = SettingsStyle.of(context);
    final picked = await showSettingsDialog<ProactivityLevel>(context, [
      for (final level in ProactivityLevel.values)
        Builder(
          builder: (ctx) => SettingsRow(
            icon: 'sliders-horizontal',
            label: level.label,
            showChevron: false,
            trailing: current == level
                ? PhosphorIcon('check', size: 18, color: s.ink)
                : null,
            onTap: () => Navigator.of(ctx).pop(level),
          ),
        ),
    ], title: tr('主动程度'));
    if (picked != null && picked != current && mounted) {
      await _save(cfg.copyWith(maxDailyProactive: picked.dailyCap), 'level');
    }
  }

  TimeOfDay _parseTime(String raw, TimeOfDay fallback) {
    final parts = raw.split(':');
    if (parts.length == 2) {
      final h = int.tryParse(parts[0]);
      final m = int.tryParse(parts[1]);
      if (h != null && m != null) return TimeOfDay(hour: h, minute: m);
    }
    return fallback;
  }

  String _fmtTime(TimeOfDay t) =>
      '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';

  Future<void> _pickQuietTime(ProactiveConfig cfg, String which) async {
    final initial = which == 'start'
        ? _parseTime(cfg.quietStart, const TimeOfDay(hour: 23, minute: 0))
        : _parseTime(cfg.quietEnd, const TimeOfDay(hour: 7, minute: 0));
    final picked = await showTimePicker(
      context: context,
      initialTime: initial,
      builder: (ctx, child) => MediaQuery(
        data: MediaQuery.of(ctx).copyWith(alwaysUse24HourFormat: true),
        child: child!,
      ),
    );
    if (picked == null || !mounted) return;
    final formatted = _fmtTime(picked);
    await _save(
      which == 'start'
          ? cfg.copyWith(quietStart: formatted)
          : cfg.copyWith(quietEnd: formatted),
      which,
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final cfg = _proactive?.config;
    final connected = _proactive != null && cfg != null;
    final saving = _proactive?.saving == true;
    final permission = _bridge.snapshot.capabilities['notifications'];

    return SettingsSubpage(
      title: tr('通知与提醒'),
      children: [
        SettingsGroup(
          label: tr('系统'),
          children: [
            SettingsRow(
              icon: 'bell',
              label: tr('系统通知'),
              statusDot: _sysGranted ? s.online : null,
              value: permission == null
                  ? (_bridge.loading ? '…' : tr('未就绪'))
                  : !permission.supported
                  ? tr('不支持')
                  : _sysGranted
                  ? tr('已授权')
                  : tr('未授权'),
              subtitle: _systemError,
              onTap: () => unawaited(_handleSystemTap()),
            ),
          ],
        ),
        const SizedBox(height: SettingsStyle.groupGap),
        SettingsGroup(
          label: tr('提醒'),
          children: [
            SettingsRow(
              icon: 'sparkle',
              label: tr('主动提醒'),
              enabled: connected && !saving,
              subtitle: _saveError('enabled'),
              value: _proactive == null
                  ? tr('未连接')
                  : (_proactive!.loading && cfg == null ? '…' : null),
              showChevron: false,
              trailing: connected
                  ? SettingsSwitch(
                      value: cfg.enabled,
                      onChanged: saving
                          ? null
                          : (v) => unawaited(
                              _save(cfg.copyWith(enabled: v), 'enabled'),
                            ),
                    )
                  : null,
              onTap: connected && !saving
                  ? () => unawaited(
                      _save(cfg.copyWith(enabled: !cfg.enabled), 'enabled'),
                    )
                  : null,
            ),
            if (connected && cfg.enabled)
              SettingsRow(
                icon: 'sliders-horizontal',
                label: tr('主动程度'),
                value: ProactivityLevel.fromDailyCap(cfg.maxDailyProactive)
                    .label,
                subtitle: _saveError('level'),
                enabled: !saving,
                onTap: () => unawaited(_pickLevel(cfg)),
              ),
            if (cfg == null && _proactive?.error != null)
              SettingsRow(
                icon: 'arrow-clockwise',
                label: tr('加载失败，点击重试'),
                showChevron: false,
                onTap: () => unawaited(_proactive!.load()),
              ),
          ],
        ),
        if (connected && cfg.enabled) ...[
          const SizedBox(height: SettingsStyle.groupGap),
          SettingsGroup(
            label: tr('免打扰'),
            children: [
              SettingsRow(
                icon: 'moon',
                label: tr('免打扰'),
                enabled: !saving,
                subtitle: _saveError('quiet'),
                showChevron: false,
                trailing: SettingsSwitch(
                  value: cfg.quietHoursEnabled,
                  onChanged: saving
                      ? null
                      : (v) => unawaited(
                          _save(cfg.copyWith(quietHoursEnabled: v), 'quiet'),
                        ),
                ),
                onTap: () => unawaited(
                  _save(
                    cfg.copyWith(quietHoursEnabled: !cfg.quietHoursEnabled),
                    'quiet',
                  ),
                ),
              ),
              if (cfg.quietHoursEnabled) ...[
                SettingsRow(
                  icon: 'clock',
                  label: tr('开始时间'),
                  value: cfg.quietStart,
                  subtitle: _saveError('start'),
                  enabled: !saving,
                  onTap: () => unawaited(_pickQuietTime(cfg, 'start')),
                ),
                SettingsRow(
                  icon: 'clock',
                  label: tr('结束时间'),
                  value: cfg.quietEnd,
                  subtitle: _saveError('end'),
                  enabled: !saving,
                  onTap: () => unawaited(_pickQuietTime(cfg, 'end')),
                ),
              ],
            ],
          ),
        ],
      ],
    );
  }
}
