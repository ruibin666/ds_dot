import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/foundation.dart';

import 'gateway.dart';
import 'gateway_cache.dart';
import '../notices/chat_notice.dart';

/// UI-independent message synchronization. Server history owns ordering;
/// pending sends retain their idempotency keys across restarts and retries.
class GatewayMessaging extends ChangeNotifier {
  GatewayMessaging({
    required this.client,
    required this.outbox,
    this.cache,
    this.prepareConnection,
  });

  final GatewayClient client;
  final Future<void> Function()? prepareConnection;
  final GatewayOutbox outbox;
  final GatewayConversationCache? cache;
  String? _cacheScope;
  int _revision = 0;
  int _savedRevision = -1;
  String? _lastNotification;
  bool _active = true;
  DateTime? _lastMetadataRefresh;
  final List<GatewayChatMessage> _messages = [];
  StreamSubscription<GatewayStreamEvent>? _events;
  Timer? _receiptTimer;
  Future<void>? _syncing;
  Future<void>? _historyReading;
  Future<void>? _connecting;
  bool _syncAgain = false;
  bool _disposed = false;
  bool connected = false;
  bool typing = false;
  bool historyLoaded = false;
  String? foregroundRunId;
  List<Map<String, dynamic>> steps = [];
  List<Map<String, dynamic>> approvals = [];
  bool _metadataPending = false;
  String? get sessionId => _sessionId;
  String? error;
  ChatReceiptNotice? receiptNotice;
  String? _latestSubmissionId;
  bool _receiptFinished = false;
  String? _scope;
  String? _cursor;
  String? olderCursor;
  String? _sessionId;
  bool loadingOlder = false;
  final Set<String> _sending = {};

  List<GatewayChatMessage> get messages => List.unmodifiable(_messages);
  List<GatewayPendingMessage> get pending => _queued
      .where((item) => !item.hidden && item.state != 'completed')
      .toList();

  List<GatewayPendingMessage> get _queued =>
      _scope == null ? const [] : outbox.list(_scope!);

  void _notify() {
    if (_disposed) return;
    if (historyLoaded && _cacheScope != null && _savedRevision != _revision) {
      _savedRevision = _revision;
      unawaited(
        cache?.saveMessages(_cacheScope!, _sessionId, List.of(_messages)),
      );
    }
    if (!_active) return;
    final signature = jsonEncode([
      _revision,
      connected,
      typing,
      historyLoaded,
      foregroundRunId,
      error,
      receiptNotice?.name,
      loadingOlder,
      olderCursor,
      steps,
      approvals,
      pending
          .map((p) => [p.clientMessageId, p.state, p.sequence, p.errorCode])
          .toList(),
    ]);
    if (_lastNotification == signature) return;
    _lastNotification = signature;
    notifyListeners();
  }

  void setActive(bool active) {
    if (_active == active) return;
    _active = active;
    if (active) {
      unawaited(connect());
      _notify();
    } else {
      _receiptTimer?.cancel();
      unawaited(_events?.cancel());
      _events = null;
    }
  }

  Future<void> restoreCached() async {
    final identity = client.pinnedIdentity;
    final origin = client.origin;
    if (cache == null || identity == null || origin == null) return;
    final scope = GatewayConversationCache.scope(identity, origin);
    final data = await cache!.read(scope, 'messages');
    if (_disposed || data == null) return;
    try {
      final rows = (data['messages'] as List)
          .map((m) => GatewayChatMessage.fromJson(m as Map<String, dynamic>))
          .toList();
      _messages.addAll(rows);
      _sessionId = data['session_id'] as String?;
      _scope = client.serviceType == GatewayServiceType.local
          ? GatewayOutbox.localScope(identity)
          : identity.scopeKey(origin);
      _cacheScope = scope;
      historyLoaded = true;
      _revision++;
      _savedRevision = _revision;
      _notify();
    } catch (_) {
      /* A corrupt display cache can be discarded. */
    }
  }

  Future<void> connect() =>
      _connecting ??= _connect().whenComplete(() => _connecting = null);

