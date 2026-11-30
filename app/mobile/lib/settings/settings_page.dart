import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../chat/widgets/phosphor_icon.dart';
import '../gateway/gateway_client.dart';
import '../gateway/gateway_models.dart';
import '../plugins/plugins_page.dart';
import '../phone_desktop/phone_desktop_page.dart';
import 'app_preferences.dart';
import 'pages/account_page.dart';
import 'pages/system_page.dart';
import 'pages/runtime_environment_page.dart';
import 'pages/appearance_page.dart';
import 'pages/model_permission_page.dart';
import 'pages/model_service_page.dart';
import 'pages/notifications_page.dart';
import 'pages/system_permissions_page.dart';
import 'settings_gateway_controllers.dart';
import 'ui/settings_list.dart';
import 'ui/settings_style.dart';

/// ChatGPT-style Settings home: flat white canvas, large title, light account
/// header, and progressive-disclosure category rows.
class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key, this.client});

  final GatewayClient? client;

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  DshPermissionMode? _permissionMode;
  int _accountRefreshSeed = 0;

  GatewayClient? get client => widget.client;

  @override
  void initState() {
    super.initState();
    unawaited(_loadPermissionSummary());
  }

  @override
  void didUpdateWidget(covariant SettingsPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.client != widget.client) {
      unawaited(_loadPermissionSummary());
    }
  }

  Future<void> _loadPermissionSummary() async {
    final c = client;
    if (c == null || c.origin == null) return;
    try {
      final res = await c.readPermissionMode();
      if (mounted) {
        setState(
          () => _permissionMode = DshPermissionMode.fromId(
            res['mode']?.toString(),
          ),
        );
      }
    } catch (_) {}
  }

  Future<void> _open(BuildContext context, Widget page) =>
      Navigator.of(context)
          .push<void>(MaterialPageRoute<void>(builder: (_) => page));

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final top = MediaQuery.viewPaddingOf(context).top;
    return ColoredBox(
      color: s.canvas,
      child: ListenableBuilder(
        listenable: AppPreferencesController.instance,
        builder: (context, _) => ListView(
          padding: EdgeInsets.only(top: top + 8, bottom: 40),
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: SettingsStyle.hPad,
              ),
              child: Text(tr('设置'), style: s.pageTitle),
            ),
            const SizedBox(height: 16),
            _AccountHeader(
              key: ValueKey(_accountRefreshSeed),
              client: client,
              onTap: () async {
                await _open(context, AccountPage(client: client));
                if (mounted) setState(() => _accountRefreshSeed++);
              },
            ),
            const SizedBox(height: SettingsStyle.groupGap),
            SettingsGroup(
              label: tr('助手'),
              children: [
                SettingsRow(
                  icon: 'sparkle',
                  label: tr('模型服务'),
                  onTap: () => unawaited(
                    _open(context, ModelServicePage(client: client)),
                  ),
                ),
                SettingsRow(
                  icon: 'shield-check',
                  label: tr('操作权限'),
                  value: _permissionMode?.label,
                  onTap: () async {
                    await _open(context, ModelPermissionPage(client: client));
                    unawaited(_loadPermissionSummary());
                  },
                ),
                SettingsRow(
                  icon: 'puzzle-piece',
                  label: tr('插件'),
                  enabled: client != null,
                  onTap: () =>
                      unawaited(_open(context, PluginsPage(client: client))),
                ),
                SettingsRow(
                  icon: 'device-mobile',
                  label: tr('手机操控'),
                  onTap: () =>
                      unawaited(_open(context, const PhoneDesktopPage())),
                ),
                SettingsRow(
                  icon: 'cpu',
                  label: tr('运行环境'),
                  onTap: () => unawaited(
                    _open(context, RuntimeEnvironmentPage(client: client)),
                  ),
                ),
              ],
            ),
            const SizedBox(height: SettingsStyle.groupGap),
            SettingsGroup(
              label: tr('通用'),
              children: [
                SettingsRow(
                  icon: 'bell',
                  label: tr('通知与提醒'),
                  onTap: () => unawaited(
                    _open(context, NotificationsPage(client: client)),
                  ),
                ),
                SettingsRow(
                  icon: 'lock',
                  label: tr('权限与后台'),
                  onTap: () =>
                      unawaited(_open(context, const SystemPermissionsPage())),
                ),
                SettingsRow(
                  icon: 'palette',
                  label: tr('外观'),
                  value: AppPreferencesController.instance.themeLabel,
                  onTap: () =>
                      unawaited(_open(context, const AppearancePage())),
                ),
              ],
            ),
            const SizedBox(height: SettingsStyle.groupGap),
            SettingsGroup(
              children: [
                SettingsRow(
                  icon: 'gear-six',
                  label: tr('系统'),
                  onTap: () =>
                      unawaited(_open(context, SystemPage(client: client))),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// Light account header: avatar, name, and one quiet status line. No card.
class _AccountHeader extends StatefulWidget {
  const _AccountHeader({super.key, this.client, this.onTap});

  final GatewayClient? client;
  final VoidCallback? onTap;

  @override
  State<_AccountHeader> createState() => _AccountHeaderState();
}

class _AccountHeaderState extends State<_AccountHeader> {
  GatewayIdentity? _account;
  MemoryImage? _inlineAvatar;

  @override
  void initState() {
    super.initState();
    _account = widget.client?.pinnedIdentity;
    unawaited(_loadAccount());
  }

  Future<void> _loadAccount() async {
    final client = widget.client;
    if (client?.origin == null) return;
    try {
      final account = await client!.identify();
      if (mounted) {
        setState(() {
          if (_account?.avatarUrl != account.avatarUrl) _inlineAvatar = null;
          _account = account;
        });
      }
    } catch (_) {}
  }

  String get _name {
    final name = _account?.displayName.trim() ?? '';
    if (name.isNotEmpty) return name;
    final user = _account?.username.trim() ?? '';
    return user.isNotEmpty ? user : tr('个人资料');
  }

  Widget _avatar(SettingsStyle s) {
    final fallback = PhosphorIcon('user', size: 28, color: s.secondary);
    final raw = _account?.avatarUrl?.trim();
    if (raw == null || raw.isEmpty) return fallback;
    final cached = _inlineAvatar;
    if (cached != null) return _avatarFromMemory(cached, fallback);
    final uri = Uri.tryParse(raw);
    if (uri == null) return fallback;
    if (uri.scheme == 'data') {
      final data = uri.data;
      if (data == null || !data.mimeType.startsWith('image/')) return fallback;
      try {
        final image = MemoryImage(data.contentAsBytes());
        _inlineAvatar = image;
        return _avatarFromMemory(image, fallback);
      } on FormatException {
        return fallback;
      }
    }
    final resolved = widget.client?.origin?.resolveUri(uri) ?? uri;
    if (resolved.scheme != 'http' && resolved.scheme != 'https') {
      return fallback;
    }
    return Image.network(
      resolved.toString(),
      width: 56,
      height: 56,
      fit: BoxFit.cover,
      errorBuilder: (_, _, _) => fallback,
    );
  }

  Widget _avatarFromMemory(MemoryImage image, Widget fallback) => Image(
    image: image,
    width: 56,
    height: 56,
    fit: BoxFit.cover,
    errorBuilder: (_, _, _) => fallback,
  );

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    return InkWell(
      onTap: widget.onTap,
      highlightColor: s.pressed,
      splashColor: Colors.transparent,
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: SettingsStyle.hPad,
          vertical: 8,
        ),
        child: Row(
          children: [
            Container(
              width: 56,
              height: 56,
              decoration: BoxDecoration(
                color: s.avatarBg,
                shape: BoxShape.circle,
              ),
              alignment: Alignment.center,
              child: ClipOval(child: _avatar(s)),
            ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    _name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 18,
                      fontWeight: FontWeight.w600,
                      color: s.ink,
                    ),
                  ),
                  const SizedBox(height: 4),
                  if (_name != tr('个人资料'))
                    Text(tr('个人资料'), style: s.rowValue.copyWith(fontSize: 14)),
                ],
              ),
            ),
            PhosphorIcon('caret-right', size: 16, color: s.tertiary),
          ],
        ),
      ),
    );
  }
}
