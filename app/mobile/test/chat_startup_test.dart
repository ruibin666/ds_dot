import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter/services.dart';
import 'package:personal_agent_mobile/notices/chat_notice.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/chat/chat_page.dart';
import 'package:personal_agent_mobile/chat/chat_motion.dart';
import 'package:personal_agent_mobile/settings/settings_page.dart';
import 'package:personal_agent_mobile/chat/widgets/typing_indicator.dart';
import 'package:personal_agent_mobile/chat/widgets/bot_header.dart';
import 'package:personal_agent_mobile/chat/widgets/chat_bubble.dart';
import 'package:personal_agent_mobile/gateway/gateway.dart';
import 'package:personal_agent_mobile/gateway/gateway_cache.dart';
import 'package:personal_agent_mobile/gateway/gateway_messaging.dart';

final avatar = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
);
const identity = GatewayIdentity(
  instanceId: 'instance',
  accountId: 'account',
  username: 'user',
  displayName: 'user',
  bot: GatewayBot(id: 'bot', displayName: 'Dot'),
);
const session = GatewayAuthSession(
  accessToken: 'test',
  refreshToken: 'test',
  tokenType: 'Bearer',
  expiresIn: 1000,
  refreshExpiresIn: 1000,
  deviceId: 'test',
);

class ChatFixtureClient extends GatewayClient {
  ChatFixtureClient() {
    selectServer(
      Uri.parse('http://127.0.0.1:3090'),
      existingSession: session,
      expectedIdentity: identity,
    );
  }
  int avatarReads = 0;
  int profileReads = 0;
  final rows = List.generate(
    40,
    (i) => GatewayChatMessage(
      messageId: '$i',
      role: 'assistant',
      text: 'message $i',
    ),
  );
  @override
  Future<GatewayIdentity> identify() async => identity;
  @override
  Future<GatewayMessagePage> readMessages({
    int? limit,
    String? before,
    String? after,
  }) async => GatewayMessagePage(
    sessionId: 'session',
    messages: after == null ? rows : [],
    olderCursor: null,
    resumeCursor: 'cursor',
    hasMoreAfter: false,
  );
  @override
  Stream<GatewayStreamEvent> subscribeEvents({String? initialLastEventId}) =>
      const Stream.empty();
  @override
  Future<Map<String, dynamic>> readProfile() async {
    profileReads++;
    return {'name': 'Dot'};
  }

  @override
  Future<Uint8List?> downloadBotAvatar(String botId) async {
    avatarReads++;
    return avatar;
  }
}

class ApprovalFixtureClient extends ChatFixtureClient {
  final events = StreamController<GatewayStreamEvent>.broadcast();
  @override
  Stream<GatewayStreamEvent> subscribeEvents({String? initialLastEventId}) =>
      events.stream;
}

class ReceiptFixtureClient extends ChatFixtureClient {
  String state = 'failed';
  @override
  Future<GatewaySubmissionReceipt> readSubmissionReceipt(String id) async =>
      throw const GatewayException(
        state: GatewayAccountState.connected,
        code: 'submission_not_found',
        httpStatus: 404,
      );
  @override
  Future<GatewaySubmissionReceipt> submitMessage({
    required String clientMessageId,
    required String text,
    List<String> attachmentIds = const [],
    Map<String, dynamic>? quote,
  }) async {
    if (state == 'failed') {
      throw const GatewayException(
        state: GatewayAccountState.connected,
        code: 'provider_quota',
        httpStatus: 400,
      );
    }
    return GatewaySubmissionReceipt(
      clientMessageId: clientMessageId,
      state: state,
    );
  }
}

Future<void> settleUntil(WidgetTester tester, bool Function() ready) async {
  for (var i = 0; i < 60 && !ready(); i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 20)),
    );
    await tester.pump();
  }
  expect(ready(), isTrue);
}

