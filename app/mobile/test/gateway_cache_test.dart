import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/gateway/gateway.dart';
import 'package:personal_agent_mobile/gateway/gateway_cache.dart';
import 'package:personal_agent_mobile/gateway/gateway_messaging.dart';

const cachedIdentity = GatewayIdentity(
  instanceId: 'instance',
  accountId: 'account',
  username: 'user',
  displayName: 'user',
  bot: GatewayBot(id: 'bot', displayName: 'Dot'),
);

void main() {
  test('display cache keeps the most recent DTOs and restores without a running Gateway', () async {
    final dir = Directory.systemTemp.createTempSync('chat-cache-');
    final cache = GatewayConversationCache(dir);
    final origin = Uri.parse('http://127.0.0.1:3090');
    final scope = GatewayConversationCache.scope(cachedIdentity, origin);
    final messages = List.generate(
      150,
      (i) => GatewayChatMessage(
        messageId: '$i',
        role: 'assistant',
        text: 'message $i',
        groupId: 'group-$i',
        quote: {'message_id': 'original', 'text': 'quote'},
        reactions: const [
          {'emoji': '👍', 'sender': 'user'},
        ],
        attachments: const [
          GatewayAttachment(
            attachmentId: 'a',
            name: 'report.md',
            mediaType: 'text/markdown',
            size: 10,
            sha256: 'hash',
          ),
        ],
      ),
    );
    await cache.saveMessages(scope, 'session', messages);
    await cache.saveProfile(scope, 'Dot', Uint8List.fromList([1, 2, 3]));
    final client = GatewayClient()
      ..selectServer(origin, expectedIdentity: cachedIdentity);
    final messaging = GatewayMessaging(
      client: client,
      outbox: GatewayOutbox(),
      cache: cache,
    );
    await messaging.restoreCached();
    expect(messaging.connected, isFalse);
    expect(messaging.messages.length, 100);
    expect(messaging.messages.first.messageId, '50');
    expect(messaging.messages.last.toJson(), messages.last.toJson());
    expect(await cache.readAvatar(scope), [1, 2, 3]);
    expect((await cache.read(scope, 'profile'))!['name'], 'Dot');
    messaging.dispose();
    client.close(force: true);
    await dir.delete(recursive: true);
  });

  test('local port changes reuse display cache while accounts and remote origins remain isolated', () {
    final local = GatewayConversationCache.scope(
      cachedIdentity,
      Uri.parse('http://127.0.0.1:1000'),
    );
    expect(
      GatewayConversationCache.scope(
        cachedIdentity,
        Uri.parse('http://127.0.0.1:2000'),
      ),
      local,
    );
    expect(
      GatewayConversationCache.scope(
        cachedIdentity,
        Uri.parse('https://remote.example'),
      ),
      isNot(local),
    );
    const other = GatewayIdentity(
      instanceId: 'other',
      accountId: 'account',
      username: 'user',
      displayName: 'user',
      bot: GatewayBot(id: 'bot', displayName: 'Dot'),
    );
    expect(
      GatewayConversationCache.scope(other, Uri.parse('http://127.0.0.1:1000')),
      isNot(local),
    );
  });
}
