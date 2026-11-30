import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';

import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mime/mime.dart';

import '../../chat/widgets/phosphor_icon.dart';
import '../../gateway/gateway_client.dart';
import '../settings_gateway_controllers.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

/// User avatar and account-wide long-term memory.
class AccountPage extends StatefulWidget {
  const AccountPage({
    super.key,
    this.client,
    this.controller,
    this.initialSection,
  });

  final GatewayClient? client;
  final AccountProfileController? controller;
  final String? initialSection;

  @override
  State<AccountPage> createState() => _AccountPageState();
}

class _AccountPageState extends State<AccountPage> {
  AccountProfileController? _c;
  bool _ownsController = false;
  bool _openedInitialSection = false;

  @override
  void initState() {
    super.initState();
    if (widget.controller != null) {
      _c = widget.controller;
    } else if (widget.client?.origin != null) {
      _c = AccountProfileController.forClient(widget.client!);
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
    if (!mounted) return;
    setState(() {});
    if (_openedInitialSection ||
        widget.initialSection == null ||
        _c?.profile == null) {
      return;
    }
    _openedInitialSection = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (widget.initialSection == 'memory') {
        Navigator.of(context).push<void>(
          MaterialPageRoute(builder: (_) => UserMemoryPage(controller: _c!)),
        );
      }
    });
  }

  Future<void> _pickAvatar() async {
    if (_c == null || _c!.saving) return;
    final picked = await ImagePicker().pickImage(
      source: ImageSource.gallery,
      maxWidth: 384,
      maxHeight: 384,
      imageQuality: 82,
    );
    if (picked == null || !mounted) return;
    final bytes = await picked.readAsBytes();
    final mime =
        lookupMimeType(picked.path, headerBytes: bytes) ?? 'image/jpeg';
    final dataUrl = 'data:$mime;base64,${base64Encode(bytes)}';
    final ok = await _c!.savePatch({'avatarUrl': dataUrl});
    if (ok && widget.client != null) {
      try {
        await widget.client!.identify();
      } catch (_) {}
    }
  }

  Widget _avatarPreview(SettingsStyle s, String? raw) {
    final fallback = Container(
      width: 40,
      height: 40,
      decoration: BoxDecoration(color: s.avatarBg, shape: BoxShape.circle),
      child: Center(child: PhosphorIcon('user', size: 22, color: s.secondary)),
    );
    if (raw == null || raw.isEmpty) return fallback;
    final uri = Uri.tryParse(raw);
    if (uri?.scheme == 'data' && uri?.data != null) {
      return ClipOval(
        child: Image.memory(
          uri!.data!.contentAsBytes(),
          width: 40,
          height: 40,
          fit: BoxFit.cover,
          errorBuilder: (_, _, _) => fallback,
        ),
      );
    }
    return fallback;
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final connected = _c != null;
    final p = _c?.profile;

    return SettingsSubpage(
      title: tr('个人资料'),
      children: [
        if (!connected)
          SettingsComingSoon(description: tr('未连接服务'))
        else if (_c!.loading && p == null)
          const SettingsComingSoon(description: '…')
        else if (p != null) ...[
          SettingsGroup(
            children: [
              SettingsRow(
                icon: 'user-circle',
                label: tr('头像'),
                rowHeight: 64,
                enabled: !_c!.saving,
                trailing: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    _avatarPreview(s, p.avatarUrl),
                    const SizedBox(width: 6),
                    PhosphorIcon('caret-right', size: 16, color: s.tertiary),
                  ],
                ),
                onTap: () => unawaited(_pickAvatar()),
              ),
              SettingsRow(
                icon: 'brain',
                label: tr('长期记忆'),
                value: p.userMemoryCount > 0
                    ? tr("{arg0} 条", [p.userMemoryCount])
                    : null,
                onTap: () => Navigator.of(context).push<void>(
                  MaterialPageRoute<void>(
                    builder: (_) => UserMemoryPage(controller: _c!),
                  ),
                ),
              ),
            ],
          ),
        ],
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

class UserMemoryPage extends StatefulWidget {
  const UserMemoryPage({super.key, required this.controller});

  final AccountProfileController controller;

  @override
  State<UserMemoryPage> createState() => _UserMemoryPageState();
}

class _UserMemoryPageState extends State<UserMemoryPage> {
  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_changed);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(widget.controller.loadMemories());
    });
  }

  @override
  void dispose() {
    widget.controller.removeListener(_changed);
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  Future<void> _addMemory() async {
    final ctrl = TextEditingController();
    final text = await showAppCardDialog<String>(
      context,
      builder: (ctx) {
        final s = SettingsStyle.of(ctx);
        return Padding(
          padding: const EdgeInsets.all(SettingsStyle.hPad),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(tr('添加长期记忆'), style: s.navTitle),
              const SizedBox(height: 14),
              TextField(
                controller: ctrl,
                autofocus: true,
                minLines: 2,
                maxLines: 5,
                maxLength: 500,
                decoration: const InputDecoration(
                  counterText: '',
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 16),
              Row(
                children: [
                  TextButton(
                    style: TextButton.styleFrom(foregroundColor: s.secondary),
                    onPressed: () => Navigator.of(ctx).pop(),
                    child: Text(tr('取消')),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: s.ink,
                        foregroundColor: s.canvas,
                        minimumSize: const Size.fromHeight(42),
                        shape: const StadiumBorder(),
                        elevation: 0,
                      ),
                      onPressed: () {
                        final v = ctrl.text.trim();
                        if (v.isEmpty) return;
                        Navigator.of(ctx).pop(v);
                      },
                      child: Text(tr('添加')),
                    ),
                  ),
                ],
              ),
            ],
          ),
        );
      },
    );
    ctrl.dispose();
    if (text != null && mounted) {
      await widget.controller.addMemory(text);
    }
  }

  Future<void> _inspectCard(UserMemoryCard card) async {
    final delete = await showAppCardDialog<bool>(
      context,
      builder: (ctx) {
        final s = SettingsStyle.of(ctx);
        return Padding(
          padding: const EdgeInsets.all(SettingsStyle.hPad),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(card.title, style: s.navTitle),
              const SizedBox(height: 10),
              Text(card.text, style: s.rowLabel.copyWith(height: 1.5)),
              const SizedBox(height: 18),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    style: TextButton.styleFrom(foregroundColor: s.danger),
                    onPressed: () => Navigator.of(ctx).pop(true),
                    child: Text(tr('删除')),
                  ),
                  const SizedBox(width: 8),
                  TextButton(
                    style: TextButton.styleFrom(foregroundColor: s.ink),
                    onPressed: () => Navigator.of(ctx).pop(false),
                    child: Text(tr('关闭')),
                  ),
                ],
              ),
            ],
          ),
        );
      },
    );
    if (delete == true && mounted) {
      await widget.controller.deleteMemory(card.id);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final items = widget.controller.memories;
    return SettingsSubpage(
      title: tr('长期记忆'),
      actions: [
        PhosphorButton(
          icon: 'plus',
          label: tr('添加'),
          color: s.ink,
          onPressed: () => unawaited(_addMemory()),
        ),
      ],
      children: [
        if (widget.controller.loading && items.isEmpty)
          const SettingsComingSoon(description: '…')
        else if (items.isEmpty)
          SettingsComingSoon(description: tr('暂无长期记忆'))
        else
          SettingsGroup(
            children: [
              for (final item in items)
                SettingsRow(
                  icon: 'brain',
                  label: item.title.isNotEmpty ? item.title : item.text,
                  onTap: () => unawaited(_inspectCard(item)),
                ),
            ],
          ),
      ],
    );
  }
}
