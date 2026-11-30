import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/chat/chat_motion.dart';

void main() {
  testWidgets('reduced motion makes entrance and skeleton settle immediately', (tester) async {
    await tester.pumpWidget(MaterialApp(home: MediaQuery(
      data: const MediaQueryData(disableAnimations: true),
      child: const Column(children: [
        ChatSpring(enter: true, child: Text('reply')),
        ChatSkeleton(),
      ]),
    )));
    await tester.pumpAndSettle();
    final opacity = tester.widget<Opacity>(find.descendant(
      of: find.byType(ChatSpring), matching: find.byType(Opacity)));
    expect(opacity.opacity, 1);
    expect(tester.binding.hasScheduledFrame, isFalse);
  });

  testWidgets('cancelled touch springs back without changing layout', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: Center(child: ChatSpring(
      press: true, child: SizedBox(width: 100, height: 50, child: Text('send')),
    ))));
    await tester.pumpAndSettle();
    final before = tester.getRect(find.byType(ChatSpring));
    final gesture = await tester.startGesture(tester.getCenter(find.byType(ChatSpring)));
    await tester.pump(const Duration(milliseconds: 80));
    await gesture.cancel();
    await tester.pumpAndSettle();
    expect(tester.getRect(find.byType(ChatSpring)), before);
    final transform = tester.widget<Transform>(find.descendant(
      of: find.byType(ChatSpring), matching: find.byType(Transform)));
    expect(transform.transform.entry(0, 0), closeTo(1, .001));
  });
}
