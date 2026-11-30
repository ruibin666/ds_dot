import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/gateway/gateway.dart';
import 'package:personal_agent_mobile/gateway/gateway_messaging.dart';
import 'package:personal_agent_mobile/notices/chat_notice.dart';

class Fixture {
  late HttpServer server;
  final streams = <HttpResponse>[];
  final rows = <Map<String, dynamic>>[];
  final receipts = <String, Map<String, dynamic>>{};
  final submitted = <String>[];
  Map<String, dynamic>? lastSubmission;
  String revision = 'a';
  int historyReads = 0;
  Future<void>? historyGate;
  Future<void>? receiptGate;
  int receiptReads = 0;
  bool loseSubmitResponse = false;
  String submissionState = 'completed';
  String account = 'account';

  Map<String, dynamic> user(String id, String text) => {
    'message_id': 'user-$id',
    'client_message_id': id,
    'role': 'user',
    'text': text,
  };
  Map<String, dynamic> assistant(String id) => {
    'message_id': 'assistant-$id',
    'role': 'assistant',
    'text': '',
    'output_group': {
      'group_id': 'group-$id',
      'run_id': 'run-$id',
      'items': [
        {
          'message_id': 'answer-$id',
          'parts': [
            {'type': 'text', 'text': '收到 $id'},
          ],
        },
      ],
    },
  };

  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      final response = request.response;
      final path = request.uri.path;
      if (path == '/api/v1/events/stream') {
        response.bufferOutput = false;
        streams.add(response);
        response.headers.set('content-type', 'text/event-stream');
        response.write('event: ready\ndata: {"typing":{"active":false}}\n\n');
        await response.flush();
        return;
      }
      Object body = {};
      if (path == '/api/v1/me') {
        body = {
          'instance_id': 'instance',
          'account_id': account,
          'username': 'admin',
          'display_name': '产品账户',
          'avatar_url': 'https://example.com/account.png',
          'bot': {'id': 'bot', 'display_name': 'Dot'},
        };
      } else if (path == '/api/v1/chat/messages' && request.method == 'GET') {
        historyReads++;
        await historyGate;
        final after = request.uri.queryParameters['after'];
        final before = request.uri.queryParameters['before'];
        if (after != null && !after.startsWith('$revision:')) {
          response.statusCode = 400;
          body = {
            'error': {'code': 'invalid_cursor'},
          };
        } else {
          final limit = int.parse(request.uri.queryParameters['limit'] ?? '50');
          final end = before == null
              ? rows.length
              : int.parse(before.split(':').last);
          final start = after != null
              ? int.parse(after.split(':').last)
              : (end - limit).clamp(0, end);
          final high = (start + limit).clamp(start, end);
          body = {
            'session_id': 'session',
            'messages': rows.sublist(start, high),
            'older_cursor': start > 0 ? '$revision:$start' : null,
            'resume_cursor': '$revision:$high',
            'has_more_after': high < end,
          };
        }
      } else if (path == '/api/v1/chat/reactions') {
        final data = jsonDecode(await utf8.decoder.bind(request).join()) as Map;
        final row = rows.firstWhere(
          (m) => m['message_id'] == data['message_id'],
        );
        row['reactions'] = [
          {'emoji': data['emoji'], 'sender': 'user'},
        ];
        body = {'message_id': row['message_id'], 'reactions': row['reactions']};
      } else if (path.startsWith('/api/v1/chat/submissions/')) {
        receiptReads++;
        await receiptGate;
        final id = path.split('/').last;
        if (!receipts.containsKey(id)) {
          response.statusCode = 404;
          body = {
            'error': {'code': 'not_found'},
          };
        } else {
          body = receipts[id]!;
        }
      } else if (path == '/api/v1/chat/messages' && request.method == 'POST') {
        final data = jsonDecode(await utf8.decoder.bind(request).join()) as Map;
        final id = data['client_message_id'] as String;
        submitted.add(id);
        lastSubmission = Map<String, dynamic>.from(data);
        if (data['quote'] != null &&
            !['user', 'assistant'].contains((data['quote'] as Map)['role'])) {
          response.statusCode = 400;
          response.headers.contentType = ContentType.json;
          response.write(
            jsonEncode({
              'error': {'code': 'invalid_request'},
            }),
          );
          await response.close();
          return;
        }
        receipts[id] = {
          'client_message_id': id,
          'state': submissionState,
          'sequence': 1,
        };
        if (loseSubmitResponse) {
          response.statusCode = 503;
          body = {
            'error': {'code': 'response_lost'},
          };
        } else {
          rows.addAll([
            user(id, data['text'] as String),
            if (submissionState == 'completed') assistant(id),
          ]);
          body = receipts[id]!;
        }
      }
      response.headers.contentType = ContentType.json;
      response.write(jsonEncode(body));
      await response.close();
    });
  }

  GatewayClient client() => GatewayClient()
    ..selectServer(
      Uri.parse('http://127.0.0.1:${server.port}'),
      existingSession: const GatewayAuthSession(
        accessToken: 'test-access',
        refreshToken: 'test-refresh',
        tokenType: 'Bearer',
        expiresIn: 7200,
        refreshExpiresIn: 2592000,
        deviceId: 'test-device',
      ),
    );

  Future<void> close() async {
    for (final response in streams) {
      unawaited(response.close());
    }
    await server.close(force: true);
  }
}

