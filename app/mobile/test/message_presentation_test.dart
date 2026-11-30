import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/chat/message_reveal_queue.dart';
import 'package:personal_agent_mobile/chat/widgets/chat_bubble.dart';
import 'package:personal_agent_mobile/gateway/gateway.dart';
import 'package:personal_agent_mobile/chat/widgets/harness_status_bar.dart';
import 'package:personal_agent_mobile/chat/widgets/message_attachment.dart';
import 'package:personal_agent_mobile/chat/widgets/phosphor_icon.dart';

GatewayChatMessage message(String id, {String role = 'assistant'}) =>
    GatewayChatMessage(messageId: id, role: role, text: id);
void main() {
  test('published replies never wait behind an artificial display timer', () {
    final q = MessageRevealQueue();
    final history = message('history');
    q.update([history]);
    final replies = [message('a'), message('b'), message('c')];
    q.update([history, ...replies]);
    expect(replies.every(q.isVisible), isTrue);
    expect(q.revealing, isFalse);
    expect(q.animated, containsAll(['a', 'b', 'c']));
    q.dispose();
  });

  test('older history is immediate and does not replay entrance motion', () {
    final q = MessageRevealQueue();
    final recent = message('recent');
    q.update([recent]);
    final older = message('older');
    q.update([older, recent]);
    expect(q.isVisible(older), isTrue);
    expect(q.animated, isEmpty);
    q.reset();
    q.update([recent]);
    expect(q.animated, isEmpty);
    q.dispose();
  });

  testWidgets(
    'delivery captions fading and pending-to-server handoff do not move following bubbles',
    (tester) async {
      final client = GatewayClient();
      Widget screen(String? caption) => MaterialApp(
        home: Scaffold(
          body: Column(
            children: [
              SizedBox(
                width: 320,
                child: ChatBubble(
                  key: const ValueKey('same-message'),
                  message: message('hello', role: 'user'),
                  client: client,
                  delivery: caption,
                ),
              ),
              const Text('following', key: ValueKey('following')),
            ],
          ),
        ),
      );
      await tester.pumpWidget(screen('发送中…'));
      final before = tester.getTopLeft(find.byKey(const ValueKey('following')));
      await tester.pumpWidget(screen('已发送'));
      expect(
        tester.getTopLeft(find.byKey(const ValueKey('following'))),
        before,
      );
      await tester.pump(const Duration(seconds: 3));
      expect(
        tester.getTopLeft(find.byKey(const ValueKey('following'))),
        before,
      );
      await tester.pumpWidget(screen(null));
      expect(
        tester.getTopLeft(find.byKey(const ValueKey('following'))),
        before,
      );
      await tester.pumpWidget(const SizedBox.shrink());
      client.close(force: true);
    },
  );
  testWidgets('name and foreground status share one fixed-height label', (
    tester,
  ) async {
    Widget label(bool active, List<Map<String, dynamic>> steps) => MaterialApp(
      home: Scaffold(
        body: HarnessStatusBar(
          name: 'Dot',
          active: active,
          steps: steps,
          waitingApproval: false,
        ),
      ),
    );
    await tester.pumpWidget(label(false, []));
    expect(find.text('Dot'), findsOneWidget);
    final height = tester.getSize(find.byType(HarnessStatusBar)).height;
    await tester.pumpWidget(label(true, []));
    expect(find.text('正在思考…'), findsOneWidget);
    expect(find.text('Dot'), findsNothing);
    expect(tester.getSize(find.byType(HarnessStatusBar)).height, height);
    await tester.pumpWidget(
      label(true, [
        {'tool': 'web_search', 'status': 'running'},
      ]),
    );
    await tester.pumpWidget(label(false, []));
    await tester.pump(const Duration(milliseconds: 1300));
    expect(find.text('Dot'), findsOneWidget);
    expect(tester.getSize(find.byType(HarnessStatusBar)).height, height);
  });

  testWidgets(
    'sent quote uses opening artwork and taps forward the original message id',
    (tester) async {
      final client = GatewayClient();
      String? jumped;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 320,
              child: ChatBubble(
                message: const GatewayChatMessage(
                  messageId: 'reply',
                  role: 'user',
                  text: 'reply',
                  quote: {
                    'message_id': 'original-id',
                    'role': 'assistant',
                    'text': 'quoted original',
                  },
                ),
                client: client,
                onJump: (id) => jumped = id,
              ),
            ),
          ),
        ),
      );
      expect(
        find.byWidgetPredicate(
          (w) => w is PhosphorIcon && w.name == 'quote-open',
        ),
        findsOneWidget,
      );
      await tester.tap(find.text('quoted original'));
      expect(jumped, 'original-id');
      await tester.pumpWidget(const SizedBox.shrink());
      client.close(force: true);
    },
  );

  testWidgets(
    'composer and received images share the same square thumbnail dimensions',
    (tester) async {
      final client = GatewayClient();
      const image = GatewayAttachment(
        attachmentId: 'preview-test',
        name: 'preview.png',
        mediaType: 'image/png',
        size: 3,
        sha256: 'none',
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Column(
              children: [
                MessageAttachment(
                  key: const ValueKey('received'),
                  file: image,
                  client: client,
                ),
                MessageAttachment(
                  key: const ValueKey('staged'),
                  file: image,
                  client: client,
                  staged: true,
                  onRemove: () {},
                ),
              ],
            ),
          ),
        ),
      );
      await tester.pump();
      expect(
        tester.getSize(find.byKey(const ValueKey('received'))),
        const Size(112, 112),
      );
      expect(
        tester.getSize(find.byKey(const ValueKey('staged'))),
        const Size(112, 112),
      );
      await tester.pumpWidget(const SizedBox.shrink());
      client.close(force: true);
    },
  );
}
