import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import 'gateway_models.dart';

Future<String> _encodeSnapshot(Map<String, dynamic> data) =>
    Isolate.run(() => jsonEncode(data));
Future<Map<String, dynamic>> _decodeSnapshot(String text) =>
    Isolate.run(() => jsonDecode(text) as Map<String, dynamic>);

/// A bounded, disposable display snapshot. Gateway remains the source of truth.
/// No credentials, executions or business tables are duplicated here.
class GatewayConversationCache {
  GatewayConversationCache(this.directory);
  final Directory directory;
  Future<void>? _writing;
  static const maxMessages = 100;

  static String scope(GatewayIdentity identity, Uri origin) {
    // Local Gateway ports change across restarts; identity still isolates accounts.
    final host = origin.host;
    final endpoint = host == '127.0.0.1' || host == 'localhost' || host == '::1'
        ? 'local'
        : origin.origin;
    return '$endpoint|${identity.instanceId}|${identity.accountId}|${identity.bot.id}';
  }

  File _file(String scope, String suffix) =>
      File('${directory.path}/${sha256.convert(utf8.encode(scope))}.$suffix');

  Future<Map<String, dynamic>?> read(String scope, String kind) async {
    try {
      final file = _file(scope, kind);
      if (!await file.exists()) return null;
      final text = await file.readAsString();
      return await _decodeSnapshot(text);
    } catch (_) {
      return null;
    }
  }

  Future<Uint8List?> readAvatar(String scope) async {
    try {
      return await _file(scope, 'avatar').readAsBytes();
    } catch (_) {
      return null;
    }
  }

  Future<void> saveMessages(
    String scope,
    String? sessionId,
    List<GatewayChatMessage> messages,
  ) {
    final recent = messages
        .skip((messages.length - maxMessages).clamp(0, messages.length))
        .toList();
    return _enqueue(() async {
      final text = await _encodeSnapshot({
        'session_id': sessionId,
        'messages': recent.map((m) => m.toJson()).toList(),
      });
      await _atomic(_file(scope, 'messages'), utf8.encode(text));
    });
  }

  Future<void> saveProfile(String scope, String name, Uint8List? avatar) =>
      _enqueue(() async {
        await _atomic(
          _file(scope, 'profile'),
          utf8.encode(jsonEncode({'name': name})),
        );
        if (avatar != null) {
          await _atomic(_file(scope, 'avatar'), avatar);
        } else if (await _file(scope, 'avatar').exists()) {
          await _file(scope, 'avatar').delete();
        }
      });

  Future<void> _enqueue(Future<void> Function() write) {
    final next = (_writing == null ? write() : _writing!.then((_) => write()))
        .catchError((Object _) {
          // A cache failure must never prevent message delivery.
        });
    _writing = next;
    return next;
  }

  Future<void> _atomic(File file, List<int> bytes) async {
    await directory.create(recursive: true);
    final temp = File('${file.path}.tmp');
    await temp.writeAsBytes(bytes, flush: true);
    await temp.rename(file.path);
  }
}
