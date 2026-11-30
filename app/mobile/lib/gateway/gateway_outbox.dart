import 'dart:convert';
import 'dart:io';

import 'gateway_models.dart';

/// Atomic private Outbox journal aligned with `app/electron/src/main/outbox.ts`.
/// Scoped by `(origin, instanceId, accountId, botId)` so switching endpoints
/// never leaks pending sends across accounts or instances.
class GatewayOutbox {
  GatewayOutbox({this.filePath});

  final String? filePath;
  List<_OutboxRow>? _rows;

  List<_OutboxRow> _loadAll() {
    if (_rows != null) return _rows!;
    final path = filePath;
    if (path == null) {
      _rows = [];
      return _rows!;
    }
    final file = File(path);
    if (!file.existsSync()) {
      _rows = [];
      return _rows!;
    }
    final decoded = jsonDecode(file.readAsStringSync());
    if (decoded is! List) {
      throw const FormatException('Invalid outbox file format');
    }
    _rows = decoded
        .whereType<Map<String, dynamic>>()
        .map(
          (row) => _OutboxRow(
            scope: row['scope'] as String,
            item: GatewayPendingMessage.fromJson(
              row['item'] as Map<String, dynamic>,
            ),
          ),
        )
        .toList();
    return _rows!;
  }

  List<GatewayPendingMessage> list(String scope) {
    final matching =
        _loadAll()
            .where((row) => row.scope == scope)
            .map((row) => row.item)
            .toList()
          ..sort((a, b) {
            final ts = a.createdAtMs.compareTo(b.createdAtMs);
            if (ts != 0) return ts;
            if (a.sequence != null && b.sequence != null) {
              return a.sequence!.compareTo(b.sequence!);
            }
            return 0;
          });
    return matching;
  }

  static String localScope(GatewayIdentity identity) =>
      'local|${identity.instanceId}|${identity.accountId}|${identity.bot.id}';

  // Only called after identifying the embedded Gateway, never for remote nodes.
  void adoptLocalScope(GatewayIdentity identity) {
    final target = localScope(identity);
    final suffix =
        '|${identity.instanceId}|${identity.accountId}|${identity.bot.id}';
    final rows = _loadAll();
    var changed = false;
    final migrated = <_OutboxRow>[];
    for (final row in rows) {
      final endpoint = row.scope.split('|').first;
      final host = Uri.tryParse(endpoint)?.host;
      final local =
          row.scope.endsWith(suffix) &&
          (host == '127.0.0.1' || host == 'localhost' || host == '::1');
      changed = changed || local;
      final next = local ? _OutboxRow(scope: target, item: row.item) : row;
      if (!migrated.any(
        (r) =>
            r.scope == next.scope &&
            r.item.clientMessageId == next.item.clientMessageId,
      )) {
        migrated.add(next);
      }
    }
    if (changed) _save(migrated);
  }

  void put(String scope, GatewayPendingMessage item) {
    final rows = [..._loadAll()];
    final index = rows.indexWhere(
      (r) => r.scope == scope && r.item.clientMessageId == item.clientMessageId,
    );
    final next = _OutboxRow(scope: scope, item: item);
    if (index < 0) {
      rows.add(next);
    } else {
      if (jsonEncode(rows[index].item.toJson()) == jsonEncode(item.toJson())) {
        return;
      }
      rows[index] = next;
    }
    _save(rows);
  }

  void remove(String scope, List<String> clientMessageIds) {
    final rows = _loadAll();
    final idSet = clientMessageIds.toSet();
    final filtered = rows
        .where(
          (r) => r.scope != scope || !idSet.contains(r.item.clientMessageId),
        )
        .toList();
    if (filtered.length == rows.length) return;
    _save(filtered);
  }

  void _save(List<_OutboxRow> rows) {
    final path = filePath;
    if (path != null) {
      final file = File(path);
      file.parent.createSync(recursive: true);
      final temp = File('$path.tmp');
      final encoded = jsonEncode(
        rows.map((r) => {'scope': r.scope, 'item': r.item.toJson()}).toList(),
      );
      temp.writeAsStringSync(encoded, flush: true);
      temp.renameSync(path);
    }
    _rows = rows;
  }
}

class _OutboxRow {
  const _OutboxRow({required this.scope, required this.item});

  final String scope;
  final GatewayPendingMessage item;
}
