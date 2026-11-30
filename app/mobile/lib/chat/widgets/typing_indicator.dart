import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';

class TypingDots extends StatefulWidget {
  const TypingDots({super.key, this.size = 4.5, this.amplitude = 3});
  final double size;
  final double amplitude;
  @override
  State<TypingDots> createState() => _TypingDotsState();
}

class _TypingDotsState extends State<TypingDots>
    with SingleTickerProviderStateMixin {
  late final _animation = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1100),
  );
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _animation.stop();
      _animation.value = 0;
    } else if (!_animation.isAnimating) {
      _animation.repeat();
    }
  }

  @override
  void dispose() {
    _animation.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _animation,
    builder: (context, _) => Row(
      mainAxisSize: MainAxisSize.min,
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        for (var i = 0; i < 3; i++)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 2.5),
            child: Transform.translate(
              offset: Offset(
                0,
                -widget.amplitude *
                    math.max(
                      0,
                      math.sin(2 * math.pi * (_animation.value - i * .16)),
                    ),
              ),
              child: Container(
                width: widget.size,
                height: widget.size,
                decoration: BoxDecoration(
                  color: ChatPalette.of(context).muted,
                  shape: BoxShape.circle,
                ),
              ),
            ),
          ),
      ],
    ),
  );
}

class TypingIndicator extends StatelessWidget {
  const TypingIndicator({super.key});
  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    return Semantics(
      label: tr('对方正在输入'),
      liveRegion: true,
      child: Align(
        alignment: Alignment.centerLeft,
        child: Container(
          width: 64,
          height: 40,
          decoration: BoxDecoration(
            color: colors.assistant,
            borderRadius: BorderRadius.circular(20),
            boxShadow: [
              BoxShadow(
                color: colors.shadow,
                blurRadius: 8,
                offset: const Offset(0, 2),
              ),
            ],
          ),
          child: const Center(child: TypingDots(size: 5, amplitude: 4)),
        ),
      ),
    );
  }
}