  Future<void> _connect() async {
    if (!_active || _disposed) return;
    await _events?.cancel();
    _events = null;
    _receiptTimer?.cancel();
    connected = false;
    try {
      await prepareConnection?.call();
      if (_disposed || !_active) return;
      final identity = await client.identify();
      await client.onSessionChanged?.call();
      if (_disposed) return;
      final local = client.serviceType == GatewayServiceType.local;
      if (local) outbox.adoptLocalScope(identity);
      final scope = local
          ? GatewayOutbox.localScope(identity)
          : identity.scopeKey(client.origin!);
      final cacheScope = GatewayConversationCache.scope(
        identity,
        client.origin!,
      );
      if (_scope != scope) {
        receiptNotice = null;
        _latestSubmissionId = null;
        _messages.clear();
        _cursor = null;
        olderCursor = null;
        _sessionId = null;
        historyLoaded = false;
        steps = [];
        approvals = [];
        _revision++;
      }
      _scope = scope;
      _cacheScope = cacheScope;
      connected = true;
      _notify();
      await refreshHistory();
      unawaited(synchronize());
      if (_disposed || !_active) return;
      _events = client.subscribeEvents().listen(
        (event) {
          if (_disposed || !_active) return;
          switch (event.type) {
            case 'ready':
              connected = true;
              error = null;
              final state = event.payload['typing'];
              if (state is Map) typing = state['active'] == true;
              if (state is Map) foregroundRunId = state['run_id'] as String?;
              steps = _maps(event.payload['steps']);
              approvals = _maps(event.payload['approvals']);
              // Reconnect can miss user messages even when there is no outbox event.
              unawaited(synchronize());
              break;
            case 'outbox':
              unawaited(synchronize());
              break;
            case 'typing':
              typing = event.payload['active'] == true;
              final run = event.payload['run_id'] as String?;
              if (typing && run != foregroundRunId) steps = [];
              foregroundRunId = run;
              if (!typing) unawaited(synchronize());
              break;
            case 'steps':
              steps = _maps(event.payload['steps']);
              break;
            case 'approvals':
              approvals = _maps(event.payload['items']);
              break;
          }
          _notify();
        },
        onError: (Object _) {
          connected = false;
          error = tr('连接暂时中断，正在重新连接');
          _notify();
        },
      );
      _receiptTimer = Timer.periodic(const Duration(seconds: 15), (_) {
        // Also reconcile messages submitted from another client without a reply.
        if (!_active) return;
        if (!connected) {
          unawaited(connect());
          return;
        }
        final metadata =
            _lastMetadataRefresh == null ||
            DateTime.now().difference(_lastMetadataRefresh!) >=
                const Duration(minutes: 1);
        if (metadata) _lastMetadataRefresh = DateTime.now();
        unawaited(synchronize(refreshMetadata: metadata));
      });
    } catch (e) {
      connected = false;
      error = tr('暂未连接到 Gateway');
      if (!_disposed &&
          _active &&
          (e is! GatewayException ||
              (e.state == GatewayAccountState.offline ||
                  e.state == GatewayAccountState.notReady ||
                  (e.state == GatewayAccountState.disconnected &&
                      prepareConnection != null)))) {
        _receiptTimer = Timer(const Duration(seconds: 5), () {
          if (!_disposed) unawaited(connect());
        });
      }
    }
    _notify();
  }

  static List<Map<String, dynamic>> _maps(Object? value) =>
      value is List ? value.whereType<Map<String, dynamic>>().toList() : [];

  // Hide transient failures without discarding idempotency or receipt recovery.
  void _hidePreviousFailures() {
    receiptNotice = null;
    error = null;
    for (final item in _queued) {
      if (item.state == 'completed') {
        outbox.remove(_scope!, [item.clientMessageId]);
        continue;
      }
      if (!item.hidden && item.state == 'failed') {
        outbox.put(_scope!, item.copyWith(hidden: true));
      }
    }
    _notify();
  }

  Future<void> synchronize({bool refreshMetadata = false}) {
    _metadataPending = _metadataPending || refreshMetadata;
    if (_disposed || _scope == null) return Future.value();
    _hidePreviousFailures();
    final active = _syncing;
    if (active != null) {
      _syncAgain = true;
      return active;
    }
    final done = Completer<void>();
    _syncing = done.future;
    () async {
      try {
        do {
          _syncAgain = false;
          await refreshHistory();
          if (_metadataPending && !_disposed) {
            _metadataPending = false;
            await _refreshVisibleMetadata();
          }
          if (!_disposed) await _reconcileReceipts();
        } while (_syncAgain && !_disposed);
      } catch (e) {
        connected = false;
        error = tr('消息同步失败，稍后会重试');
      } finally {
        _syncing = null;
        _notify();
        done.complete();
      }
    }();
    return done.future;
  }

  // Notification navigation must not wait for receipt reconciliation or metadata.
  Future<void> refreshHistory() => _historyReading ??= _readHistory()
      .whenComplete(() => _historyReading = null);

