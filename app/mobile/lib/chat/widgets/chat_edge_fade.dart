import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';

/// Continuous opacity fade: transparent toward the thread, opaque at the edge.
/// Does not blur, reserve layout space, or intercept touches on messages.
class ChatEdgeFade extends StatelessWidget {
  const ChatEdgeFade({super.key, required this.isTop, required this.height});
  final bool isTop;
  final double height;

  @override
  Widget build(BuildContext context) {
    final color = ChatPalette.of(context).page;
    final transparent = color.withValues(alpha: 0);
    return IgnorePointer(
      child: SizedBox(
        height: height,
        child: DecoratedBox(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: isTop
                  ? [
                      color,
                      color.withValues(alpha: .98),
                      color.withValues(alpha: .9),
                      color.withValues(alpha: .5),
                      transparent,
                    ]
                  : [
                      transparent,
                      color.withValues(alpha: .5),
                      color.withValues(alpha: .9),
                      color.withValues(alpha: .98),
                      color,
                    ],
              stops: isTop
                  ? const [0, .45, .65, .82, 1]
                  : const [0, .18, .35, .55, 1],
            ),
          ),
        ),
      ),
    );
  }
}
