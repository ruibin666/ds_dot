import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

import '../settings/ui/settings_style.dart';
import '../runtime/runtime_controller.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../settings/pages/system_permissions_page.dart';
import '../gateway/gateway_client.dart';
import '../phone_desktop/phone_desktop_page.dart';
import '../settings/ui/settings_list.dart';
import '../xfce_desktop/cloud_computer_page.dart';
import 'plugin_manager_controller.dart';
import 'plugin_models.dart';

/// Plugin management page opened from settings or the chat composer. Logic lives in
/// [PluginManagerController] so visual layout can be refined independently.
class PluginsPage extends StatefulWidget {
  const PluginsPage({super.key, this.client, this.controller})
    : assert(client != null || controller != null);

  final GatewayClient? client;
  final PluginManagerController? controller;

  @override
  State<PluginsPage> createState() => _PluginsPageState();
}

class _PluginsPageState extends State<PluginsPage> {
  late final PluginManagerController _controller;
  late final bool _ownsController;

  @override
  void initState() {
    super.initState();
    if (widget.controller != null) {
      _controller = widget.controller!;
      _ownsController = false;
    } else {
      _controller = PluginManagerController.forClient(widget.client!);
      _ownsController = true;
    }
    _controller.addListener(_onChanged);
    unawaited(_controller.load());
  }

  @override
  void dispose() {
    _controller.removeListener(_onChanged);
    if (_ownsController) _controller.dispose();
    super.dispose();
  }

  void _onChanged() {
    if (mounted) setState(() {});
  }

  void _openNativePage(PluginItem item) {
    Widget? page;
    switch (item.id) {
      case 'device-bridge':
        page = const SystemPermissionsPage();
      case 'phone-desktop':
        page = const PhoneDesktopPage();
      case 'xfce-desktop':
        page = const CloudComputerPage();
    }
    if (page == null) return;
    Navigator.of(context).push<void>(MaterialPageRoute(builder: (_) => page!));
  }

