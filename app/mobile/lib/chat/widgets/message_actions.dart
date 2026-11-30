import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';
import '../chat_motion.dart';
import 'phosphor_icon.dart';

const reactionEmojis = ['👍', '❤️', '😂', '🎉', '👀', '🙏'];
Future<String?> showMessageActions(
  BuildContext context,
  Offset anchor, {
  required bool remote,
}) {
  final media = MediaQuery.of(context);
  final colors = ChatPalette.of(context);
  final width = (media.size.width - 32).clamp(208.0, 228.0);
  final top = (anchor.dy - 105).clamp(
    media.padding.top + 8,
    (media.size.height - media.viewInsets.bottom - 110).clamp(
      media.padding.top + 8,
      double.infinity,
    ),
  );
  final left = (anchor.dx - width / 2).clamp(
    16.0,
    media.size.width - width - 16,
  );
  return showGeneralDialog<String>(
    context: context,
    barrierDismissible: true,
    barrierLabel: tr('关闭消息操作'),
    barrierColor: Colors.black.withValues(alpha: .12),
    transitionDuration: const Duration(milliseconds: 320),
    transitionBuilder: chatTransition,
    pageBuilder: (dialog, _, _) {
      final content = Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              for (final emoji in reactionEmojis)
                Expanded(
                  child: Semantics(
                    label: tr("表情回复 {arg0}", [emoji]),
                    button: true,
                    child: InkWell(
                      onTap: remote
                          ? () => Navigator.pop(dialog, 'emoji:$emoji')
                          : null,
                      borderRadius: BorderRadius.circular(10),
                      child: SizedBox(
                        height: 38,
                        child: Center(
                          child: Text(
                            emoji,
                            style: const TextStyle(fontSize: 19),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          ),
          Row(
            children: [
              for (final action in [
                ('quote', 'quote-open', tr('引用')),
                ('copy', 'copy', tr('复制')),
              ])
                Expanded(
                  child: InkWell(
                    onTap: action.$1 == 'quote' && !remote
                        ? null
                        : () => Navigator.pop(dialog, action.$1),
                    borderRadius: BorderRadius.circular(10),
                    child: SizedBox(
                      height: 38,
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          PhosphorIcon(
                            action.$2,
                            size: 16,
                            color: colors.muted,
                          ),
                          const SizedBox(width: 8),
                          Text(
                            action.$3,
                            style: TextStyle(fontSize: 12, color: colors.ink),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ],
      );
      return Stack(
        children: [
          Positioned(
            top: top,
            left: left,
            width: width,
            child: Material(
              color: colors.input,
              elevation: 8,
              shadowColor: colors.shadow,
              borderRadius: BorderRadius.circular(16),
              child: Padding(padding: const EdgeInsets.all(4), child: content),
            ),
          ),
        ],
      );
    },
  );
}
