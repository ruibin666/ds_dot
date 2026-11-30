import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';
import 'phone_desktop_controller.dart';
import 'phone_app_rules_page.dart';
import '../chat/widgets/phosphor_icon.dart';

class PhoneDesktopPage extends StatefulWidget {
  const PhoneDesktopPage({super.key, this.controller});
  final PhoneDesktopController? controller;

  @override
  State<PhoneDesktopPage> createState() => _PhoneDesktopPageState();
}

class _PhoneDesktopPageState extends State<PhoneDesktopPage>
    with WidgetsBindingObserver {
  late final _controller = widget.controller ?? PhoneDesktopController();
  bool _moreOptions = false;
  bool _loaded = false;
  Timer? _poll;
  bool _resumed = true;
  int? _connectPort;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_controller.startDiscovery());
    unawaited(_refresh());
    _poll = Timer.periodic(const Duration(milliseconds: 1500), (_) {
      if (_resumed && !_controller.busy) unawaited(_refresh());
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _resumed = state == AppLifecycleState.resumed;
    if (_resumed) unawaited(_refresh());
  }

  @override
  void dispose() {
    _poll?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_controller.stopDiscovery());
    if (widget.controller == null) _controller.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    await _controller.refresh();
    if (mounted && !_loaded) setState(() => _loaded = true);
  }

  Future<void> _manualPair() async {
    final code = TextEditingController();
    final port = TextEditingController();
    final result = await showAppCardDialog<(String, int?)>(
      context,
      builder: (ctx) => SingleChildScrollView(
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(tr('手动配对'), style: SettingsStyle.of(ctx).navTitle),
              TextField(
                controller: code,
                keyboardType: TextInputType.number,
                maxLength: 6,
                style: SettingsStyle.of(ctx).rowLabel,
                decoration: SettingsStyle.of(ctx)
                    .inputDecoration(label: tr('配对码'))
                    .copyWith(counterText: ''),
              ),
              TextField(
                controller: port,
                keyboardType: TextInputType.number,
                style: SettingsStyle.of(ctx).rowLabel,
                decoration: SettingsStyle.of(ctx).inputDecoration(
                  label: tr('配对端口'),
                  hint: _controller.status.pairPort > 0
                      ? '${_controller.status.pairPort}'
                      : null,
                ),
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    style: TextButton.styleFrom(
                      foregroundColor: SettingsStyle.of(ctx).ink,
                    ),
                    onPressed: () => Navigator.pop(ctx),
                    child: Text(tr('取消')),
                  ),
                  TextButton(
                    style: TextButton.styleFrom(
                      foregroundColor: SettingsStyle.of(ctx).ink,
                    ),
                    onPressed: () => Navigator.pop(ctx, (
                      code.text,
                      int.tryParse(port.text.trim()),
                    )),
                    child: Text(tr('配对')),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    code.dispose();
    port.dispose();
    if (result != null) {
      await _controller.pair(code: result.$1, port: result.$2);
    }
  }

  Future<void> _editPort() async {
    final input = TextEditingController(text: _connectPort?.toString() ?? '');
    final value = await showAppCardDialog<String>(
      context,
      builder: (ctx) => SingleChildScrollView(
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(tr('连接端口'), style: SettingsStyle.of(ctx).navTitle),
              TextField(
                controller: input,
                keyboardType: TextInputType.number,
                style: SettingsStyle.of(ctx).rowLabel,
                decoration: SettingsStyle.of(ctx)
                    .inputDecoration(hint: tr('留空自动发现')),
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    style: TextButton.styleFrom(
                      foregroundColor: SettingsStyle.of(ctx).ink,
                    ),
                    onPressed: () => Navigator.pop(ctx),
                    child: Text(tr('取消')),
                  ),
                  TextButton(
                    style: TextButton.styleFrom(
                      foregroundColor: SettingsStyle.of(ctx).ink,
                    ),
                    onPressed: () => Navigator.pop(ctx, input.text),
                    child: Text(tr('确定')),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    input.dispose();
    if (value != null && mounted) {
      setState(() => _connectPort = int.tryParse(value.trim()));
    }
  }

  Future<void> _permissions() async {
    final mode = await showSettingsDialog<String>(context, [
      for (final entry in {'ask': tr('询问'), 'auto': tr('免确认')}.entries)
        Builder(
          builder: (ctx) => SettingsRow(
            icon: 'shield-check',
            label: entry.value,
            showChevron: false,
            trailing: _controller.mode == entry.key
                ? PhosphorIcon(
                    'check',
                    size: 18,
                    color: SettingsStyle.of(ctx).ink,
                  )
                : null,
            onTap: () => Navigator.pop(ctx, entry.key),
          ),
        ),
    ], title: tr('确认方式'));
    if (mode != null) await _controller.setPolicy(mode: mode);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _controller,
    builder: (context, _) {
      final s = SettingsStyle.of(context);
      final status = _controller.status;
      final available = _loaded && status.androidOk && !_controller.busy;
      final connectionLabel = !_loaded
          ? '…'
          : !status.androidOk
          ? (_controller.errorText != null ? tr('未就绪') : tr('需 Android 14+'))
          : status.connected
          ? tr('已连接')
          : status.wirelessDebugging == false
          ? tr('无线调试已关闭')
          : status.paired
          ? tr('已配对，未连接')
          : tr('未配对');
      return SettingsSubpage(
        title: tr('手机操控'),
        children: [
          SettingsGroup(
            children: [
              SettingsRow(
                icon: 'device-mobile',
                label: tr('手机副桌面'),
                value: !_loaded
                    ? '…'
                    : _controller.busy
                    ? tr('处理中')
                    : status.displayActive
                    ? tr('运行中')
                    : status.controlEnabled
                    ? tr('待连接')
                    : status.paired
                    ? tr('已停止')
                    : tr('未配对'),
                showChevron: false,
                trailing: SettingsSwitch(
                  value: status.controlEnabled,
                  onChanged:
                      available && (status.paired || status.controlEnabled)
                      ? (value) {
                          if (value) {
                            unawaited(
                              _controller.startDisplay(
                                connectPort: _connectPort,
                              ),
                            );
                          } else {
                            unawaited(_controller.stopDisplay());
                          }
                        }
                      : null,
                ),
              ),
              if (_loaded && !status.androidOk)
                SettingsRow(
                  icon: 'info',
                  label: connectionLabel,
                  showChevron: false,
                ),
              if (_loaded &&
                  status.androidOk &&
                  status.wirelessDebugging == false)
                SettingsRow(
                  icon: 'wifi-high',
                  label: tr('开启无线调试'),
                  enabled: available,
                  onTap: () => unawaited(_controller.openWirelessSettings()),
                )
              else if (_loaded && status.androidOk && !status.paired)
                SettingsRow(
                  icon: 'link',
                  label: tr('配对手机'),
                  enabled: available,
                  onTap: () =>
                      unawaited(_controller.beginNotificationPairing()),
                ),
            ],
          ),
          const SizedBox(height: SettingsStyle.groupGap),
          SettingsGroup(
            children: [
              SettingsRow(
                icon: 'shield-check',
                label: tr('确认方式'),
                value: _controller.policiesLoaded
                    ? (_controller.mode == 'auto' ? tr('免确认') : tr('询问'))
                    : '…',
                enabled: _controller.policiesLoaded && !_controller.busy,
                onTap: () => unawaited(_permissions()),
              ),
              SettingsRow(
                icon: 'shield',
                label: tr('应用安全列表'),
                enabled: _controller.policiesLoaded && !_controller.busy,
                onTap: () => Navigator.of(context).push<void>(
                  MaterialPageRoute(
                    builder: (_) => PhoneAppRulesPage(controller: _controller),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: SettingsStyle.groupGap),
          SettingsGroup(
            children: [
              SettingsRow(
                icon: 'sliders-horizontal',
                label: tr('更多选项'),
                showChevron: false,
                trailing: PhosphorIcon(
                  _moreOptions ? 'caret-up' : 'caret-down',
                  size: 16,
                  color: s.tertiary,
                ),
                onTap: () => setState(() => _moreOptions = !_moreOptions),
              ),
              if (_moreOptions) ...[
                SettingsRow(
                  icon: 'device-mobile',
                  label: tr('连接状态'),
                  value: connectionLabel,
                  statusDot: status.connected ? s.online : null,
                  showChevron: false,
                  onTap: () => unawaited(_refresh()),
                ),
                SettingsRow(
                  icon: 'wifi-high',
                  label: tr('无线调试'),
                  enabled: available,
                  onTap: () => unawaited(_controller.openWirelessSettings()),
                ),
                SettingsRow(
                  icon: 'bell',
                  label: tr('通知配对'),
                  enabled: available,
                  onTap: () =>
                      unawaited(_controller.beginNotificationPairing()),
                ),
                SettingsRow(
                  icon: 'keyboard',
                  label: tr('手动配对'),
                  enabled: available,
                  onTap: () => unawaited(_manualPair()),
                ),
                SettingsRow(
                  icon: 'plugs-connected',
                  label: tr('连接端口'),
                  value: _connectPort?.toString() ?? tr('自动'),
                  enabled: available && !status.displayActive,
                  onTap: () => unawaited(_editPort()),
                ),
              ],
            ],
          ),
          if (_controller.errorText != null)
            Padding(
              padding: const EdgeInsets.all(20),
              child: Text(
                _controller.errorText!,
                style: s.caption.copyWith(color: s.danger),
              ),
            ),
        ],
      );
    },
  );
}
