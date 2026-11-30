import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../chat/widgets/phosphor_icon.dart';
import '../../gateway/gateway_client.dart';
import '../settings_gateway_controllers.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

/// Four built-in DSH permission modes presented as a pure flat single-select
/// list. Zero popups, zero approval queues or history logs.
class ModelPermissionPage extends StatefulWidget {
  const ModelPermissionPage({super.key, this.client, this.controller});

  final GatewayClient? client;
  final PermissionModeController? controller;

  @override
  State<ModelPermissionPage> createState() => _ModelPermissionPageState();
}

class _ModelPermissionPageState extends State<ModelPermissionPage> {
  PermissionModeController? _c;
  bool _ownsController = false;

  @override
  void initState() {
    super.initState();
    if (widget.controller != null) {
      _c = widget.controller;
    } else if (widget.client?.origin != null) {
      _c = PermissionModeController.forClient(widget.client!);
      _ownsController = true;
    }
    _c?.addListener(_changed);
    unawaited(_c?.load());
  }

  @override
  void dispose() {
    _c?.removeListener(_changed);
    if (_ownsController) _c?.dispose();
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  String _iconFor(DshPermissionMode mode) => switch (mode) {
    DshPermissionMode.readOnly => 'eye',
    DshPermissionMode.defaultMode => 'shield-check',
    DshPermissionMode.auto => 'sparkle',
    DshPermissionMode.fullAccess => 'lightning',
  };

  String _description(DshPermissionMode mode) => tr(switch (mode) {
    DshPermissionMode.readOnly => '只查看，不修改文件',
    DshPermissionMode.defaultMode => '可修改工作目录，其他操作按需确认',
    DshPermissionMode.auto => '可跨目录操作，按需确认',
    DshPermissionMode.fullAccess => '允许全部操作，无需逐次确认',
  });

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final connected = _c != null;
    final busy = _c?.loading == true || _c?.saving == true;
    final current = _c?.mode ?? DshPermissionMode.defaultMode;

    return SettingsSubpage(
      title: tr('操作权限'),
      children: [
        if (_c?.loading == true)
          SettingsRow(
            icon: 'arrow-clockwise',
            label: tr('加载中…'),
            enabled: false,
            progress: -1,
          ),
        SettingsGroup(
          label: tr('权限模式'),
          children: [
            for (final item in DshPermissionMode.values)
              SettingsRow(
                icon: _iconFor(item),
                label: item.label,
                subtitle: _description(item),
                enabled: connected && _c!.loaded && !busy,
                progress: _c?.saving == true && current == item ? -1 : null,
                showChevron: false,
                trailing:
                    connected &&
                        _c!.loaded &&
                        _c?.loading != true &&
                        current == item
                    ? PhosphorIcon('check', size: 18, color: s.ink)
                    : null,
                onTap: connected && _c!.loaded && !busy
                    ? () => unawaited(_c!.select(item))
                    : null,
              ),
          ],
        ),
        if (!connected) SettingsComingSoon(description: tr('未连接服务')),
        if (_c?.error != null)
          SettingsRow(
            icon: 'arrow-clockwise',
            label: tr('重试'),
            onTap: busy ? null : () => unawaited(_c!.load()),
          ),
        if (_c?.error != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              SettingsStyle.hPad,
              8,
              SettingsStyle.hPad,
              0,
            ),
            child: Text(_c!.error!, style: s.caption.copyWith(color: s.danger)),
          ),
      ],
    );
  }
}
