import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:flutter/physics.dart';
import 'package:material_ui/material_ui.dart';

import 'chat_theme.dart';

/// Chat motion uses one lightly damped spring, retaining velocity on retarget.
const chatSpring = SpringDescription(mass: 1, stiffness: 480, damping: 38);

const chatSpringCurve = _ChatSpringCurve();

class _ChatSpringCurve extends Curve {
  const _ChatSpringCurve();
  @override
  double transformInternal(double t) =>
      SpringSimulation(chatSpring, 0, 1, 0).x(t * .42).clamp(0, 1);
}

Widget chatTransition(
  BuildContext context,
  Animation<double> animation,
  Animation<double> secondary,
  Widget child,
) {
  if (MediaQuery.disableAnimationsOf(context)) return child;
  final progress = CurvedAnimation(parent: animation, curve: chatSpringCurve);
  return FadeTransition(
    opacity: progress,
    child: ScaleTransition(
      scale: Tween(begin: .97, end: 1.0).animate(progress),
      child: child,
    ),
  );
}

class ChatSpring extends StatefulWidget {
  const ChatSpring({
    super.key,
    required this.child,
    this.enter = false,
    this.press = false,
  });
  final Widget child;
  final bool enter;
  final bool press;
  @override
  State<ChatSpring> createState() => _ChatSpringState();
}

class _ChatSpringState extends State<ChatSpring>
    with SingleTickerProviderStateMixin {
  late final _motion = AnimationController.unbounded(
    vsync: this,
    value: widget.enter ? 0 : 1,
  );
  bool _started = false;
  void _target(double value) {
    if (MediaQuery.disableAnimationsOf(context)) {
      _motion.value = value;
    } else {
      _motion.animateWith(
        SpringSimulation(chatSpring, _motion.value, value, _motion.velocity),
      );
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_started) {
      _started = true;
      _target(1);
    }
  }

  @override
  void dispose() {
    _motion.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: widget.press ? (_) => _target(.94) : null,
    onPointerUp: widget.press ? (_) => _target(1) : null,
    onPointerCancel: widget.press ? (_) => _target(1) : null,
    child: AnimatedBuilder(
      animation: _motion,
      child: widget.child,
      builder: (context, child) => widget.press
          ? Transform.scale(scale: _motion.value, child: child)
          : Opacity(
              opacity: _motion.value.clamp(0, 1),
              child: Transform.translate(
                offset: Offset(0, 10 * (1 - _motion.value)),
                child: child,
              ),
            ),
    ),
  );
}

/// A stable loading footprint; only its highlight repaints while loading.
class ChatSkeleton extends StatefulWidget {
  const ChatSkeleton({super.key, this.width = 104, this.height = 20});
  final double width;
  final double height;
  @override
  State<ChatSkeleton> createState() => _ChatSkeletonState();
}

class _ChatSkeletonState extends State<ChatSkeleton>
    with SingleTickerProviderStateMixin {
  late final _sweep = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1250),
  );
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _sweep.stop();
      _sweep.value = .5;
    } else if (!_sweep.isAnimating) {
      _sweep.repeat();
    }
  }

  @override
  void dispose() {
    _sweep.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Semantics(
    label: tr('正在加载'),
    child: RepaintBoundary(
      child: SizedBox(
        width: widget.width,
        height: widget.height,
        child: AnimatedBuilder(
          animation: _sweep,
          builder: (context, _) {
            final color = ChatPalette.of(context).muted;
            return DecoratedBox(
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(6),
                gradient: LinearGradient(
                  begin: Alignment(-3 + 6 * _sweep.value, 0),
                  end: Alignment(-1 + 6 * _sweep.value, 0),
                  colors: [
                    color.withValues(alpha: .10),
                    color.withValues(alpha: .27),
                    color.withValues(alpha: .10),
                  ],
                  stops: const [0, .5, 1],
                ),
              ),
            );
          },
        ),
      ),
    ),
  );
}
