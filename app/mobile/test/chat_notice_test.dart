import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/notices/chat_notice.dart';
import 'package:personal_agent_mobile/notices/chat_toast.dart';

void main() {
  testWidgets('local validation toast replaces old notices and disappears', (
    tester,
  ) async {
    late BuildContext host;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) {
              host = context;
              return const SizedBox.expand();
            },
          ),
        ),
      ),
    );
    showChatToast(host, ChatLocalNotice.attachmentSize);
    await tester.pumpAndSettle();
    expect(find.text(ChatLocalNotice.attachmentSize.text), findsOneWidget);
    showChatToast(host, ChatLocalNotice.attachmentCount);
    await tester.pumpAndSettle();
    expect(find.text(ChatLocalNotice.attachmentSize.text), findsNothing);
    expect(find.text(ChatLocalNotice.attachmentCount.text), findsOneWidget);
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
    expect(find.byType(SnackBar), findsNothing);
  });
}
