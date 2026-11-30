import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../gateway/gateway.dart';
import '../chat_theme.dart';
import '../chat_motion.dart';
import 'message_attachment.dart';
import 'message_markdown.dart';
import 'phosphor_icon.dart';

class ChatBubble extends StatefulWidget {
  const ChatBubble({
    super.key,
    required this.message,
    required this.client,
    this.delivery,
    this.onRetry,
    this.onLongPress,
    this.onReact,
    this.onJump,
    this.animate = false,
    this.highlighted = false,
    this.footerSpace = 18,
    this.showDelivery = true,
  });
  final GatewayChatMessage message;
  final GatewayClient client;
  final String? delivery;
  final VoidCallback? onRetry;
  final ValueChanged<Offset>? onLongPress;
  final ValueChanged<String>? onReact;
  final ValueChanged<String>? onJump;
  final bool animate;
  final bool highlighted;
  final double footerSpace;
  final bool showDelivery;
  @override
  State<ChatBubble> createState() => _ChatBubbleState();
}

class _ChatBubbleState extends State<ChatBubble> {
  Timer? _timer;
  String? _caption;
  bool _showCaption = false;
  @override
  void initState() {
    super.initState();
    _updateCaption();
  }

  @override
  void didUpdateWidget(ChatBubble old) {
    super.didUpdateWidget(old);
    if (old.delivery != widget.delivery ||
        old.showDelivery != widget.showDelivery) {
      _updateCaption();
    }
  }

