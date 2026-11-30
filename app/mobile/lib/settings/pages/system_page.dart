import 'package:material_ui/material_ui.dart';

import '../../gateway/gateway_client.dart';
import '../../l10n/l10n.dart';
import '../../chat/widgets/phosphor_icon.dart';
import '../app_preferences.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

class SystemPage extends StatefulWidget {
  const SystemPage({super.key, this.client});
  final GatewayClient? client;
  @override
  State<SystemPage> createState() => _SystemPageState();
}

class _SystemPageState extends State<SystemPage> {
  bool _saving = false;
  String? _error;
  Future<void> _select(String code) async {
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await AppPreferencesController.instance.setLanguage(code);
      if (widget.client?.origin != null) {
        await widget.client!.syncLanguage();
      }
    } catch (_) {
      _error = tr('语言将在下次发送消息前同步');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _pickLanguage() async {
    final s = SettingsStyle.of(context);
    final selected = await showSettingsDialog<String>(context, [
      for (final option in [('zh-CN', '简体中文'), ('en', 'English')])
        Builder(
          builder: (dialogContext) => SettingsRow(
            icon: 'globe',
            label: option.$2,
            showChevron: false,
            trailing: AppLocale.code == option.$1
                ? PhosphorIcon('check', size: 18, color: s.ink)
                : null,
            onTap: () => Navigator.of(dialogContext).pop(option.$1),
          ),
        ),
    ], title: tr('系统语言'));
    if (selected != null && selected != AppLocale.code && mounted) {
      await _select(selected);
    }
  }

  @override
  Widget build(BuildContext context) {
    return SettingsSubpage(
      title: tr('系统'),
      children: [
        SettingsGroup(
          children: [
            SettingsRow(
              icon: 'globe',
              label: tr('系统语言'),
              value: AppLocale.code == 'en' ? 'English' : '简体中文',
              subtitle: _error,
              enabled: !_saving,
              onTap: _pickLanguage,
            ),
          ],
        ),
      ],
    );
  }
}