  Future<void> _openDetail(PluginItem item) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => _PluginDetailPage(
          item: item,
          controller: _controller,
          onOpenNativePage: item.hasNativePage
              ? () => _openNativePage(item)
              : null,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final items = _controller.filteredItems;
    return SettingsSubpage(
      title: tr('插件'),
      actions: [
        PhosphorButton(
          icon: 'funnel',
          label: tr('筛选插件'),
          color: s.icon,
          onPressed: () async {
            final group = await showSettingsDialog<String>(context, [
              for (final group in _controller.groups)
                Builder(
                  builder: (ctx) => SettingsRow(
                    icon: 'puzzle-piece',
                    label: tr(group),
                    showChevron: false,
                    trailing: group == _controller.selectedGroup
                        ? PhosphorIcon('check', size: 18, color: s.ink)
                        : null,
                    onTap: () => Navigator.pop(ctx, group),
                  ),
                ),
            ], title: tr('插件分类'));
            if (group != null) _controller.selectGroup(group);
          },
        ),
        const SizedBox(width: 8),
      ],
      body: Column(
        children: [
          Expanded(
            child: _controller.loading && _controller.items.isEmpty
                ? const _PluginSkeleton()
                : ListView(
                    padding: const EdgeInsets.only(top: 12, bottom: 24),
                    children: [
                      if (_controller.error != null)
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 20),
                          child: Text(
                            _controller.error!,
                            style: s.caption.copyWith(color: s.danger),
                          ),
                        ),
                      if (_controller.error != null)
                        SettingsRow(
                          icon: 'arrow-clockwise',
                          label: tr('重新加载'),
                          onTap: _controller.loading
                              ? null
                              : () => unawaited(_controller.load()),
                        ),
                      if (items.isEmpty && _controller.error == null)
                        Padding(
                          padding: const EdgeInsets.all(20),
                          child: Text(tr('暂无匹配插件'), style: s.caption),
                        ),
                      for (final group in _controller.groups.where(
                        (g) => g != '全部',
                      ))
                        if (items.any((item) => item.group == group)) ...[
                          SettingsGroup(
                            label: tr(group),
                            children: [
                              for (final item in items.where(
                                (item) => item.group == group,
                              ))
                                SettingsRow(
                                  icon: _pluginIcon(item),
                                  leading: SizedBox(
                                    width: 32,
                                    height: 32,
                                    child: _productIcon(context, item, 32),
                                  ),
                                  label: tr(item.name),
                                  subtitle: tr(switch (item.id) {
                                    'qq-mail' => '阅读邮件与整理待办',
                                    'feishu' => '消息、文档与日程协作',
                                    'github' => '仓库、Issue 与 PR',
                                    _ => item.summary,
                                  }),
                                  showChevron: false,
                                  onTap: () => unawaited(_openDetail(item)),
                                  trailing: _PluginControl(
                                    item: item,
                                    controller: _controller,
                                  ),
                                ),
                            ],
                          ),
                          const SizedBox(height: SettingsStyle.groupGap),
                        ],
                    ],
                  ),
          ),
          SafeArea(
            top: false,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
              child: TextField(
                onChanged: _controller.search,
                style: s.rowLabel,
                decoration: InputDecoration(
                  hintText: tr('搜索插件'),
                  hintStyle: s.rowValue,
                  prefixIcon: Padding(
                    padding: const EdgeInsets.all(14),
                    child: PhosphorIcon(
                      'magnifying-glass',
                      size: 22,
                      color: s.secondary,
                    ),
                  ),
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(28),
                    borderSide: BorderSide(color: s.divider),
                  ),
                  enabledBorder: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(28),
                    borderSide: BorderSide(color: s.divider),
                  ),
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 18,
                    vertical: 14,
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

String _pluginIcon(PluginItem item) => switch (item.iconKey) {
  'qq-mail' => 'envelope',
  'feishu' => 'chats',
  'github' => 'github-logo',
  'device-bridge' => 'devices',
  'phone-desktop' => 'device-mobile',
  'xfce-desktop' => 'monitor',
  'calendar' => 'calendar-blank',
  'web' => 'globe',
  _ => 'puzzle-piece',
};

Widget _productIcon(BuildContext context, PluginItem item, double size) {
  final style = SettingsStyle.of(context);
  if (item.id == 'github') {
    return SvgPicture.asset(
      'assets/plugins/github.svg',
      width: size,
      height: size,
      colorFilter: ColorFilter.mode(style.ink, BlendMode.srcIn),
    );
  }
  final path = switch (item.id) {
    'qq-mail' => 'assets/plugins/qq-mail.jpg',
    'feishu' => 'assets/plugins/feishu.png',
    _ => null,
  };
  if (path == null) {
    return PhosphorIcon(_pluginIcon(item), size: size, color: style.icon);
  }
  return ClipRRect(
    borderRadius: BorderRadius.circular(size * .2),
    child: Image.asset(path, width: size, height: size, fit: BoxFit.contain),
  );
}

class _PluginControl extends StatelessWidget {
  const _PluginControl({
    required this.item,
    required this.controller,
    this.detail = false,
  });
  final PluginItem item;
  final PluginManagerController controller;
  final bool detail;

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    if (controller.isBusy(item.id)) {
      return SizedBox(
        width: 48,
        height: 48,
        child: Center(
          child: SizedBox(
            width: 18,
            height: 18,
            child: CircularProgressIndicator(strokeWidth: 2, color: s.ink),
          ),
        ),
      );
    }
    if (!item.installed && !item.isRuntime) {
      if (detail) {
        return TextButton(
          onPressed: () => unawaited(controller.setInstalled(item, true)),
          style: TextButton.styleFrom(
            backgroundColor: s.ink,
            foregroundColor: s.canvas,
            padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 10),
            shape: const StadiumBorder(),
          ),
          child: Text(tr('安装插件')),
        );
      }
      return PhosphorButton(
        icon: 'plus',
        label: tr("添加 {arg0}", [tr(item.name)]),
        color: s.icon,
        onPressed: () => unawaited(controller.setInstalled(item, true)),
      );
    }
    return Semantics(
      label: '${tr(item.name)} ${item.enabled ? tr('关闭') : tr('开启')}',
      child: SettingsSwitch(
        value: item.enabled,
        onChanged: (value) => unawaited(controller.setEnabled(item, value)),
      ),
    );
  }
}

class _PluginSkeleton extends StatefulWidget {
  const _PluginSkeleton();
  @override
  State<_PluginSkeleton> createState() => _PluginSkeletonState();
}

class _PluginSkeletonState extends State<_PluginSkeleton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulse = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1100),
  );
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.of(context).disableAnimations) {
      _pulse.stop();
      _pulse.value = 1;
    } else {
      _pulse.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    Widget block(double width, double height) => Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        color: s.avatarBg,
        borderRadius: BorderRadius.circular(6),
      ),
    );
    return ExcludeSemantics(
      child: FadeTransition(
        opacity: _pulse.drive(Tween(begin: 0.4, end: 1.0)),
        child: ListView(
          padding: const EdgeInsets.all(20),
          children: [
            Align(alignment: Alignment.centerLeft, child: block(100, 14)),
            const SizedBox(height: 12),
            for (var i = 0; i < 8; i++)
              SizedBox(
                height: SettingsStyle.rowHeight,
                child: Row(
                  children: [
                    block(SettingsStyle.iconSize, SettingsStyle.iconSize),
                    const SizedBox(width: 16),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          FractionallySizedBox(
                            widthFactor: .55,
                            child: block(double.infinity, 16),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 24),
                    block(32, 20),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _PluginDetailPage extends StatefulWidget {
  const _PluginDetailPage({
    required this.item,
    required this.controller,
    this.onOpenNativePage,
  });

  final PluginItem item;
  final PluginManagerController controller;
  final VoidCallback? onOpenNativePage;

  @override
  State<_PluginDetailPage> createState() => _PluginDetailPageState();
}

class _PluginDetailPageState extends State<_PluginDetailPage>
    with WidgetsBindingObserver {
  late final Map<String, TextEditingController> _fields;
  String? _statusMessage;
  bool _statusOk = true;
  bool _submitting = false;
  bool _awaitingOAuth = false;

  PluginItem get _current => widget.controller.items.firstWhere(
    (e) => e.id == widget.item.id,
    orElse: () => widget.item,
  );

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _fields = {
      for (final f in widget.item.configFields)
        f.key: TextEditingController(text: widget.item.config[f.key] ?? ''),
    };
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    for (final c in _fields.values) {
      c.dispose();
    }
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && _awaitingOAuth) {
      _awaitingOAuth = false;
      unawaited(widget.controller.load());
    }
  }

  Future<void> _login() async {
    final missingCredentials = _current.configFields
        .where((field) => field.section == 'oauth')
        .any(
          (field) =>
              (_current.config[field.key] ?? '').trim().isEmpty &&
              !_current.configuredSecrets.contains(field.key),
        );
    if (missingCredentials) {
      await _configure();
    } else {
      await _startOAuth();
    }
  }

  Future<void> _saveAndLogin() async {
    await _saveConfig();
    if (!mounted || !_statusOk) return;
    await _startOAuth();
  }

  Future<void> _saveConfig() async {
    setState(() {
      _submitting = true;
      _statusMessage = null;
    });
    final payload = {
      for (final entry in _fields.entries) entry.key: entry.value.text.trim(),
    };
    final updated = await widget.controller.saveConfig(_current, payload);
    if (!mounted) return;
    setState(() {
      _submitting = false;
      _statusOk = updated != null;
      _statusMessage = updated != null
          ? tr('配置已保存')
          : (widget.controller.error ?? tr('保存失败'));
    });
  }

  Future<void> _verify() async {
    setState(() {
      _submitting = true;
      _statusMessage = null;
    });
    final res = await widget.controller.verify(_current);
    if (!mounted) return;
    setState(() {
      _submitting = false;
      _statusOk = res.ok;
      _statusMessage = res.message;
    });
  }

  Future<void> _startOAuth() async {
    setState(() {
      _submitting = true;
      _statusMessage = null;
    });
    try {
      final url = await widget.controller.startOAuth(_current);
      _awaitingOAuth = true;
      final opened = await RuntimeController().openBrowser(Uri.parse(url));
      if (!opened) {
        _awaitingOAuth = false;
        throw StateError(tr('无法打开浏览器'));
      }
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _statusOk = true;
        _statusMessage = null;
      });
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _statusOk = false;
        _statusMessage = tr("发起授权失败：{arg0}", [err]);
      });
    }
  }

  Future<void> _configure() async {
    final item = _current;
    for (final field in item.configFields) {
      _fields[field.key]!.text = item.config[field.key] ?? '';
    }
    _statusMessage = null;
    await showAppCardDialog<void>(
      context,
      elevation: 0,
      barrierColor: Colors.black.withValues(alpha: .28),
      builder: (dialog) => StatefulBuilder(
        builder: (context, update) {
          final s = SettingsStyle.of(context);
          Future<void> run(Future<void> Function() action) async {
            final pending = action();
            update(() {});
            await pending;
            if (!context.mounted) return;
            if (item.supportsOAuth && _awaitingOAuth && _statusOk) {
              Navigator.pop(dialog);
            } else {
              update(() {});
            }
          }

          return SingleChildScrollView(
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 16),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 20),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            item.supportsOAuth
                                ? tr("{arg0}登录设置", [tr(item.name)])
                                : tr("{arg0}配置", [tr(item.name)]),
                            style: s.navTitle,
                          ),
                        ),
                        PhosphorButton(
                          icon: 'x',
                          label: tr('关闭配置'),
                          color: s.icon,
                          onPressed: _submitting
                              ? null
                              : () => Navigator.pop(dialog),
                        ),
                      ],
                    ),
                  ),
                  for (final field in item.configFields.where(
                    (field) => !item.supportsOAuth || field.section == 'oauth',
                  ))
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 20,
                        vertical: 10,
                      ),
                      child: TextField(
                        controller: _fields[field.key],
                        obscureText: field.secret,
                        enabled: !_submitting,
                        style: s.rowLabel,
                        autocorrect: false,
                        enableSuggestions: !field.secret,
                        decoration: s.inputDecoration(
                          label: field.label,
                          hint: item.configuredSecrets.contains(field.key)
                              ? tr('已保存')
                              : tr(field.placeholder),
                        ),
                      ),
                    ),
                  const SizedBox(height: 12),
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 20),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (item.configFields.isNotEmpty)
                          SettingsRow(
                            icon: 'check',
                            label: _submitting
                                ? tr('正在保存…')
                                : item.supportsOAuth
                                ? tr('保存并登录')
                                : tr('保存配置'),
                            showChevron: false,
                            enabled: !_submitting,
                            progress: _submitting ? -1 : null,
                            onTap: () => run(
                              item.supportsOAuth ? _saveAndLogin : _saveConfig,
                            ),
                          ),
                        if (item.supportsVerify && !item.supportsOAuth)
                          TextButton(
                            style: TextButton.styleFrom(
                              foregroundColor: s.secondary,
                            ),
                            onPressed: _submitting ? null : () => run(_verify),
                            child: Text(tr('校验已保存的连接')),
                          ),
                      ],
                    ),
                  ),
                  if (_statusMessage != null)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 12, 20, 0),
                      child: Text(
                        _statusMessage!,
                        style: s.caption.copyWith(
                          color: _statusOk ? s.secondary : s.danger,
                        ),
                      ),
                    ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.controller,
    builder: (context, _) {
      final s = SettingsStyle.of(context);
      final item = _current;
      final busy = _submitting || widget.controller.isBusy(item.id);
      return SettingsSubpage(
        title: '',
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(32, 20, 32, 36),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                _productIcon(context, item, 88),
                const SizedBox(height: 20),
                Text(
                  tr(item.name),
                  textAlign: TextAlign.center,
                  style: s.rowLabel.copyWith(
                    fontSize: 24,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 10),
                Text(
                  item.isRuntime
                      ? tr('DSH 运行时扩展包（{arg0}）', [item.version ?? ''])
                      : tr(item.summary),
                  textAlign: TextAlign.center,
                  style: s.rowValue.copyWith(height: 1.5),
                ),
                if (!item.installed && !item.isRuntime) ...[
                  const SizedBox(height: 24),
                  _PluginControl(
                    item: item,
                    controller: widget.controller,
                    detail: true,
                  ),
                ],
              ],
            ),
          ),
          if (item.installed || item.isRuntime)
            SettingsGroup(
              children: [
                SettingsRow(
                  icon: 'power',
                  label: tr('启用插件'),
                  showChevron: false,
                  trailing: _PluginControl(
                    item: item,
                    controller: widget.controller,
                  ),
                ),
              ],
            ),
          if (item.configFields.isNotEmpty ||
              item.supportsOAuth ||
              widget.onOpenNativePage != null) ...[
            SettingsGroup(
              children: [
                if (item.supportsOAuth)
                  SettingsRow(
                    icon: 'link',
                    label: item.authorizedAccount == null
                        ? tr("登录 {arg0}", [tr(item.name)])
                        : tr('重新登录'),
                    value: item.authorizedAccount,
                    enabled: item.installed && !busy,
                    onTap: _login,
                  ),
                if (item.configFields.isNotEmpty || item.supportsOAuth)
                  SettingsRow(
                    icon: 'sliders-horizontal',
                    label: item.supportsOAuth ? tr('登录设置') : tr('插件配置'),
                    subtitle: item.installed && !item.supportsOAuth
                        ? (item.authorizedAccount ?? item.config['email'])
                        : null,
                    value: item.supportsOAuth
                        ? null
                        : !item.installed
                        ? tr('未安装')
                        : item.configured
                        ? tr('已配置')
                        : tr('待配置'),
                    enabled: item.installed && !busy,
                    onTap: _configure,
                  ),
                if (widget.onOpenNativePage != null)
                  SettingsRow(
                    icon: 'devices',
                    label: tr('管理设置'),
                    onTap: widget.onOpenNativePage,
                  ),
              ],
            ),
            const SizedBox(height: SettingsStyle.groupGap),
          ],
          if (_statusMessage != null || widget.controller.error != null)
            Padding(
              padding: const EdgeInsets.all(20),
              child: Text(
                widget.controller.error ?? _statusMessage!,
                style: s.caption.copyWith(
                  color: widget.controller.error != null || !_statusOk
                      ? s.danger
                      : s.secondary,
                ),
              ),
            ),
          if (item.version != null)
            SettingsGroup(
              children: [
                SettingsRow(
                  icon: 'info',
                  label: tr('版本'),
                  value: item.version,
                  showChevron: false,
                ),
              ],
            ),
          if (item.installed &&
              !item.isRuntime &&
              item.group == tr('常用工具')) ...[
            const SizedBox(height: SettingsStyle.groupGap),
            SettingsGroup(
              children: [
                SettingsRow(
                  icon: 'trash',
                  label: tr('卸载插件'),
                  destructive: true,
                  enabled: !busy,
                  onTap: () async {
                    final confirmed = await showSettingsDialog<bool>(context, [
                      Builder(
                        builder: (ctx) => SettingsRow(
                          icon: 'trash',
                          label: tr('卸载'),
                          destructive: true,
                          onTap: () => Navigator.pop(ctx, true),
                        ),
                      ),
                    ], title: tr("卸载 {arg0}？", [tr(item.name)]));
                    if (confirmed == true && mounted) {
                      await widget.controller.setInstalled(_current, false);
                    }
                  },
                ),
              ],
            ),
          ],
        ],
      );
    },
  );
}