void main() {
  late Fixture fixture;
  late Directory temp;
  late GatewayClient client;
  late GatewayMessaging messaging;
  setUp(() async {
    fixture = Fixture();
    await fixture.start();
    temp = Directory.systemTemp.createTempSync('gateway-messaging-');
    client = fixture.client();
    messaging = GatewayMessaging(
      client: client,
      outbox: GatewayOutbox(filePath: '${temp.path}/outbox.json'),
    );
  });
  tearDown(() async {
    messaging.dispose();
    client.close(force: true);
    await fixture.close();
    temp.deleteSync(recursive: true);
  });

  test('notification history publishes without waiting for slow receipt reconciliation', () async {
    await messaging.connect();
    await messaging.synchronize();
    final gate = Completer<void>();
    fixture.receiptGate = gate.future;
    final scope = client.pinnedIdentity!.scopeKey(client.origin!);
    messaging.outbox.put(
      scope,
      const GatewayPendingMessage(
        clientMessageId: 'pending-receipt',
        text: 'pending',
        createdAtMs: 1,
        state: 'processing',
        sequence: 1,
      ),
    );
    final baseline = fixture.receiptReads;
    final pending = messaging.synchronize();
    try {
      while (fixture.receiptReads == baseline) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      fixture.rows.add(fixture.assistant('notification'));
      var published = false;
      messaging.addListener(() {
        published = messaging.messages.any(
          (m) => m.messageId == 'answer-notification',
        );
      });
      await messaging.refreshHistory().timeout(const Duration(seconds: 1));
      expect(published, isTrue);
      expect(gate.isCompleted, isFalse);
    } finally {
      gate.complete();
      await pending;
    }
  });

  test('permanent rejection is not automatically submitted again', () async {
    await messaging.connect();
    final id = await messaging.send('invalid', quote: {'role': 'invalid'});
    await messaging.synchronize();
    await messaging.synchronize();
    expect(fixture.submitted, [id]);
    expect(messaging.pending, isEmpty);
    expect(
      messaging.outbox
          .list(client.pinnedIdentity!.scopeKey(client.origin!))
          .single
          .state,
      'failed',
    );
  });

  test(
    'local port change migrates pending ID and resumes only missing receipts',
    () async {
      await client.identify();
      final identity = client.pinnedIdentity!;
      final journal = GatewayOutbox(filePath: '${temp.path}/outbox.json');
      for (final id in ['missing', 'accepted', 'uncertain']) {
        journal.put(
          identity.scopeKey(Uri.parse('http://127.0.0.1:12345')),
          GatewayPendingMessage(
            clientMessageId: id,
            text: id,
            createdAtMs: 1,
            state: 'unconfirmed',
          ),
        );
      }
      for (final id in ['accepted', 'uncertain']) {
        fixture.receipts[id] = {
          'client_message_id': id,
          'sequence': 1,
          'state': id == 'accepted' ? 'completed' : 'unconfirmed',
          'error_code': id == 'uncertain' ? 'result_unconfirmed' : null,
        };
      }
      messaging.dispose();
      client.selectServer(
        client.origin!,
        existingSession: client.session,
        expectedIdentity: identity,
        serviceType: GatewayServiceType.local,
      );
      final store = GatewaySessionStore(File('${temp.path}/session.json'));
      client.onSessionChanged = () => store.save(client);
      messaging = GatewayMessaging(client: client, outbox: journal);
      await messaging.connect();
      expect(
        jsonDecode(await store.file.readAsString())['origin'],
        client.origin!.origin,
      );
      await messaging.synchronize();
      expect(fixture.submitted, ['missing']);
      expect(
        journal.list(identity.scopeKey(Uri.parse('http://127.0.0.1:12345'))),
        isEmpty,
      );
      expect(
        journal
            .list(GatewayOutbox.localScope(identity))
            .map((p) => p.clientMessageId),
        contains('uncertain'),
      );
      expect(messaging.connected, isTrue);
    },
  );

  test(
    'missing receipt does not reopen accepted or terminal submissions',
    () async {
      await messaging.connect();
      final scope = client.pinnedIdentity!.scopeKey(client.origin!);
      for (final state in [
        'processing',
        'completed',
        'failed',
        'unconfirmed',
      ]) {
        messaging.outbox.put(
          scope,
          GatewayPendingMessage(
            clientMessageId: state,
            text: state,
            createdAtMs: 1,
            state: state,
            sequence: state == 'failed' ? null : 9,
          ),
        );
      }
      await messaging.synchronize();
      await messaging.synchronize();
      expect(fixture.submitted, isEmpty);
      expect(
        messaging.outbox
            .list(scope)
            .firstWhere((p) => p.clientMessageId == 'failed')
            .state,
        'failed',
      );
    },
  );

  test(
    'CLI failure clears on the next synchronization and does not reappear',
    () async {
      fixture.submissionState = 'processing';
      await messaging.connect();
      final id = (await messaging.send('第一条'))!;
      expect(messaging.pending, isEmpty);
      expect(messaging.receiptNotice, isNull);
      fixture.receipts[id]!['state'] = 'failed';
      fixture.receipts[id]!['error_code'] = 'provider_credential_missing';
      await messaging.synchronize();
      expect(messaging.receiptNotice, ChatReceiptNotice.credentialMissing);
      await messaging.synchronize();
      expect(messaging.receiptNotice, isNull);
      fixture.submissionState = 'completed';
      await messaging.send('下一条');
      expect(messaging.receiptNotice, isNull);
      await messaging.synchronize();
      expect(messaging.receiptNotice, isNull);
    },
  );

  test(
    'new send hides old uncertain rows persistently without losing their IDs',
    () async {
      await messaging.connect();
      fixture.loseSubmitResponse = true;
      fixture.submissionState = 'unconfirmed';
      final oldId = (await messaging.send('old'))!;
      expect(messaging.pending.single.clientMessageId, oldId);
      fixture.loseSubmitResponse = false;
      fixture.submissionState = 'completed';
      await messaging.send('new');
      expect(
        messaging.pending.where((p) => p.clientMessageId == oldId),
        isEmpty,
      );
      final rows = GatewayOutbox(filePath: '${temp.path}/outbox.json')
          .list(client.pinnedIdentity!.scopeKey(client.origin!));
      expect(rows.single.clientMessageId, oldId);
      expect(rows.single.hidden, isTrue);
      expect(fixture.submitted.where((id) => id == oldId).length, 1);
      expect(messaging.receiptNotice, isNull);
    },
  );

  test('terminal receipt clears only its own stale typing indicator', () async {
    fixture.submissionState = 'processing';
    await messaging.connect();
    final id = (await messaging.send('work'))!;
    messaging.typing = true;
    messaging.foregroundRunId = 'run-current';
    fixture.receipts[id]!.addAll({'state': 'failed', 'run_id': 'run-current'});
    await messaging.synchronize();
    expect(messaging.typing, isFalse);
    expect(messaging.foregroundRunId, isNull);
    await messaging.synchronize();
    expect(messaging.receiptNotice, isNull);
  });

  test(
    'completed pending rows disappear even when history omits the user row',
    () async {
      await messaging.connect();
      final scope = client.pinnedIdentity!.scopeKey(client.origin!);
      messaging.outbox.put(
        scope,
        const GatewayPendingMessage(
          clientMessageId: 'old-completed',
          text: 'old',
          createdAtMs: 1,
          state: 'completed',
          sequence: 7,
        ),
      );
      expect(messaging.pending, isEmpty);
      await messaging.synchronize();
      expect(messaging.outbox.list(scope), isEmpty);
      fixture.loseSubmitResponse = true;
      final id = await messaging.send('lost response');
      expect(messaging.pending, isNotEmpty);
      await messaging.synchronize();
      expect(messaging.pending, isEmpty);
      expect(messaging.outbox.list(scope), isEmpty);
      expect(fixture.submitted, [id]);
    },
  );

  test(
    'refresh hides failures before a slow history request completes',
    () async {
      await messaging.connect();
      await messaging.send('invalid', quote: {'role': 'invalid'});
      expect(messaging.pending, isNotEmpty);
      var notified = false;
      messaging.addListener(() {
        notified = messaging.pending.isEmpty;
      });
      final gate = Completer<void>();
      fixture.historyGate = gate.future;
      final sync = messaging.synchronize();
      expect(messaging.pending, isEmpty);
      expect(notified, isTrue);
      gate.complete();
      await sync;
    },
  );

  test('unknown CLI errors use registered fallback text', () async {
    fixture.submissionState = 'processing';
    await messaging.connect();
    final id = (await messaging.send('测试'))!;
    fixture.receipts[id]!['state'] = 'failed';
    fixture.receipts[id]!['error_code'] = 'raw-secret-stack-trace';
    await messaging.synchronize();
    expect(messaging.receiptNotice, ChatReceiptNotice.failed);
    expect(messaging.receiptNotice!.text, isNot(contains('raw-secret')));
  });

  test('unchanged history and metadata preserve row instances without notifying the UI', () async {
    fixture.rows.addAll(List.generate(210, (i) => fixture.user('$i', '$i')));
    await messaging.connect();
    await Future<void>.delayed(const Duration(milliseconds: 30));
    await messaging.loadOlder();
    await messaging.loadOlder();
    final row = messaging.messages.last;
    var notifications = 0;
    messaging.addListener(() => notifications++);
    final reads = fixture.historyReads;
    await messaging.synchronize(refreshMetadata: true);
    expect(notifications, 0);
    expect(identical(row, messaging.messages.last), isTrue);
    expect(fixture.historyReads - reads, 2);
  });

  test(
    'send and grouped receive reconcile optimistic message exactly once',
    () async {
      await messaging.connect();
      final id = await messaging.send('你好');
      expect(fixture.submitted, [id]);
      expect(messaging.pending, isEmpty);
      expect(messaging.messages.map((m) => m.text), ['你好', '收到 $id']);
      for (final response in fixture.streams) {
        response.write('id: 1\nevent: outbox\ndata: {}\n\n');
        await response.flush();
      }
      await messaging.synchronize();
      expect(messaging.messages.map((m) => m.messageId).toSet().length, 2);
    },
  );

  test('lost submission response survives restart and retry uses receipt without POST', () async {
    await messaging.connect();
    fixture.loseSubmitResponse = true;
    final id = (await messaging.send('保留这条消息'))!;
    expect(messaging.pending.single.state, 'unconfirmed');
    final scope = client.pinnedIdentity!.scopeKey(client.origin!);
    final journal = GatewayOutbox(filePath: '${temp.path}/outbox.json');
    expect(journal.list(scope).single.clientMessageId, id);
    messaging.dispose();
    messaging = GatewayMessaging(client: client, outbox: journal);
    await messaging.connect();
    fixture.rows.addAll([fixture.user(id, '保留这条消息'), fixture.assistant(id)]);
    await messaging.retry(id);
    await messaging.synchronize();
    expect(fixture.submitted, [id]);
    expect(messaging.pending, isEmpty);
    expect(
      messaging.messages.where((m) => m.role == 'user').single.text,
      '保留这条消息',
    );
  });

  test(
    'incremental pages and invalidated cursor recover ordered visible history',
    () async {
      fixture.rows.addAll(List.generate(110, (i) => fixture.user('$i', '$i')));
      await messaging.connect();
      expect(messaging.messages.length, 100);
      await messaging.loadOlder();
      expect(messaging.messages.length, 110);
      fixture.rows.addAll(
        List.generate(205, (i) => fixture.user('new-$i', 'new-$i')),
      );
      await Future.wait([messaging.synchronize(), messaging.synchronize()]);
      expect(messaging.messages.length, 315);
      fixture.revision = 'b';
      fixture.rows.insert(2, fixture.user('inserted', 'inserted'));
      await messaging.synchronize();
      expect(messaging.error, isNull);
      expect(messaging.messages.length, 316);
      expect(messaging.messages[2].text, 'inserted');
      expect(messaging.messages.last.text, 'new-204');
    },
  );

  test(
    'SSE reconnect ready reconciles messages missed during disconnect',
    () async {
      await messaging.connect();
      final deadline = DateTime.now().add(const Duration(seconds: 5));
      while (fixture.streams.isEmpty && DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      expect(fixture.streams, isNotEmpty);
      await fixture.streams.first.close();
      fixture.rows.add(fixture.user('other-client', '来自另一个客户端'));
      while ((fixture.streams.length < 2 || messaging.messages.isEmpty) &&
          DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      expect(fixture.streams.length, greaterThan(1));
      expect(messaging.messages.single.text, '来自另一个客户端');
    },
  );

  test('scope isolation and identity pinning block another account', () async {
    await messaging.connect();
    fixture.loseSubmitResponse = true;
    final id = await messaging.send('private');
    fixture.account = 'other-account';
    await messaging.connect();
    expect(messaging.connected, isFalse);
    expect(fixture.submitted, [id]);
    expect(messaging.pending.single.text, 'private');
  });

  test('restored identity rejects replacement and serialized credential writes are atomic', () async {
    await client.identify();
    final store = GatewaySessionStore(File('${temp.path}/session.json'));
    await Future.wait([store.save(client), store.save(client)]);
    final restored = fixture.client();
    addTearDown(() => restored.close(force: true));
    expect(await store.restore(restored), isTrue);
    expect(restored.pinnedIdentity?.displayName, '产品账户');
    expect(
      restored.pinnedIdentity?.avatarUrl,
      'https://example.com/account.png',
    );
    fixture.account = 'replacement';
    await expectLater(restored.identify(), throwsA(isA<GatewayException>()));
  });
  test('quote and attachments persist across uncertain delivery with exact wire payload', () async {
    await messaging.connect();
    fixture.loseSubmitResponse = true;
    const attachment = GatewayAttachment(
      attachmentId: 'att-test',
      name: 'test.txt',
      mediaType: 'text/plain',
      size: 4,
      sha256: 'test-sha',
    );
    final quote = {
      'message_id': 'user-existing',
      'role': 'user',
      'text': '原消息',
      'author': 'Dot',
    };
    final id = await messaging.send(
      '',
      attachments: [attachment],
      quote: quote,
    );
    expect(fixture.lastSubmission!['attachment_ids'], ['att-test']);
    expect(fixture.lastSubmission!['quote'], quote);
    final journal = GatewayOutbox(filePath: '${temp.path}/outbox.json');
    final restored = journal
        .list(client.pinnedIdentity!.scopeKey(client.origin!))
        .single;
    expect(restored.clientMessageId, id);
    expect(restored.quote, quote);
    expect(restored.attachments.single.attachmentId, 'att-test');
  });

  test('reaction changes update an existing row without inserting history or moving its cursor', () async {
    fixture.rows.add(fixture.user('reaction', 'message'));
    await messaging.connect();
    await messaging.toggleReaction('user-reaction', '👍');
    expect(messaging.messages.single.reactions.single['emoji'], '👍');
    fixture.rows.single['reactions'] = [
      {'emoji': '🎉', 'sender': 'bot'},
    ];
    await messaging.synchronize(refreshMetadata: true);
    expect(messaging.messages.length, 1);
    expect(messaging.messages.single.reactions.single['emoji'], '🎉');
  });

  test(
    'foreground steps and approvals are read from real SSE payloads',
    () async {
      await messaging.connect();
      final deadline = DateTime.now().add(const Duration(seconds: 3));
      while (fixture.streams.isEmpty && DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      final response = fixture.streams.single;
      response.write(
        'event: typing\ndata: {"active":true,"run_id":"fg-test"}\n\n',
      );
      response.write(
        'event: steps\ndata: {"run_id":"fg-test","steps":[{"call_id":"call-test","tool":"web_search","status":"running"}]}\n\n',
      );
      response.write(
        'event: approvals\ndata: {"items":[{"id":"approval-test"}]}\n\n',
      );
      await response.flush();
      while (messaging.approvals.isEmpty && DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      expect(messaging.typing, isTrue);
      expect(messaging.foregroundRunId, 'fg-test');
      expect(messaging.steps.single['tool'], 'web_search');
      expect(messaging.approvals.single['id'], 'approval-test');
    },
  );
}
