import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../chat/chat_theme.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../settings/ui/settings_style.dart';

class RuntimeSetupProgress extends StatelessWidget {
  const RuntimeSetupProgress({
    super.key,
    required this.fraction,
    this.error,
    this.onRetry,
  });
  final double fraction;
  final String? error;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    if (fraction >= 1 && error == null) return const SizedBox.shrink();
    final s = SettingsStyle.of(context);
    final c = ChatPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
      child: Row(
        children: [
          if (error != null)
            PhosphorIcon('warning-circle', size: 16, color: s.danger)
          else
            SizedBox(
              width: 16,
              height: 16,
              child: CircularProgressIndicator(
                value: fraction,
                strokeWidth: 2,
                color: c.accent,
                backgroundColor: s.divider,
              ),
            ),
          const SizedBox(width: 8),
          Text(
            error == null
                ? tr("运行环境 {arg0}%", [(fraction * 100).floor()])
                : tr('运行环境准备失败'),
            style: s.caption,
          ),
          const Spacer(),
          if (error != null)
            TextButton(
              onPressed: onRetry,
              child: Text(tr('重试'), style: s.caption.copyWith(color: c.accent)),
            )
          else
            Text(tr('准备中'), style: s.caption),
        ],
      ),
    );
  }
}
