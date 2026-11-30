import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../chat/widgets/phosphor_icon.dart';
import '../../gateway/gateway_client.dart';
import '../../gateway/gateway_models.dart';
import '../../runtime/runtime_models.dart';
import '../../runtime/update_sources.dart';
import '../runtime_environment_controller.dart';
import 'product_updates_page.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

/// Minimalist Runtime Environment page built strictly from shared list
/// primitives for the local engine and desktop.
class RuntimeEnvironmentPage extends StatefulWidget {
  const RuntimeEnvironmentPage({super.key, this.controller, this.client});

  final RuntimeEnvironmentController? controller;
  final GatewayClient? client;

  @override
  State<RuntimeEnvironmentPage> createState() => _RuntimeEnvironmentPageState();
}

class _RuntimeEnvironmentPageState extends State<RuntimeEnvironmentPage>
    with WidgetsBindingObserver {
  late final RuntimeEnvironmentController _c;
  late final bool _ownsController;
  Timer? _timer;
  bool _moreOptions = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _ownsController = widget.controller == null;
    _c = widget.controller ?? RuntimeEnvironmentController();
    _c.addListener(_changed);
    unawaited(_c.refresh());
    _startPolling();
  }

  void _startPolling() {
    _timer?.cancel();
    _timer = Timer.periodic(const Duration(seconds: 5), (_) {
      if (!_c.busy) unawaited(_c.refresh());
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      if (!_c.busy) unawaited(_c.refresh());
      _startPolling();
    } else {
      _timer?.cancel();
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _c.removeListener(_changed);
    if (_ownsController) _c.dispose();
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  Future<void> _run(EnvironmentTask task) async {
    await _c.perform(task);
    final client = widget.client;
    if (client?.serviceType != GatewayServiceType.local || !_c.kernelLive) {
      return;
    }
    try {
      final discovery = await _c.runtime.readLocalDiscovery();
      if (discovery == null || discovery.origin == client!.origin) return;
      final session = await _c.runtime.exchangeLocalSession(discovery);
      client.selectServer(
        discovery.origin,
        existingSession: session,
        expectedIdentity: client.pinnedIdentity,
        serviceType: GatewayServiceType.local,
      );
      await client.identify();
      await client.onSessionChanged?.call();
    } catch (_) {}
  }

  Future<void> _configureSource() async {
    final values = await _c.runtime.updateSettings();
    if (!mounted) return;
    final repo = TextEditingController(text: values['repo'] as String);
    final token = TextEditingController();
    final mirror = TextEditingController(text: values['mirror'] as String);
    var channel = values['channel'] as String;
    String? error;
    await showSettingsDialog<void>(context, [
      StatefulBuilder(
        builder: (ctx, setDialogState) => Padding(
          padding: const EdgeInsets.all(SettingsStyle.hPad),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: repo,
                autocorrect: false,
                decoration: InputDecoration(
                  labelText: tr('GitHub 仓库'),
                  hintText: 'owner/repo',
                ),
              ),
              TextField(
                controller: token,
                obscureText: true,
                autocorrect: false,
                enableSuggestions: false,
                decoration: InputDecoration(
                  labelText: tr('只读访问令牌'),
                  hintText: values['has_token'] == true
                      ? tr('已保存，留空保留')
                      : 'GitHub Contents: Read',
                ),
              ),
              TextField(
                controller: mirror,
                autocorrect: false,
                decoration: InputDecoration(
                  labelText: tr('备用镜像'),
                  hintText: 'https://…',
                ),
              ),
              SettingsRow(
                icon: 'arrows-clockwise',
                label: tr('更新通道'),
                value: channel == 'stable' ? tr('稳定版') : tr('测试版'),
                onTap: () => setDialogState(
                  () => channel = channel == 'stable' ? 'beta' : 'stable',
                ),
              ),
              if (error != null)
                Text(
                  error!,
                  style: SettingsStyle.of(ctx).caption
                      .copyWith(color: SettingsStyle.of(ctx).danger),
                ),
              TextButton(
                onPressed: () async {
                  try {
                    await _c.runtime.saveUpdateSettings({
                      'repo': repo.text.trim(),
                      'channel': channel,
                      'mirror': mirror.text.trim(),
                      'token': token.text.trim(),
                      'clear_token': false,
                    });
                    _c.update = null;
                    if (ctx.mounted) Navigator.of(ctx).pop();
                  } catch (_) {
                    setDialogState(() => error = tr('保存失败，请检查仓库和镜像地址'));
                  }
                },
                child: Text(tr('保存')),
              ),
              if (values['has_token'] == true)
                TextButton(
                  onPressed: () async {
                    try {
                      await _c.runtime.saveUpdateSettings({
                        'repo': repo.text.trim(),
                        'channel': channel,
                        'mirror': mirror.text.trim(),
                        'clear_token': true,
                      });
                      if (ctx.mounted) Navigator.of(ctx).pop();
                    } catch (_) {
                      setDialogState(() => error = tr('保存失败'));
                    }
                  },
                  child: Text(tr('移除访问令牌')),
                ),
            ],
          ),
        ),
      ),
    ], title: tr('下载源'));
    repo.dispose();
    token.dispose();
    mirror.dispose();
  }

  String _busyValue() => _c.progress != null
      ? '${(_c.progress! * 100).round()}%'
      : switch (_c.task) {
          EnvironmentTask.startKernel ||
          EnvironmentTask.startDesktop => tr('启动中'),
          EnvironmentTask.stopKernel ||
          EnvironmentTask.stopDesktop => tr('停止中'),
          EnvironmentTask.installKernel ||
          EnvironmentTask.installDesktop => tr('安装中'),
          EnvironmentTask.checkUpdates => tr('检查中'),
          EnvironmentTask.updateKernel ||
          EnvironmentTask.updateDesktop => tr('更新中'),
          null => tr('处理中'),
        };

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final available = !_c.loading && !_c.busy && _c.installed != null;
    final baseBusy =
        _c.task == EnvironmentTask.installKernel ||
        _c.task == EnvironmentTask.startKernel ||
        _c.task == EnvironmentTask.stopKernel;
    final extBusy =
        _c.task == EnvironmentTask.installDesktop ||
        _c.task == EnvironmentTask.startDesktop ||
        _c.task == EnvironmentTask.stopDesktop;
    final kernelUpdateBusy =
        _c.task == EnvironmentTask.checkUpdates ||
        _c.task == EnvironmentTask.updateKernel;
    final desktopUpdateBusy = _c.task == EnvironmentTask.updateDesktop;
    final baseRunning = _c.status?.running == true;
    final extRunning =
        baseRunning && _c.status?.profile == RuntimeProfile.xfceDesktop.id;
    final hasUpdate = _c.update?.hasUpdate == true;
    final unknown = _c.installed == null;

    return PopScope(
      canPop: !_c.busy,
      child: SettingsSubpage(
        title: tr('运行环境'),
        children: [
          SettingsGroup(
            label: tr('运行'),
            children: [
              SettingsRow(
                icon: 'cpu',
                label: tr('本地引擎'),
                statusDot: !baseBusy && _c.kernelLive ? s.online : null,
                value: _c.loading
                    ? '…'
                    : baseBusy
                    ? _busyValue()
                    : unknown
                    ? tr('未就绪')
                    : !_c.baseReady
                    ? tr('未安装')
                    : baseRunning
                    ? (_c.kernelLive ? tr('运行中') : tr('未就绪'))
                    : tr('已停止'),
                progress: baseBusy ? (_c.progress ?? -1) : null,
                trailing: _c.baseReady
                    ? SettingsSwitch(
                        value: baseRunning,
                        onChanged: available
                            ? (value) => unawaited(
                                _run(
                                  value
                                      ? EnvironmentTask.startKernel
                                      : EnvironmentTask.stopKernel,
                                ),
                              )
                            : null,
                      )
                    : null,
                onTap: available && !_c.baseReady
                    ? () => unawaited(_run(EnvironmentTask.installKernel))
                    : null,
              ),
              SettingsRow(
                icon: 'monitor',
                label: tr('电脑桌面（XFCE）'),
                enabled: _c.baseReady,
                statusDot: !extBusy && _c.desktopLive ? s.online : null,
                value: _c.loading
                    ? '…'
                    : extBusy
                    ? _busyValue()
                    : unknown
                    ? tr('未就绪')
                    : !_c.desktopInstalled
                    ? tr('未安装')
                    : extRunning
                    ? (_c.desktopLive ? tr('运行中') : tr('未就绪'))
                    : tr('已停止'),
                progress: extBusy ? (_c.progress ?? -1) : null,
                trailing: _c.desktopInstalled
                    ? SettingsSwitch(
                        value: extRunning,
                        onChanged: available
                            ? (value) => unawaited(
                                _run(
                                  value
                                      ? EnvironmentTask.startDesktop
                                      : EnvironmentTask.stopDesktop,
                                ),
                              )
                            : null,
                      )
                    : null,
                onTap: available && _c.baseReady && !_c.desktopInstalled
                    ? () => unawaited(_run(EnvironmentTask.installDesktop))
                    : null,
              ),
            ],
          ),
          const SizedBox(height: SettingsStyle.groupGap),
          SettingsGroup(
            label: tr('更新'),
            children: [
              SettingsRow(
                icon: 'arrows-clockwise',
                label: tr('软件更新'),
                enabled: !_c.busy,
                onTap: () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => const ProductUpdatesPage(),
                  ),
                ),
              ),
              SettingsRow(
                icon: 'cpu',
                label: tr('引擎更新'),
                subtitle: _c.installed?.kernelVersion,
                value: kernelUpdateBusy
                    ? _busyValue()
                    : hasUpdate
                    ? tr('可更新')
                    : null,
                progress: kernelUpdateBusy ? (_c.progress ?? -1) : null,
                enabled: onlineUpdatesEnabled && available && _c.baseReady,
                onTap: () => unawaited(
                  _run(
                    hasUpdate
                        ? EnvironmentTask.updateKernel
                        : EnvironmentTask.checkUpdates,
                  ),
                ),
              ),
              SettingsRow(
                icon: 'monitor',
                label: tr('桌面更新'),
                subtitle: _c.installed?.xfceDesktopVersion,
                value: desktopUpdateBusy ? _busyValue() : null,
                progress: desktopUpdateBusy ? (_c.progress ?? -1) : null,
                enabled:
                    onlineUpdatesEnabled && available && _c.desktopInstalled,
                onTap: () => unawaited(_run(EnvironmentTask.updateDesktop)),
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
              if (_moreOptions)
                SettingsRow(
                  icon: 'download-simple',
                  label: tr('下载源'),
                  enabled: onlineUpdatesEnabled && !_c.busy,
                  onTap: () => unawaited(_configureSource()),
                ),
            ],
          ),
          if (_c.notice != null)
            Padding(
              padding: const EdgeInsets.all(SettingsStyle.hPad),
              child: Text(_c.notice!, style: s.caption),
            ),
          if (_c.error != null)
            Padding(
              padding: const EdgeInsets.all(SettingsStyle.hPad),
              child: Text(
                _c.error!,
                style: s.caption.copyWith(color: s.danger),
              ),
            ),
        ],
      ),
    );
  }
}
