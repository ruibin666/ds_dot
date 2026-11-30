import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:flutter/foundation.dart';

import '../gateway/gateway_client.dart';
import '../gateway/gateway_exception.dart';
import 'plugin_models.dart';

/// Minimal API contract used by [PluginManagerController], making it easy to
/// test without a live HTTP server.
abstract class PluginApi {
  Future<Map<String, dynamic>> readPlugins();
  Future<Map<String, dynamic>> updatePlugin(
    String pluginId, {
    bool? installed,
    bool? enabled,
    Map<String, String>? config,
  });
  Future<Map<String, dynamic>> verifyPlugin(String pluginId);
  Future<Map<String, dynamic>> startPluginOAuth(String pluginId);
}

class GatewayPluginApi implements PluginApi {
  GatewayPluginApi(this.client);
  final GatewayClient client;

  @override
  Future<Map<String, dynamic>> readPlugins() => client.readPlugins();

  @override
  Future<Map<String, dynamic>> updatePlugin(
    String pluginId, {
    bool? installed,
    bool? enabled,
    Map<String, String>? config,
  }) => client.updatePlugin(
    pluginId,
    installed: installed,
    enabled: enabled,
    config: config,
  );

  @override
  Future<Map<String, dynamic>> verifyPlugin(String pluginId) =>
      client.verifyPlugin(pluginId);

  @override
  Future<Map<String, dynamic>> startPluginOAuth(String pluginId) =>
      client.startPluginOAuth(pluginId);
}

class PluginManagerController extends ChangeNotifier {
  PluginManagerController({required this.api});

  factory PluginManagerController.forClient(GatewayClient client) =>
      PluginManagerController(api: GatewayPluginApi(client));

  final PluginApi api;

  List<PluginItem> _items = const [];
  final Set<String> _busyIds = <String>{};
  bool _loading = false;
  String? _error;
  String _selectedGroup = '全部';
  String _query = '';

  void search(String value) {
    _query = value.trim().toLowerCase();
    notifyListeners();
  }

  List<PluginItem> get items => _items;
  bool get loading => _loading;
  String? get error => _error;
  String get selectedGroup => _selectedGroup;

  bool isBusy(String pluginId) => _busyIds.contains(pluginId);

  int get enabledCount => _items.where((e) => e.installed && e.enabled).length;
  int get totalCount => _items.length;

  List<String> get groups {
    final preferredOrder = ['内置能力', '常用工具', '运行时扩展'];
    final present = _items
        .where((e) => e.group != '内置能力')
        .map((e) => e.group)
        .toSet();
    final ordered = <String>['全部'];
    for (final g in preferredOrder) {
      if (present.remove(g)) ordered.add(g);
    }
    ordered.addAll(present);
    return ordered;
  }

  List<PluginItem> get filteredItems {
    return _items
        .where(
          (e) =>
              e.group != '内置能力' &&
              (_selectedGroup == '全部' || e.group == _selectedGroup) &&
              ('${e.name} ${e.summary}'.toLowerCase().contains(_query)),
        )
        .toList();
  }

  void selectGroup(String group) {
    if (_selectedGroup == group) return;
    _selectedGroup = group;
    notifyListeners();
  }

  Future<void> load() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      final json = await api.readPlugins();
      final rawItems = json['items'];
      if (rawItems is List) {
        _items = rawItems
            .whereType<Map>()
            .map((e) => PluginItem.fromJson(Map<String, dynamic>.from(e)))
            .toList();
      } else {
        _items = const [];
      }
      if (_selectedGroup != '全部' && !groups.contains(_selectedGroup)) {
        _selectedGroup = '全部';
      }
    } catch (err) {
      _error = _formatError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<PluginItem?> setEnabled(PluginItem item, bool enabled) async {
    return _mutate(
      item,
      optimistic: item.copyWith(
        installed: enabled ? true : item.installed,
        enabled: enabled,
      ),
      request: () => api.updatePlugin(
        item.id,
        installed: enabled ? true : null,
        enabled: enabled,
      ),
    );
  }

  Future<PluginItem?> setInstalled(PluginItem item, bool installed) async {
    return _mutate(
      item,
      optimistic: item.copyWith(installed: installed, enabled: installed),
      request: () =>
          api.updatePlugin(item.id, installed: installed, enabled: installed),
    );
  }

  Future<PluginItem?> saveConfig(
    PluginItem item,
    Map<String, String> config,
  ) async {
    return _mutate(
      item,
      optimistic: item.copyWith(installed: true, config: config),
      request: () => api.updatePlugin(item.id, installed: true, config: config),
    );
  }

  Future<PluginVerifyResult> verify(PluginItem item) async {
    _busyIds.add(item.id);
    _error = null;
    notifyListeners();
    try {
      final res = await api.verifyPlugin(item.id);
      final ok = res['ok'] == true;
      final message =
          res['message']?.toString() ?? (ok ? tr('验证通过') : tr('验证失败'));
      PluginItem? updated;
      if (res['item'] is Map) {
        updated = PluginItem.fromJson(
          Map<String, dynamic>.from(res['item'] as Map),
        );
        _replaceItem(updated);
      }
      return PluginVerifyResult(ok: ok, message: message, item: updated);
    } catch (err) {
      return PluginVerifyResult(ok: false, message: _formatError(err));
    } finally {
      _busyIds.remove(item.id);
      notifyListeners();
    }
  }

  Future<String> startOAuth(PluginItem item) async {
    _busyIds.add(item.id);
    _error = null;
    notifyListeners();
    try {
      final res = await api.startPluginOAuth(item.id);
      final url = res['authorizationUrl']?.toString() ?? '';
      if (url.isEmpty) {
        throw StateError(tr('Gateway 未返回授权链接'));
      }
      return url;
    } finally {
      _busyIds.remove(item.id);
      notifyListeners();
    }
  }

  Future<PluginItem?> _mutate(
    PluginItem item, {
    required PluginItem optimistic,
    required Future<Map<String, dynamic>> Function() request,
  }) async {
    final previous = _items.firstWhere((e) => e.id == item.id);
    _busyIds.add(item.id);
    _error = null;
    _replaceItem(optimistic);
    notifyListeners();
    try {
      final res = await request();
      final raw = res['item'];
      if (raw is Map) {
        final updated = PluginItem.fromJson(Map<String, dynamic>.from(raw));
        _replaceItem(updated);
        return updated;
      }
      return optimistic;
    } catch (err) {
      _replaceItem(previous);
      _error = _formatError(err);
      return null;
    } finally {
      _busyIds.remove(item.id);
      notifyListeners();
    }
  }

  void _replaceItem(PluginItem updated) {
    _items = [
      for (final current in _items)
        if (current.id == updated.id) updated else current,
    ];
  }

  String _formatError(Object err) {
    if (err is GatewayException) {
      return switch (err.state) {
        GatewayAccountState.disconnected => tr(
          '尚未连接 Gateway，请先在「设置」中启动本机引擎或连接节点',
        ),
        GatewayAccountState.loginRequired => tr('Gateway 会话未登录，请返回对话重连后重试'),
        _ => tr("请求失败：{arg0}", [err.code]),
      };
    }
    return err.toString();
  }
}