  Future<void> _readHistory() async {
    var reset = false;
    while (!_disposed) {
      GatewayMessagePage page;
      try {
        page = await client.readMessages(limit: 100, after: _cursor);
      } on GatewayException catch (e) {
        if (_cursor != null &&
            !reset &&
            (e.httpStatus == 409 || e.code == 'invalid_cursor')) {
          _cursor = null;
          reset = true;
          continue;
        }
        rethrow;
      }
      if (_disposed) return;
      // Cursor invalidation indicates an insertion/reorder in the ordered prefix.
      // Reload the already visible window rather than retaining stale order.
      final replacement = _cursor == null;
      final next = [...page.messages];
      var nextOlder = page.olderCursor;
      if (reset && _sessionId == page.sessionId && _messages.isNotEmpty) {
        final previousFirst = _messages.first.messageId;
        while (nextOlder != null &&
            !next.any((m) => m.messageId == previousFirst)) {
          final older = await client.readMessages(
            limit: 100,
            before: nextOlder,
          );
          next.insertAll(0, older.messages);
          nextOlder = older.olderCursor;
        }
      }
      if (_disposed) return;
      final replacing = replacement || _sessionId != page.sessionId;
      if (replacing) {
        olderCursor = nextOlder;
      }
      _sessionId = page.sessionId;
      final previous = {for (final m in _messages) m.messageId: m};
      final merged = replacing ? <GatewayChatMessage>[] : [..._messages];
      final ids = merged.map((m) => m.messageId).toSet();
      merged.addAll(
        next.where((m) => ids.add(m.messageId)).map((m) {
          final old = previous[m.messageId];
          return old != null && _sameMessage(old, m) ? old : m;
        }),
      );
      if (!listEquals(_messages, merged)) {
        _messages
          ..clear()
          ..addAll(merged);
        _revision++;
      }
      final seen = _messages.map((m) => m.clientMessageId).whereType<String>();
      outbox.remove(_scope!, seen.toList());
      historyLoaded = true;
      _notify();
      final prior = _cursor;
      _cursor = page.resumeCursor;
      if (!page.hasMoreAfter) break;
      if (_cursor == null || _cursor == prior) {
        throw const FormatException('History cursor did not advance');
      }
    }
    error = null;
    historyLoaded = true;
  }

  // Reactions can change without inserting a history row or advancing its cursor.
  Future<void> _refreshVisibleMetadata() async {
    if (_messages.isEmpty) return;
    final updates = <String, GatewayChatMessage>{};
    // Bound reconciliation: loading years of history must not grow idle polling.
    final page = await client.readMessages(limit: 100);
    if (_disposed || page.sessionId != _sessionId) return;
    for (final row in page.messages) {
      updates[row.messageId] = row;
    }
    for (var i = 0; i < _messages.length; i++) {
      final update = updates[_messages[i].messageId];
      if (update != null && !_sameMessage(_messages[i], update)) {
        _messages[i] = update;
        _revision++;
      }
    }
  }

  static bool _sameMessage(GatewayChatMessage a, GatewayChatMessage b) =>
      a.messageId == b.messageId &&
      a.text == b.text &&
      a.role == b.role &&
      a.createdAt == b.createdAt &&
      a.clientMessageId == b.clientMessageId &&
      a.runId == b.runId &&
      a.groupId == b.groupId &&
      jsonEncode(a.quote) == jsonEncode(b.quote) &&
      jsonEncode(a.reactions) == jsonEncode(b.reactions) &&
      jsonEncode(a.attachments.map((v) => v.toJson()).toList()) ==
          jsonEncode(b.attachments.map((v) => v.toJson()).toList());

