import 'dart:async';

import 'package:flutter/foundation.dart';

import '../gateway/gateway_client.dart';
import '../gateway/gateway_exception.dart';
import 'search_models.dart';

/// Shared search state for future entry points. No widgets or navigation.
class UnifiedSearchController extends ChangeNotifier {
  UnifiedSearchController(this.client);
  final GatewayClient client;
  final List<SearchHit> _items = [];
  List<SearchHit> get items => List.unmodifiable(_items);
  String query = '';
  SearchScope scope = SearchScope.all;
  int total = 0;
  String? _cursor;
  bool get hasMore => _cursor != null;
  bool loading = false;
  Object? error;
  Timer? _debounce;
  int _generation = 0;
  bool _disposed = false;

  void search(String text, {SearchScope scope = SearchScope.all}) {
    _debounce?.cancel();
    _generation++;
    query = text.trim();
    this.scope = scope;
    _items.clear();
    total = 0;
    _cursor = null;
    error = null;
    loading = query.isNotEmpty;
    notifyListeners();
    if (query.isEmpty) return;
    _debounce = Timer(
      const Duration(milliseconds: 300),
      () => unawaited(_fetch()),
    );
  }

  Future<void> refresh() async {
    _debounce?.cancel();
    _generation++;
    _items.clear();
    _cursor = null;
    total = 0;
    error = null;
    if (query.isEmpty) {
      loading = false;
      notifyListeners();
      return;
    }
    await _fetch();
  }

  Future<void> loadMore() async {
    if (loading || !hasMore) return;
    await _fetch(cursor: _cursor);
  }

  Future<void> _fetch({String? cursor}) async {
    final generation = _generation;
    final identity = client.pinnedIdentity;
    final origin = client.origin;
    loading = true;
    error = null;
    notifyListeners();
    try {
      final page = await client.search(query, scope: scope, cursor: cursor);
      if (_disposed || generation != _generation) return;
      if (client.origin != origin ||
          (identity != null &&
              !(client.pinnedIdentity?.matchesExpected(identity) ?? false))) {
        _items.clear();
        _cursor = null;
        total = 0;
        return;
      }
      if (cursor == null) _items.clear();
      _items.addAll(page.items);
      total = page.total;
      _cursor = page.nextCursor;
    } catch (e) {
      if (!_disposed && generation == _generation) {
        if (e is GatewayException && e.code == 'search_cursor_expired') {
          _items.clear();
          _cursor = null;
          total = 0;
        }
        error = e;
      }
    } finally {
      if (!_disposed && generation == _generation) {
        loading = false;
        notifyListeners();
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    _debounce?.cancel();
    super.dispose();
  }
}
