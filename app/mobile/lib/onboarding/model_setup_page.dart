import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import 'package:flutter_svg/flutter_svg.dart';

import '../chat/chat_theme.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';

enum ModelSetupMethod { deepseekAccount, provider }

/// First model setup step. Authentication and provider forms are supplied by the flow.
class ModelSetupPage extends StatefulWidget {
  const ModelSetupPage({
    super.key,
    required this.onContinue,
    this.busy = false,
    this.status,
    this.error,
    this.accountButtonLabel = '登录 DeepSeek',
    this.preparationHeader,
  });
  final bool busy;
  final String? status;
  final String? error;
  final String accountButtonLabel;
  final Widget? preparationHeader;
  final void Function(ModelSetupMethod method) onContinue;

  @override
  State<ModelSetupPage> createState() => _ModelSetupPageState();
}

class _ModelSetupPageState extends State<ModelSetupPage> {
  ModelSetupMethod _method = ModelSetupMethod.deepseekAccount;

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final c = ChatPalette.of(context);
    Widget selection(ModelSetupMethod method) => PhosphorIcon(
      _method == method ? 'check-circle' : 'circle',
      size: 22,
      color: _method == method ? c.accent : s.tertiary,
    );
    return SettingsSubpage(
      title: tr('模型配置'),
      body: SafeArea(
        top: false,
        child: Column(
          children: [
            if (widget.preparationHeader != null) widget.preparationHeader!,
            Expanded(
              child: ListView(
                padding: const EdgeInsets.only(top: 28),
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: SettingsStyle.hPad,
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(tr('连接你的模型'), style: s.pageTitle),
                        const SizedBox(height: 14),
                        Text(
                          tr('登录账号，或连接你自己的模型服务。'),
                          style: s.rowValue.copyWith(height: 1.6),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 32),
                  SettingsGroup(
                    label: tr('推荐'),
                    children: [
                      SettingsRow(
                        icon: 'user-circle',
                        leading: SvgPicture.asset(
                          'assets/identity/deepseek.svg',
                          width: 26,
                          height: 26,
                          colorFilter: ColorFilter.mode(
                            c.accent,
                            BlendMode.srcIn,
                          ),
                        ),
                        label: tr('DeepSeek 账号登录'),
                        subtitle: tr('账号登录 · 无需 API Key'),
                        rowHeight: 76,
                        trailing: selection(ModelSetupMethod.deepseekAccount),
                        onTap: () => setState(
                          () => _method = ModelSetupMethod.deepseekAccount,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: SettingsStyle.groupGap),
                  SettingsGroup(
                    label: tr('其他方式'),
                    children: [
                      SettingsRow(
                        icon: 'key',
                        label: tr('第三方供应商'),
                        subtitle: tr('使用 API Key 和服务地址'),
                        rowHeight: 76,
                        trailing: selection(ModelSetupMethod.provider),
                        onTap: () =>
                            setState(() => _method = ModelSetupMethod.provider),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            if (widget.error != null || widget.status != null)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20),
                child: Text(
                  widget.error ?? widget.status!,
                  textAlign: TextAlign.center,
                  style: s.caption.copyWith(
                    color: widget.error == null ? s.secondary : s.danger,
                  ),
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(28, 16, 28, 36),
              child: SizedBox(
                width: double.infinity,
                height: 54,
                child: FilledButton(
                  onPressed: widget.busy
                      ? null
                      : () => widget.onContinue(_method),
                  style: FilledButton.styleFrom(
                    backgroundColor: c.accent,
                    foregroundColor: c.onAccent,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(27),
                    ),
                    textStyle: TextStyle(
                      fontFamily: Theme.of(context)
                          .textTheme
                          .bodyLarge
                          ?.fontFamily,
                      fontSize: 17,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  child: Text(
                    _method == ModelSetupMethod.deepseekAccount
                        ? (widget.busy
                              ? tr('正在连接…')
                              : tr(widget.accountButtonLabel))
                        : tr('配置供应商'),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