Future<void> removeTestDirectory(WidgetTester tester, Directory dir) async {
  await tester.runAsync(() async {
    for (var i = 0; i < 5; i++) {
      try {
        if (await dir.exists()) await dir.delete(recursive: true);
        return;
      } on FileSystemException {
        if (i == 4) rethrow;
        await Future<void>.delayed(const Duration(milliseconds: 40));
      }
    }
  });
}

void main() {
  test('empty history rows cannot add gaps between visible bubbles', () {
    final rows = ChatPage.mergeMessagesWithPending([
      GatewayChatMessage(messageId: 'a', role: 'assistant', text: 'first'),
      GatewayChatMessage(messageId: 'empty', role: 'assistant', text: ''),
      GatewayChatMessage(messageId: 'blank', role: 'user', text: '  '),
      GatewayChatMessage(messageId: 'b', role: 'assistant', text: 'second'),
    ], []);
    expect(rows.map((m) => m.messageId), ['a', 'b']);
  });
  testWidgets(
    'typing stays in the original message-list position and composer stays fixed',
    (tester) async {
      final dir = Directory.systemTemp.createTempSync('chat-stable-keyboard-');
      final client = ApprovalFixtureClient();
      addTearDown(tester.view.resetViewInsets);
      await tester.pumpWidget(
        MaterialApp(
          home: ChatPage(
            client: client,
            storageDirectory: dir,
            localAutoConnect: (_) async => true,
          ),
        ),
      );
      await settleUntil(tester, () => client.events.hasListener);
      final composer = find.byKey(const ValueKey('composer'));
      final before = tester.getTopLeft(composer);
      tester.view.viewInsets = FakeViewPadding(
        bottom: 4 * tester.view.devicePixelRatio,
      );
      await tester.pump();
      expect(tester.getTopLeft(composer), before);
      client.events.add(
        const GatewayStreamEvent(
          type: 'typing',
          payload: {'active': true, 'run_id': 'test'},
        ),
      );
      await tester.pump();
      expect(tester.getTopLeft(composer), before);
      expect(find.byType(TypingIndicator), findsOneWidget);
      expect(
        find.ancestor(
          of: find.byType(TypingIndicator),
          matching: find.byType(ListView),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('receipt-lane')),
          matching: find.byType(TypingIndicator),
        ),
        findsNothing,
      );
      final typingRow = tester.getRect(
        find.byKey(const ValueKey('typing-bubble')),
      );
      final lane = tester.getRect(find.byKey(const ValueKey('receipt-lane')));
      expect(typingRow.bottom, closeTo(lane.top, 1));
      expect(find.byType(TypingDots), findsOneWidget);
      expect(find.byType(ChatSkeleton), findsNothing);
      final indicator = find.descendant(
        of: find.byType(TypingIndicator),
        matching: find.byType(Container),
      );
      expect(tester.getSize(indicator.first), const Size(64, 40));
      client.events.add(
        const GatewayStreamEvent(type: 'typing', payload: {'active': false}),
      );
      await tester.pump();
      expect(find.byType(TypingIndicator), findsNothing);
      expect(tester.getTopLeft(composer), before);
      await tester.pumpWidget(const SizedBox());
      await client.events.close();
      await removeTestDirectory(tester, dir);
    },
  );

  testWidgets('pending approval keeps the ordinary chat composer available', (
    tester,
  ) async {
    final dir = Directory.systemTemp.createTempSync('chat-approval-');
    final client = ApprovalFixtureClient();
    await tester.pumpWidget(
      MaterialApp(
        home: ChatPage(
          client: client,
          storageDirectory: dir,
          localAutoConnect: (_) async => true,
        ),
      ),
    );
    await settleUntil(tester, () => client.events.hasListener);
    client.events.add(
      const GatewayStreamEvent(
        type: 'approvals',
        payload: {
          'items': [
            {'id': 'pending'},
          ],
        },
      ),
    );
    await tester.pump();
    expect(find.byType(TextField), findsOneWidget);
    expect(find.text('批准执行'), findsNothing);
    expect(find.text('等待授权确认'), findsNothing);
    await tester.pumpWidget(const SizedBox());
    await client.events.close();
    await removeTestDirectory(tester, dir);
  });

  testWidgets(
    'Bot menu clears editor focus without restoring keyboard on close',
    (tester) async {
      final dir = Directory.systemTemp.createTempSync('chat-drawer-');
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
        () =>
            find.text('message 39').evaluate().isNotEmpty &&
            tester.widget<BotHeader>(find.byType(BotHeader)).avatar != null,
      );
      await tester.tap(find.byType(TextField));
      await tester.pump();
      final focus = tester.widget<TextField>(find.byType(TextField)).focusNode!;
      expect(focus.hasFocus, isTrue);
      await tester.tap(find.bySemanticsLabel('Dot，打开菜单'));
      await tester.pumpAndSettle();
      expect(focus.hasFocus, isFalse);
      expect(
        ModalRoute.of(tester.element(find.byType(TextField)))!.isCurrent,
        isFalse,
      );
      expect(find.text('Dot的资料'), findsOneWidget);
      Navigator.of(tester.element(find.text('Dot的资料'))).pop();
      await tester.pumpAndSettle();
      expect(focus.hasFocus, isFalse);
      expect(focus.canRequestFocus, isTrue);
      await tester.tap(find.byType(TextField));
      await tester.pump();
      expect(focus.hasFocus, isTrue);
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 200)),
      );
      await removeTestDirectory(tester, dir);
    },
  );

  testWidgets('settings navigation keeps the hidden chat editor unfocused', (
    tester,
  ) async {
    final dir = Directory.systemTemp.createTempSync('chat-settings-');
    await tester.pumpWidget(
      MaterialApp(
        home: ChatPage(
          client: ChatFixtureClient(),
          storageDirectory: dir,
          localAutoConnect: (_) async => true,
          settingsBuilder: (_) => const SettingsPage(),
        ),
      ),
    );
    await settleUntil(
      tester,
      () => find.text('message 39').evaluate().isNotEmpty,
    );
    final editor = find.byType(TextField);
    await tester.enterText(editor, '保留草稿');
    final focus = tester.widget<TextField>(editor).focusNode!;
    await tester.tap(find.bySemanticsLabel('设置'));
    await tester.pumpAndSettle();
    expect(focus.canRequestFocus, isFalse);
    await tester.drag(find.byType(ListView).last, const Offset(0, -450));
    await tester.pumpAndSettle();
    await tester.tap(find.text('外观'));
    await tester.pumpAndSettle();
    expect(find.text('字体尺寸'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('字体尺寸'), findsNothing);
    expect(focus.hasFocus, isFalse);
    expect(tester.testTextInput.isVisible, isFalse);
    await tester.tap(find.bySemanticsLabel('对话'));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(editor).controller!.text, '保留草稿');
    expect(focus.hasFocus, isFalse);
    await tester.tap(editor);
    await tester.pump();
    expect(focus.hasFocus, isTrue);
    await tester.pumpWidget(const SizedBox());
    await removeTestDirectory(tester, dir);
  });

  for (final role in ['assistant', 'user']) {
    testWidgets('latest $role bubble leaves one compact control lane', (
      tester,
    ) async {
      final dir = Directory.systemTemp.createTempSync('chat-gap-');
      final client = ChatFixtureClient();
      client.rows[39] = GatewayChatMessage(
        messageId: '39',
        role: role,
        text: 'message 39',
      );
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
        () =>
            find.text('message 39').evaluate().isNotEmpty &&
            tester.widget<BotHeader>(find.byType(BotHeader)).avatar != null,
      );
      final last = find.byWidgetPredicate(
        (w) => w is ChatBubble && w.message.messageId == '39',
      );
      final footer = tester.widget<ChatBubble>(last).footerSpace;
      final bubbleBottom = tester.getBottomLeft(last).dy - footer;
      final composerTop = tester
          .getTopLeft(find.byKey(const ValueKey('composer')))
          .dy;
      expect(composerTop - bubbleBottom, closeTo(32, 1));
      final list = tester.widget<ListView>(find.byType(ListView));
      list.controller!.jumpTo(300);
      await tester.pump();
      final lane = tester.getRect(find.byKey(const ValueKey('receipt-lane')));
      final button = tester.getRect(
        find.byKey(const ValueKey('scroll-to-bottom')),
      );
      expect(button.top, greaterThanOrEqualTo(lane.top));
      expect(button.bottom, lessThanOrEqualTo(lane.bottom));
      await tester.tap(find.byKey(const ValueKey('scroll-to-bottom')));
      await tester.pump();
      await tester.pumpAndSettle();
      expect(list.controller!.offset, 0);
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 200)),
      );
      await removeTestDirectory(tester, dir);
    });
  }

  testWidgets('extension menu follows the composer when keyboard closes', (
    tester,
  ) async {
    final dir = Directory.systemTemp.createTempSync('chat-menu-');
    final client = ChatFixtureClient();
    addTearDown(tester.view.resetViewInsets);
    await tester.pumpWidget(
      MaterialApp(
        home: ChatPage(
          client: client,
          pluginsBuilder: (_, _) =>
              const Scaffold(body: Text('Plugin fixture')),
          storageDirectory: dir,
          localAutoConnect: (_) async => true,
        ),
      ),
    );
    await settleUntil(
      tester,
      () =>
          find.text('message 39').evaluate().isNotEmpty &&
          tester.widget<BotHeader>(find.byType(BotHeader)).avatar != null,
    );
    await tester.tap(find.byType(TextField));
    tester.view.viewInsets = FakeViewPadding(
      bottom: 280 * tester.view.devicePixelRatio,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 250));
    await tester.tap(find.byKey(const ValueKey('extension-button')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 250));
    final menu = find.byKey(const ValueKey('extension-menu'));
    final plus = find.byKey(const ValueKey('extension-button'));
    final oldTop = tester.getTopLeft(menu).dy;
    expect(
      tester.getTopLeft(plus).dy - tester.getBottomLeft(menu).dy,
      closeTo(8, 1),
    );
    tester.view.viewInsets = const FakeViewPadding();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 250));
    expect(tester.getTopLeft(menu).dy, greaterThan(oldTop + 100));
    expect(
      tester.getTopLeft(plus).dy - tester.getBottomLeft(menu).dy,
      closeTo(8, 1),
    );
    // Selecting a menu entry still works at the new position.
    await tester.tap(find.descendant(of: menu, matching: find.text('文件')));
    await tester.pumpAndSettle();
    expect(menu, findsNothing);
    await tester.pumpWidget(const SizedBox());
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 200)),
    );
    await removeTestDirectory(tester, dir);
  });

  testWidgets(
    'receipt notices keep composer and list layout fixed and clear on next send',
    (tester) async {
      final dir = Directory.systemTemp.createTempSync('chat-receipt-');
      final client = ReceiptFixtureClient();
      client.rows[39] = const GatewayChatMessage(
        messageId: '39',
        role: 'user',
        text: 'message 39',
      );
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
        () =>
            find.text('message 39').evaluate().isNotEmpty &&
            tester.widget<BotHeader>(find.byType(BotHeader)).avatar != null,
      );
      final padding = tester.widget<ListView>(find.byType(ListView)).padding;
      final composer = tester.getTopLeft(
        find.byKey(const ValueKey('composer')),
      );
      await tester.enterText(find.byType(TextField), '第一条');
      await tester.testTextInput.receiveAction(TextInputAction.send);
      await settleUntil(
        tester,
        () => find.text(ChatReceiptNotice.quota.text).evaluate().isNotEmpty,
      );
      expect(tester.widget<ListView>(find.byType(ListView)).padding, padding);
      expect(
        tester.getTopLeft(find.byKey(const ValueKey('composer'))),
        composer,
      );
      final notice = find.byKey(const ValueKey('receipt-notice'));
      final lane = find.byKey(const ValueKey('receipt-lane'));
      expect(
        tester.getCenter(notice).dx,
        closeTo(tester.getCenter(lane).dx, .5),
      );
      final scroll = tester.widget<ListView>(find.byType(ListView)).controller!;
      scroll.jumpTo(300);
      await tester.pump();
      expect(find.byKey(const ValueKey('scroll-to-bottom')), findsOneWidget);
      expect(
        tester.getCenter(notice).dx,
        closeTo(tester.getCenter(lane).dx, .5),
      );
      scroll.jumpTo(0);
      await tester.pump();
      client.state = 'completed';
      await tester.enterText(find.byType(TextField), '下一条');
      await tester.testTextInput.receiveAction(TextInputAction.send);
      await settleUntil(
        tester,
        () => find.byKey(const ValueKey('receipt-notice')).evaluate().isEmpty,
      );
      expect(tester.widget<ListView>(find.byType(ListView)).padding, padding);
      expect(
        tester.getTopLeft(find.byKey(const ValueKey('composer'))),
        composer,
      );
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 200)),
      );
      await removeTestDirectory(tester, dir);
    },
  );

  testWidgets(
    'first online frame is at latest message; resuming does not reload unchanged avatar',
    (tester) async {
      final dir = Directory.systemTemp.createTempSync('chat-startup-');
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
        () =>
            find.text('message 39').evaluate().isNotEmpty &&
            tester.widget<BotHeader>(find.byType(BotHeader)).avatar != null,
      );
      final list = tester.widget<ListView>(find.byType(ListView));
      expect(list.reverse, isTrue);
      expect(list.controller!.offset, 0);
      expect(tester.widget<BotHeader>(find.byType(BotHeader)).avatar, avatar);
      expect(
        find.descendant(
          of: find.byType(BotHeader),
          matching: find.byType(ClipOval),
        ),
        findsOneWidget,
      );
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 100)),
      );
      await tester.pump();
      expect(client.avatarReads, 1);
      expect(client.profileReads, 1);
      expect(list.controller!.offset, 0);
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 80)),
      );
      await tester.runAsync(() async {
        for (var i = 0; i < 5; i++) {
          try {
            if (await dir.exists()) await dir.delete(recursive: true);
            break;
          } on FileSystemException {
            await Future<void>.delayed(const Duration(milliseconds: 40));
          }
        }
      });
    },
  );

  testWidgets(
    'cached conversation and avatar render while local engine startup is still pending',
    (tester) async {
      final dir = Directory.systemTemp.createTempSync('chat-offline-');
      final client = ChatFixtureClient();
      final cache = GatewayConversationCache(
        Directory('${dir.path}/conversation-cache'),
      );
      final scope = GatewayConversationCache.scope(identity, client.origin!);
      await tester.runAsync(() async {
        await GatewaySessionStore(File('${dir.path}/gateway-session.json'))
            .save(client);
        await cache.saveMessages(scope, 'session', client.rows);
        await cache.saveProfile(scope, 'Dot', avatar);
      });
      final startup = Completer<bool>();
      await tester.pumpWidget(
        MaterialApp(
          home: ChatPage(
            client: client,
            storageDirectory: dir,
            localAutoConnect: (_) => startup.future,
          ),
        ),
      );
      await settleUntil(
        tester,
        () => tester.widget<BotHeader>(find.byType(BotHeader)).avatar != null,
      );
      expect(find.text('message 39'), findsOneWidget);
      expect(
        tester.widget<ListView>(find.byType(ListView)).controller!.offset,
        0,
      );
      expect(client.avatarReads, 0);
      expect(find.byKey(const ValueKey('receipt-notice')), findsNothing);
      expect(
        tester.getSize(find.byKey(const ValueKey('receipt-lane'))).height,
        32,
      );
      startup.complete(false);
      await tester.pump();
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(() async {
        for (var i = 0; i < 5; i++) {
          try {
            if (await dir.exists()) await dir.delete(recursive: true);
            break;
          } on FileSystemException {
            await Future<void>.delayed(const Duration(milliseconds: 40));
          }
        }
      });
    },
  );
}
