import 'chat_startup_test.dart'
    show ChatFixtureClient, settleUntil, removeTestDirectory;

import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/chat/bot_profile_page.dart';
import 'package:personal_agent_mobile/chat/chat_page.dart';
import 'package:personal_agent_mobile/chat/widgets/bot_header.dart';
import 'package:personal_agent_mobile/chat/widgets/harness_status_bar.dart';
import 'package:personal_agent_mobile/gateway/gateway.dart';

class ProfileClient extends GatewayClient {
  bool fail = false;
  Map<String, dynamic> profile = {
    'name': 'Dot',
    'description': '原描述',
    'customInstructions': '原指令',
  };
  @override
  Future<Map<String, dynamic>> readProfile() async => profile;
  @override
  Future<Map<String, dynamic>> readMemory() async => {
    'entries': [],
    'content': '',
  };
  @override
  Future<Map<String, dynamic>> saveProfile(Map<String, dynamic> patch) async {
    if (fail) throw StateError('offline');
    profile = {...profile, ...patch};
    return profile;
  }
}

void main() {
  testWidgets(
    'switching tabs retains the conversation viewport and composer draft',
    (tester) async {
      final dir = Directory.systemTemp.createTempSync('bot-tabs-');
      final client = ChatFixtureClient();
      await tester.pumpWidget(
        MaterialApp(
          home: ChatPage(
            client: client,
            storageDirectory: dir,
            localAutoConnect: (_) async => true,
          ),
        ),
      );
      await settleUntil(
        tester,
        () => find.text('message 39').evaluate().isNotEmpty,
      );
      final viewport = tester.element(find.byType(ListView));
      await tester.enterText(find.byType(TextField), '尚未发送的草稿');
      await tester.tap(find.bySemanticsLabel('资料库'));
      await tester.pumpAndSettle();
      expect(find.byWidget(viewport.widget), findsNothing);
      await tester.tap(find.bySemanticsLabel('对话'));
      await tester.pumpAndSettle();
      expect(
        identical(viewport, tester.element(find.byType(ListView))),
        isTrue,
      );
      expect(find.text('尚未发送的草稿'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await removeTestDirectory(tester, dir);
    },
  );

  testWidgets(
    'header avatar and changing foreground label share screen center',
    (tester) async {
      for (final active in [false, true]) {
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: SizedBox(
                width: 390,
                child: BotHeader(
                  name: 'Dot',
                  label: HarnessStatusBar(
                    name: 'Dot',
                    active: active,
                    steps: const [],
                    waitingApproval: false,
                  ),
                ),
              ),
            ),
          ),
        );
        await tester.pump();
        final avatar = tester.getCenter(find.bySemanticsLabel('Dot，打开菜单'));
        final text = tester.getCenter(find.text(active ? '正在思考…' : 'Dot'));
        expect(avatar.dx, closeTo(195, .1));
        // The label's full pill (indicator + text) is centered; idle text itself is centered.
        if (!active) expect(text.dx, closeTo(avatar.dx, .1));
        final pill = find
            .ancestor(
              of: find.text(active ? '正在思考…' : 'Dot'),
              matching: find.byType(InkWell),
            )
            .first;
        expect(tester.getCenter(pill).dx, closeTo(avatar.dx, .1));
      }
    },
  );
  testWidgets(
    'profile editor retains draft on failure and applies acknowledged save',
    (tester) async {
      final client = ProfileClient();
      String? changed;
      await tester.pumpWidget(
        MaterialApp(
          home: BotProfilePage(
            client: client,
            name: 'Dot',
            onChanged: (name, _) => changed = name,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('原描述'), findsOneWidget);
      await tester.tap(find.text('Dot'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Mobile Bot');
      client.fail = true;
      await tester.tap(find.text('保存'));
      await tester.pumpAndSettle();
      expect(find.text('保存失败，请重试'), findsOneWidget);
      expect(find.text('Mobile Bot'), findsOneWidget);
      client.fail = false;
      await tester.tap(find.text('保存'));
      await tester.pumpAndSettle();
      expect(changed, 'Mobile Bot');
      expect(client.profile['description'], '原描述');
      await tester.pump(const Duration(seconds: 1));
      client.close(force: true);
    },
  );
  testWidgets('mobile multiline editor fits above keyboard', (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    tester.view.viewInsets = FakeViewPadding(bottom: 320);
    addTearDown(tester.view.reset);
    final client = ProfileClient();
    await tester.pumpWidget(
      MaterialApp(
        home: BotProfilePage(client: client, name: 'Dot', onChanged: (_, _) {}),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('原描述'));
    await tester.pumpAndSettle();
    expect(find.text('修改描述'), findsOneWidget);
    expect(tester.getBottomRight(find.text('保存')).dy, lessThan(524));
    expect(tester.takeException(), isNull);
    client.close(force: true);
  });

  testWidgets('memory opens in summary mode and switches to entries', (
    tester,
  ) async {
    final client = ProfileClient();
    await tester.pumpWidget(
      MaterialApp(
        home: BotMemoryPage(
          client: client,
          memory: {
            'content': '摘要内容',
            'entries': [
              {'id': 'one', 'text': '条例内容'},
            ],
          },
        ),
      ),
    );
    expect(find.text('摘要内容'), findsOneWidget);
    expect(find.text('条例内容'), findsNothing);
    await tester.tap(find.text('条例 · 1'));
    await tester.pumpAndSettle();
    expect(find.text('摘要内容'), findsNothing);
    expect(find.text('条例内容'), findsOneWidget);
    await tester.enterText(find.byType(TextField), '不存在的搜索');
    await tester.pump();
    expect(find.text('条例内容'), findsNothing);
    expect(find.text('没有匹配的记忆'), findsOneWidget);
    await tester.enterText(find.byType(TextField), '');
    await tester.pump();
    await tester.tap(find.text('摘要'));
    await tester.pumpAndSettle();
    expect(find.text('摘要内容'), findsOneWidget);
    client.close(force: true);
  });

  test(
    'avatar rejects unsupported format and oversize before network upload',
    () {
      final client = GatewayClient();
      expect(
        () => client.uploadBotAvatar(Uint8List(1), 'text/plain'),
        throwsArgumentError,
      );
      expect(
        () =>
            client.uploadBotAvatar(Uint8List(2 * 1024 * 1024 + 1), 'image/png'),
        throwsArgumentError,
      );
      client.close(force: true);
    },
  );
}