  void _updateCaption() {
    _timer?.cancel();
    if (widget.delivery != null) _caption = widget.delivery;
    _showCaption = widget.delivery != null && widget.showDelivery;
    if (_showCaption && widget.onRetry == null) {
      _timer = Timer(const Duration(seconds: 2), () {
        if (mounted) setState(() => _showCaption = false);
      });
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    final m = widget.message;
    final user = m.role == 'user';
    final reactions = <String, Set<String>>{};
    for (final r in m.reactions) {
      final emoji = r['emoji'] as String?;
      if (emoji != null) {
        (reactions[emoji] ??= <String>{}).add(r['sender'] as String? ?? 'user');
      }
    }
    final quote = m.quote;
    return ChatSpring(
      enter: widget.animate,
      child: AnimatedSize(
        duration: MediaQuery.disableAnimationsOf(context)
            ? Duration.zero
            : const Duration(milliseconds: 320),
        curve: chatSpringCurve,
        alignment: user ? Alignment.bottomRight : Alignment.bottomLeft,
        child: LayoutBuilder(
          builder: (context, constraints) => Align(
            alignment: user ? Alignment.centerRight : Alignment.centerLeft,
            child: ConstrainedBox(
              constraints: BoxConstraints(
                minWidth: reactions.isEmpty
                    ? 0
                    : (reactions.length * 39.0 + 20).clamp(
                        0.0,
                        constraints.maxWidth * (user ? .78 : .86),
                      ),
                maxWidth: constraints.maxWidth * (user ? .78 : .86),
              ),
              child: Stack(
                clipBehavior: Clip.none,
                children: [
                  Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: user
                        ? CrossAxisAlignment.end
                        : CrossAxisAlignment.start,
                    children: [
                      if (quote != null &&
                          (quote['text'] as String? ?? '').isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: InkWell(
                            onTap: () => widget.onJump?.call(
                              quote['message_id'] as String? ?? '',
                            ),
                            borderRadius: BorderRadius.circular(10),
                            child: Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 10,
                                vertical: 5,
                              ),
                              decoration: BoxDecoration(
                                color: colors.active,
                                borderRadius: BorderRadius.circular(10),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  PhosphorIcon(
                                    'quote-open',
                                    size: 14,
                                    color: colors.accent,
                                  ),
                                  const SizedBox(width: 6),
                                  Flexible(
                                    child: Text(
                                      quote['text'] as String,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: colors.muted,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      GestureDetector(
                        onLongPressStart: widget.onLongPress == null
                            ? null
                            : (d) => widget.onLongPress!(d.globalPosition),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: user
                              ? CrossAxisAlignment.end
                              : CrossAxisAlignment.start,
                          children: [
                            for (var i = 0; i < m.attachments.length; i++)
                              Padding(
                                padding: EdgeInsets.only(
                                  bottom:
                                      m.text.isNotEmpty ||
                                          i < m.attachments.length - 1
                                      ? 8
                                      : 0,
                                ),
                                child: MessageAttachment(
                                  key: ValueKey(m.attachments[i].attachmentId),
                                  file: m.attachments[i],
                                  client: widget.client,
                                ),
                              ),
                            if (m.text.isNotEmpty)
                              AnimatedContainer(
                                duration: const Duration(milliseconds: 320),
                                curve: chatSpringCurve,
                                padding: EdgeInsets.symmetric(
                                  horizontal: user ? 15 : 16,
                                  vertical: user ? 10 : 12,
                                ),
                                decoration: BoxDecoration(
                                  color: user
                                      ? colors.accent
                                      : colors.assistant,
                                  borderRadius: BorderRadius.circular(
                                    user ? 18 : 20,
                                  ),
                                  boxShadow: [
                                    BoxShadow(
                                      color: colors.shadow,
                                      blurRadius: 8,
                                      offset: const Offset(0, 2),
                                    ),
                                    if (widget.highlighted)
                                      BoxShadow(
                                        color: colors.accent.withValues(
                                          alpha: .35,
                                        ),
                                        spreadRadius: 4,
                                        blurRadius: 2,
                                      ),
                                  ],
                                ),
                                child: user
                                    ? Text(
                                        m.text,
                                        style: TextStyle(
                                          color: colors.onAccent,
                                          fontSize: 14,
                                          height: 1.6,
                                        ),
                                      )
                                    : MessageMarkdownView(
                                        key: ValueKey(m.messageId),
                                        collapseLongText: true,
                                        text: m.text,
                                        textColor: colors.ink,
                                      ),
                              ),
                          ],
                        ),
                      ),
                      SizedBox(height: widget.footerSpace),
                    ],
                  ),
                  if (reactions.isNotEmpty)
                    Positioned(
                      bottom: (widget.footerSpace - 15).clamp(1.0, 18.0),
                      left: user ? null : 10,
                      right: user ? 10 : null,
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          for (final e in reactions.entries)
                            Padding(
                              padding: const EdgeInsets.only(right: 4),
                              child: GestureDetector(
                                onTap: () => widget.onReact?.call(e.key),
                                child: Container(
                                  height: 22,
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 7,
                                  ),
                                  decoration: BoxDecoration(
                                    color: colors.assistant,
                                    borderRadius: BorderRadius.circular(20),
                                    border: Border.all(
                                      color: e.value.contains('user')
                                          ? colors.accent.withValues(alpha: .25)
                                          : colors.rule,
                                    ),
                                    boxShadow: [
                                      BoxShadow(
                                        color: colors.shadow,
                                        blurRadius: 6,
                                        offset: const Offset(0, 2),
                                      ),
                                    ],
                                  ),
                                  child: Center(
                                    child: Text(
                                      '${e.key}${e.value.length > 1 ? ' ${e.value.length}' : ''}',
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: colors.ink,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  if (user && widget.showDelivery && reactions.isEmpty)
                    Positioned(
                      bottom: 1,
                      right: 0,
                      child: IgnorePointer(
                        ignoring: !_showCaption,
                        child: AnimatedOpacity(
                          opacity: _showCaption ? 1 : 0,
                          duration: const Duration(milliseconds: 320),
                          curve: chatSpringCurve,
                          child: GestureDetector(
                            onTap: widget.onRetry,
                            child: Text(
                              _caption ?? '',
                              style: TextStyle(
                                color: colors.muted,
                                fontSize: 11,
                                height: 1.4,
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