  Future<bool> toggleReaction(String messageId, String emoji) async {
    try {
      final result = await client.toggleReaction(
        messageId: messageId,
        emoji: emoji,
      );
      if (_disposed) return false;
      final index = _messages.indexWhere((m) => m.messageId == messageId);
      if (index >= 0) {
        _messages[index] = _messages[index].withReactions(
          _maps(result['reactions']),
        );
        _revision++;
      }
      _notify();
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> loadOlder() async {
    final cursor = olderCursor;
    if (_disposed || cursor == null || loadingOlder) return true;
    loadingOlder = true;
    _notify();
    try {
      final page = await client.readMessages(limit: 50, before: cursor);
      if (_disposed) return true;
      final ids = _messages.map((m) => m.messageId).toSet();
      _messages.insertAll(0, page.messages.where((m) => ids.add(m.messageId)));
      _revision++;
      olderCursor = page.olderCursor;
      return true;
    } catch (_) {
      return false;
    } finally {
      loadingOlder = false;
      _notify();
    }
  }

  Future<String?> send(
    String text, {
    List<GatewayAttachment> attachments = const [],
    Map<String, dynamic>? quote,
    bool waitForReceipt = true,
  }) async {
    if (!connected ||
        _scope == null ||
        (text.trim().isEmpty && attachments.isEmpty)) {
      return null;
    }
    _hidePreviousFailures();
    _receiptFinished = false;
    final bytes = List.generate(16, (_) => Random.secure().nextInt(256));
    final id = bytes.map((v) => v.toRadixString(16).padLeft(2, '0')).join();
    _latestSubmissionId = id;
    outbox.put(
      _scope!,
      GatewayPendingMessage(
        clientMessageId: id,
        text: text.trim(),
        createdAtMs: DateTime.now().millisecondsSinceEpoch,
        state: 'sending',
        attachments: attachments,
        quote: quote,
      ),
    );
    _notify();
    if (waitForReceipt) {
      await retry(id);
    } else {
      unawaited(retry(id));
    }
    return id;
  }

  Future<void> retry(String id, {bool synchronizeAfter = true}) async {
    final scope = _scope;
    if (_disposed || scope == null || _sending.contains(id)) return;
    final rows = _queued.where((p) => p.clientMessageId == id);
    if (rows.isEmpty) return;
    final item = rows.first;
    _sending.add(id);
    try {
      GatewaySubmissionReceipt? receipt;
      // Check a lost response before resubmitting with the SAME idempotency key.
      try {
        receipt = await client.readSubmissionReceipt(id);
      } on GatewayException catch (e) {
        if (e.httpStatus != 404) rethrow;
      }
      receipt ??= await client.submitMessage(
        clientMessageId: id,
        text: item.text,
        attachmentIds: item.attachments.map((a) => a.attachmentId).toList(),
        quote: item.quote,
      );
      if (_disposed || _scope != scope) return;
      _applyReceipt(receipt);
      // SSE/history may already have reconciled the row while HTTP was in flight.
      if (_queued.any((p) => p.clientMessageId == id)) {
        outbox.put(
          scope,
          item.copyWith(
            hidden: _queued.firstWhere((p) => p.clientMessageId == id).hidden,
            state: receipt.state,
            sequence: receipt.sequence,
            errorCode: receipt.errorCode,
          ),
        );
      }
      error = null;
      if (synchronizeAfter) await synchronize();
    } catch (e) {
      if (!_disposed &&
          _scope == scope &&
          id == _latestSubmissionId &&
          !_queued.any((p) => p.clientMessageId == id && p.hidden)) {
        receiptNotice = ChatReceiptNotice.fromCode(
          e is GatewayException ? e.code : null,
          unconfirmed:
              e is! GatewayException ||
              e.httpStatus == null ||
              e.httpStatus! >= 500,
        );
      }
      if (!_disposed &&
          _scope == scope &&
          _queued.any((p) => p.clientMessageId == id)) {
        final rejected =
            e is GatewayException &&
            e.httpStatus != null &&
            e.httpStatus! >= 400 &&
            e.httpStatus! < 500;
        outbox.put(
          scope,
          item.copyWith(
            hidden:
                _queued.firstWhere((p) => p.clientMessageId == id).hidden ||
                (_latestSubmissionId != null && id != _latestSubmissionId),
            state: rejected ? 'failed' : 'unconfirmed',
            errorCode: e is GatewayException ? e.code : null,
          ),
        );
        if (!_queued.firstWhere((p) => p.clientMessageId == id).hidden) {
          error = rejected ? tr('发送失败') : tr('发送结果待确认，可以点击消息重试');
        }
      }
    } finally {
      _sending.remove(id);
      _notify();
    }
  }

  void dismissPending(String clientMessageId) {
    if (_disposed || _scope == null || _sending.contains(clientMessageId)) {
      return;
    }
    outbox.remove(_scope!, [clientMessageId]);
    _notify();
  }

  void _applyReceipt(GatewaySubmissionReceipt receipt) {
    // Completion is authoritative even when history omits the original user row.
    // Keeping it optimistic would append an old message after every newer reply.
    if (receipt.state == 'completed' && _scope != null) {
      outbox.remove(_scope!, [receipt.clientMessageId]);
    }
    final terminal =
        receipt.state == 'completed' ||
        receipt.state == 'failed' ||
        receipt.state == 'unconfirmed';
    if (terminal && receipt.runId != null && receipt.runId == foregroundRunId) {
      typing = false;
      foregroundRunId = null;
      steps = [];
      approvals = [];
    }
    if (receipt.clientMessageId != _latestSubmissionId ||
        _receiptFinished ||
        _queued.any(
          (p) => p.clientMessageId == receipt.clientMessageId && p.hidden,
        )) {
      return;
    }
    if (receipt.state == 'failed' ||
        receipt.state == 'unconfirmed' ||
        receipt.errorCode == 'outbox_pending') {
      receiptNotice = ChatReceiptNotice.fromCode(
        receipt.errorCode,
        unconfirmed: receipt.state == 'unconfirmed',
      );
    }
    _receiptFinished =
        receipt.state == 'completed' ||
        receipt.state == 'failed' ||
        receipt.state == 'unconfirmed';
  }

  Future<void> _reconcileReceipts() async {
    // Accepted user messages leave the optimistic journal before CLI finishes.
    // Keep following the latest submission until its terminal receipt arrives.
    final ids = _queued.map((p) => p.clientMessageId).toSet();
    if (!_receiptFinished && _latestSubmissionId != null) {
      ids.add(_latestSubmissionId!);
    }
    for (final id in ids) {
      if (_disposed || _sending.contains(id)) continue;
      final scope = _scope;
      try {
        final receipt = await client.readSubmissionReceipt(id);
        if (_disposed || scope != _scope) return;
        _applyReceipt(receipt);
        final item = _queued.where((p) => p.clientMessageId == id).firstOrNull;
        if (item != null) {
          outbox.put(
            _scope!,
            item.copyWith(
              hidden:
                  item.hidden ||
                  (_latestSubmissionId != null &&
                      id != _latestSubmissionId &&
                      (receipt.state == 'failed' ||
                          receipt.state == 'unconfirmed')),
              state: receipt.state,
              sequence: receipt.sequence,
              errorCode: receipt.errorCode,
            ),
          );
        }
      } on GatewayException catch (e) {
        if (e.httpStatus != 404) rethrow;
        final item = _queued.where((p) => p.clientMessageId == id).firstOrNull;
        if (item != null) {
          if (item.sequence == null &&
              (item.state == 'sending' || item.state == 'unconfirmed')) {
            await retry(id, synchronizeAfter: false);
          }
          // A missing receipt must not turn a terminal rejection back into
          // a retryable send, or erase proof that the server accepted it.
        }
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _receiptTimer?.cancel();
    unawaited(_events?.cancel());
    super.dispose();
  }
}

/// Compatible with the app's existing private session file. Credentials never
/// enter widgets, logs, or build-time defines.
class GatewaySessionStore {
  GatewaySessionStore(this.file);
  final File file;
  Future<void> _writing = Future.value();

  Future<bool> restore(GatewayClient client) async {
    if (!await file.exists()) return false;
    final data = jsonDecode(await file.readAsString()) as Map<String, dynamic>;
    client.selectServer(
      Uri.parse(data['origin'] as String),
      existingSession: GatewayAuthSession.fromJson(data),
      expectedIdentity: data['identity'] is Map<String, dynamic>
          ? GatewayIdentity.fromJson(data['identity'] as Map<String, dynamic>)
          : null,
    );
    return true;
  }

  Future<void> save(GatewayClient client) {
    final session = client.session;
    final origin = client.origin;
    if (session == null || origin == null) return Future.value();
    final identity = client.pinnedIdentity;
    final data = jsonEncode({
      'origin': origin.origin,
      'username': identity?.username ?? 'admin',
      'access_token': session.accessToken,
      'refresh_token': session.refreshToken,
      'token_type': session.tokenType,
      'expires_in': session.expiresIn,
      'refresh_expires_in': session.refreshExpiresIn,
      'device_id': session.deviceId,
      if (identity != null)
        'identity': {
          'instance_id': identity.instanceId,
          'account_id': identity.accountId,
          'username': identity.username,
          'display_name': identity.displayName,
          'avatar_url': identity.avatarUrl,
          'bot': {
            'id': identity.bot.id,
            'display_name': identity.bot.displayName,
            'avatar_url': identity.bot.avatarUrl,
          },
        },
    });
    final write = _writing.catchError((Object _) {}).then((_) async {
      await file.parent.create(recursive: true);
      final temp = File('${file.path}.tmp');
      await temp.writeAsString(data, flush: true);
      await temp.rename(file.path);
    });
    _writing = write;
    return write;
  }
}
