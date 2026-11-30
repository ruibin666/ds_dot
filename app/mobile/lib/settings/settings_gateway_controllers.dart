import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:flutter/foundation.dart';

import '../gateway/gateway_client.dart';
import '../gateway/gateway_exception.dart';

String formatSettingsGatewayError(Object err) {
  if (err is GatewayException) {
    return switch (err.state) {
      GatewayAccountState.disconnected => tr('尚未连接 Gateway，请先在「本地引擎」中启动或连接节点'),
      GatewayAccountState.loginRequired => tr('会话未登录，请返回对话重连后重试'),
      _ => tr("请求失败：{arg0}", [err.code]),
    };
  }
  return err.toString();
}

// ---------------------------------------------------------------------------
// 1. Proactive & Quiet Hours
// ---------------------------------------------------------------------------

class ProactiveConfig {
  const ProactiveConfig({
    required this.enabled,
    required this.maxDailyProactive,
    required this.quietHoursEnabled,
    required this.quietStart,
    required this.quietEnd,
    required this.timeZone,
  });

  final bool enabled;
  final int maxDailyProactive;
  final bool quietHoursEnabled;
  final String quietStart;
  final String quietEnd;
  final String timeZone;

  factory ProactiveConfig.fromJson(Map<String, dynamic> json) {
    final qh = json['quietHours'] is Map
        ? Map<String, dynamic>.from(json['quietHours'] as Map)
        : const <String, dynamic>{};
    return ProactiveConfig(
      enabled: json['enabled'] != false,
      maxDailyProactive: (json['maxDailyProactive'] as num?)?.toInt() ?? 5,
      quietHoursEnabled: qh['enabled'] != false,
      quietStart: qh['start']?.toString() ?? '23:00',
      quietEnd: qh['end']?.toString() ?? '07:00',
      timeZone: qh['timeZone']?.toString() ?? 'Asia/Shanghai',
    );
  }

  Map<String, dynamic> toJson() => {
    'enabled': enabled,
    'maxDailyProactive': maxDailyProactive,
    'quietHours': {
      'enabled': quietHoursEnabled,
      'start': quietStart,
      'end': quietEnd,
      'timeZone': timeZone,
    },
  };

  ProactiveConfig copyWith({
    bool? enabled,
    int? maxDailyProactive,
    bool? quietHoursEnabled,
    String? quietStart,
    String? quietEnd,
    String? timeZone,
  }) => ProactiveConfig(
    enabled: enabled ?? this.enabled,
    maxDailyProactive: maxDailyProactive ?? this.maxDailyProactive,
    quietHoursEnabled: quietHoursEnabled ?? this.quietHoursEnabled,
    quietStart: quietStart ?? this.quietStart,
    quietEnd: quietEnd ?? this.quietEnd,
    timeZone: timeZone ?? this.timeZone,
  );
}

class ProactiveSettingsController extends ChangeNotifier {
  ProactiveSettingsController({required this.readFn, required this.saveFn});

  factory ProactiveSettingsController.forClient(GatewayClient client) =>
      ProactiveSettingsController(
        readFn: client.readProactive,
        saveFn: client.saveProactive,
      );

  final Future<Map<String, dynamic>> Function() readFn;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic>) saveFn;

  ProactiveConfig? _config;
  bool _loading = false;
  bool _saving = false;
  String? _error;

  ProactiveConfig? get config => _config;
  bool get loading => _loading;
  bool get saving => _saving;
  String? get error => _error;

  Future<void> load() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      _config = ProactiveConfig.fromJson(await readFn());
    } catch (err) {
      _error = formatSettingsGatewayError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<bool> update(ProactiveConfig next) async {
    final prev = _config;
    _config = next;
    _saving = true;
    _error = null;
    notifyListeners();
    try {
      _config = ProactiveConfig.fromJson(await saveFn(next.toJson()));
      return true;
    } catch (err) {
      _config = prev;
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _saving = false;
      notifyListeners();
    }
  }
}

// ---------------------------------------------------------------------------
// 2. HITL Approvals
// ---------------------------------------------------------------------------

class ApprovalRecord {
  const ApprovalRecord({
    required this.id,
    required this.toolName,
    required this.summary,
    required this.status,
    this.detail,
    this.createdAt,
    this.decisionNote,
  });

  final String id;
  final String toolName;
  final String summary;
  final String status;
  final String? detail;
  final String? createdAt;
  final String? decisionNote;

  bool get isPending => status == 'pending';

  factory ApprovalRecord.fromJson(Map<String, dynamic> json) => ApprovalRecord(
    id: json['id']?.toString() ?? '',
    toolName:
        json['tool_name']?.toString() ?? json['toolName']?.toString() ?? 'tool',
    summary: json['summary']?.toString() ?? '',
    status: json['status']?.toString() ?? 'pending',
    detail: json['detail']?.toString(),
    createdAt: json['created_at']?.toString(),
    decisionNote: json['decision_note']?.toString(),
  );
}

class ApprovalsSettingsController extends ChangeNotifier {
  ApprovalsSettingsController({required this.readFn, required this.decideFn});

  factory ApprovalsSettingsController.forClient(GatewayClient client) =>
      ApprovalsSettingsController(
        readFn: ({String status = 'all'}) async => {
          'items': await client.readApprovals(status: status),
        },
        decideFn: (id, {required String decision, String? note}) => client
            .decideApproval(approvalId: id, decision: decision, note: note),
      );

  final Future<Map<String, dynamic>> Function({String status}) readFn;
  final Future<Map<String, dynamic>> Function(
    String id, {
    required String decision,
    String? note,
  })
  decideFn;

  List<ApprovalRecord> _items = const [];
  final Set<String> _busy = <String>{};
  bool _loading = false;
  String? _error;
  String _filter = 'all';

  List<ApprovalRecord> get items => _items;
  bool get loading => _loading;
  String? get error => _error;
  String get filter => _filter;
  bool isBusy(String id) => _busy.contains(id);

  int get pendingCount => _items.where((e) => e.isPending).length;

  List<ApprovalRecord> get filteredItems {
    if (_filter == 'pending') return _items.where((e) => e.isPending).toList();
    if (_filter == 'resolved') {
      return _items.where((e) => !e.isPending).toList();
    }
    return _items;
  }

  void setFilter(String value) {
    if (_filter == value) return;
    _filter = value;
    notifyListeners();
  }

  Future<void> load() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      final res = await readFn(status: 'all');
      final raw = res['items'];
      _items = raw is List
          ? raw
                .whereType<Map>()
                .map(
                  (e) => ApprovalRecord.fromJson(Map<String, dynamic>.from(e)),
                )
                .toList()
          : const [];
    } catch (err) {
      _error = formatSettingsGatewayError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<bool> resolve(
    ApprovalRecord item, {
    required bool approve,
    String? note,
  }) async {
    _busy.add(item.id);
    _error = null;
    notifyListeners();
    try {
      await decideFn(
        item.id,
        decision: approve ? 'approved' : 'denied',
        note: note,
      );
      await load();
      return true;
    } catch (err) {
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _busy.remove(item.id);
      notifyListeners();
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Browser & Desktop Control
// ---------------------------------------------------------------------------

class AuthorizedDesktopAppItem {
  const AuthorizedDesktopAppItem({
    required this.id,
    required this.name,
    this.bundleId,
  });

  final String id;
  final String name;
  final String? bundleId;

  factory AuthorizedDesktopAppItem.fromJson(Map<String, dynamic> json) =>
      AuthorizedDesktopAppItem(
        id: json['id']?.toString() ?? '',
        name: json['name']?.toString() ?? '',
        bundleId: json['bundleId']?.toString(),
      );
}

class DesktopControlConfig {
  const DesktopControlConfig({
    required this.computerUseEnabled,
    required this.computerUseSupported,
    required this.browserUseEnabled,
    required this.browserMode,
    required this.browserMaxTabs,
    required this.browserCdpUrl,
    required this.allowAnyApp,
    required this.authorizedApps,
  });

  final bool computerUseEnabled;
  final bool computerUseSupported;
  final bool browserUseEnabled;
  final String browserMode;
  final int browserMaxTabs;
  final String browserCdpUrl;
  final bool allowAnyApp;
  final List<AuthorizedDesktopAppItem> authorizedApps;

  factory DesktopControlConfig.fromJson(Map<String, dynamic> json) {
    final rawApps = json['authorizedApps'];
    return DesktopControlConfig(
      computerUseEnabled: json['computerUseEnabled'] == true,
      computerUseSupported: json['computerUseSupported'] == true,
      browserUseEnabled: json['browserUseEnabled'] != false,
      browserMode: json['browserMode'] == 'cdp' ? 'cdp' : 'headless',
      browserMaxTabs: (json['browserMaxTabs'] as num?)?.toInt() ?? 8,
      browserCdpUrl:
          json['browserCdpUrl']?.toString() ?? 'http://127.0.0.1:9222',
      allowAnyApp: json['allowAnyApp'] == true,
      authorizedApps: rawApps is List
          ? rawApps
                .whereType<Map>()
                .map(
                  (e) => AuthorizedDesktopAppItem.fromJson(
                    Map<String, dynamic>.from(e),
                  ),
                )
                .toList()
          : const [],
    );
  }

  DesktopControlConfig copyWith({
    bool? computerUseEnabled,
    bool? browserUseEnabled,
    String? browserMode,
    int? browserMaxTabs,
    String? browserCdpUrl,
    bool? allowAnyApp,
  }) => DesktopControlConfig(
    computerUseEnabled: computerUseEnabled ?? this.computerUseEnabled,
    computerUseSupported: computerUseSupported,
    browserUseEnabled: browserUseEnabled ?? this.browserUseEnabled,
    browserMode: browserMode ?? this.browserMode,
    browserMaxTabs: browserMaxTabs ?? this.browserMaxTabs,
    browserCdpUrl: browserCdpUrl ?? this.browserCdpUrl,
    allowAnyApp: allowAnyApp ?? this.allowAnyApp,
    authorizedApps: authorizedApps,
  );

  Map<String, dynamic> toPatchJson() => {
    'computerUseEnabled': computerUseEnabled,
    'browserUseEnabled': browserUseEnabled,
    'browserMode': browserMode,
    'browserMaxTabs': browserMaxTabs,
    'browserCdpUrl': browserCdpUrl,
    'allowAnyApp': allowAnyApp,
  };
}

class DesktopControlController extends ChangeNotifier {
  DesktopControlController({
    required this.readFn,
    required this.saveFn,
    required this.revokeAppFn,
  });

  factory DesktopControlController.forClient(GatewayClient client) =>
      DesktopControlController(
        readFn: client.readDesktopControl,
        saveFn: client.saveDesktopControl,
        revokeAppFn: client.revokeDesktopControlApp,
      );

  final Future<Map<String, dynamic>> Function() readFn;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic>) saveFn;
  final Future<Map<String, dynamic>> Function(String appId) revokeAppFn;

  DesktopControlConfig? _config;
  bool _loading = false;
  bool _saving = false;
  String? _error;

  DesktopControlConfig? get config => _config;
  bool get loading => _loading;
  bool get saving => _saving;
  String? get error => _error;

  Future<void> load() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      _config = DesktopControlConfig.fromJson(await readFn());
    } catch (err) {
      _error = formatSettingsGatewayError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<bool> update(DesktopControlConfig next) async {
    final prev = _config;
    _config = next;
    _saving = true;
    _error = null;
    notifyListeners();
    try {
      _config = DesktopControlConfig.fromJson(await saveFn(next.toPatchJson()));
      return true;
    } catch (err) {
      _config = prev;
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _saving = false;
      notifyListeners();
    }
  }

  Future<bool> revokeApp(String appId) async {
    _saving = true;
    _error = null;
    notifyListeners();
    try {
      _config = DesktopControlConfig.fromJson(await revokeAppFn(appId));
      return true;
    } catch (err) {
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _saving = false;
      notifyListeners();
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Connected Device Sessions
// ---------------------------------------------------------------------------

class DeviceSessionItem {
  const DeviceSessionItem({
    required this.deviceId,
    required this.label,
    required this.kind,
    required this.current,
    this.lastSeenAt,
    this.createdAt,
  });

  final String deviceId;
  final String label;
  final String kind;
  final bool current;
  final String? lastSeenAt;
  final String? createdAt;

  factory DeviceSessionItem.fromJson(Map<String, dynamic> json) =>
      DeviceSessionItem(
        deviceId: json['device_id']?.toString() ?? json['id']?.toString() ?? '',
        label:
            json['label']?.toString() ??
            json['device_label']?.toString() ??
            json['name']?.toString() ??
            tr('未命名设备'),
        kind: json['kind']?.toString() ?? 'gateway',
        current: json['current'] == true,
        lastSeenAt: json['last_seen_at']?.toString(),
        createdAt: json['created_at']?.toString(),
      );
}

class DeviceSessionsController extends ChangeNotifier {
  DeviceSessionsController({required this.readFn, required this.revokeFn});

  factory DeviceSessionsController.forClient(GatewayClient client) =>
      DeviceSessionsController(
        readFn: () async {
          final items = await client.listSessions();
          return {'items': items};
        },
        revokeFn: client.revokeSession,
      );

  final Future<Map<String, dynamic>> Function() readFn;
  final Future<void> Function(String deviceId) revokeFn;

  List<DeviceSessionItem> _items = const [];
  final Set<String> _busy = <String>{};
  bool _loading = false;
  String? _error;

  List<DeviceSessionItem> get items => _items;
  bool get loading => _loading;
  String? get error => _error;
  bool isBusy(String id) => _busy.contains(id);

  Future<void> load() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      final res = await readFn();
      final raw = res['items'] ?? res['sessions'];
      _items = raw is List
          ? raw
                .whereType<Map>()
                .map(
                  (e) =>
                      DeviceSessionItem.fromJson(Map<String, dynamic>.from(e)),
                )
                .toList()
          : const [];
    } catch (err) {
      _error = formatSettingsGatewayError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<bool> revoke(String deviceId) async {
    _busy.add(deviceId);
    _error = null;
    notifyListeners();
    try {
      await revokeFn(deviceId);
      await load();
      return true;
    } catch (err) {
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _busy.remove(deviceId);
      notifyListeners();
    }
  }
}

// ---------------------------------------------------------------------------
// 5. DSH Built-in Permission Modes
// ---------------------------------------------------------------------------

enum DshPermissionMode {
  readOnly('read-only', '只读'),
  defaultMode('workspace-write', '默认'),
  auto('auto', '自动'),
  fullAccess('danger-full-access', '完全权限');

  const DshPermissionMode(this.id, this._label);
  final String id;
  final String _label;
  String get label => tr(_label);

  static DshPermissionMode fromId(String? raw) {
    for (final item in DshPermissionMode.values) {
      if (item.id == raw) return item;
    }
    return DshPermissionMode.defaultMode;
  }
}

class PermissionModeController extends ChangeNotifier {
  PermissionModeController({required this.readFn, required this.saveFn});

  factory PermissionModeController.forClient(GatewayClient client) =>
      PermissionModeController(
        readFn: client.readPermissionMode,
        saveFn: client.savePermissionMode,
      );

  final Future<Map<String, dynamic>> Function() readFn;
  final Future<Map<String, dynamic>> Function(String mode) saveFn;

  DshPermissionMode _mode = DshPermissionMode.defaultMode;
  bool _loaded = false;
  bool get loaded => _loaded;
  bool _loading = false;
  bool _saving = false;
  String? _error;

  DshPermissionMode get mode => _mode;
  bool get loading => _loading;
  bool get saving => _saving;
  String? get error => _error;

  Future<void> load() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      final res = await readFn();
      _mode = DshPermissionMode.fromId(res['mode']?.toString());
      _loaded = true;
    } catch (err) {
      _error = formatSettingsGatewayError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<bool> select(DshPermissionMode next) async {
    if (_loading || _saving) return false;
    if (_mode == next) return true;
    final prev = _mode;
    _mode = next;
    _saving = true;
    _error = null;
    notifyListeners();
    try {
      final res = await saveFn(next.id);
      _mode = DshPermissionMode.fromId(res['mode']?.toString());
      return true;
    } catch (err) {
      _mode = prev;
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _saving = false;
      notifyListeners();
    }
  }
}

// ---------------------------------------------------------------------------
// 6. Account Avatar & Global User Memory
// ---------------------------------------------------------------------------

class AccountUserProfileData {
  const AccountUserProfileData({this.avatarUrl, this.userMemoryCount = 0});

  final String? avatarUrl;
  final int userMemoryCount;

  factory AccountUserProfileData.fromJson(Map<String, dynamic> json) =>
      AccountUserProfileData(
        avatarUrl: json['avatarUrl'] as String?,
        userMemoryCount: (json['userMemoryCount'] as num?)?.toInt() ?? 0,
      );
}

class UserMemoryCard {
  const UserMemoryCard({
    required this.id,
    required this.title,
    required this.text,
    this.topics = const [],
  });

  final String id;
  final String title;
  final String text;
  final List<String> topics;

  factory UserMemoryCard.fromJson(Map<String, dynamic> json) => UserMemoryCard(
    id: json['id']?.toString() ?? '',
    title: json['title']?.toString() ?? '',
    text: json['text']?.toString() ?? '',
    topics: (json['topics'] as List<dynamic>? ?? const [])
        .map((e) => e.toString())
        .toList(),
  );
}

class AccountProfileController extends ChangeNotifier {
  AccountProfileController({
    required this.readProfileFn,
    required this.saveProfileFn,
    required this.readMemoryFn,
    required this.addMemoryFn,
    required this.deleteMemoryFn,
  });

  factory AccountProfileController.forClient(GatewayClient client) =>
      AccountProfileController(
        readProfileFn: client.readAccountUserProfile,
        saveProfileFn: client.saveAccountUserProfile,
        readMemoryFn: client.readAccountMemory,
        addMemoryFn: (text) => client.addAccountMemory(text: text),
        deleteMemoryFn: client.deleteAccountMemory,
      );

  final Future<Map<String, dynamic>> Function() readProfileFn;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic> patch)
  saveProfileFn;
  final Future<Map<String, dynamic>> Function() readMemoryFn;
  final Future<Map<String, dynamic>> Function(String text) addMemoryFn;
  final Future<Map<String, dynamic>> Function(String id) deleteMemoryFn;

  AccountUserProfileData? _profile;
  List<UserMemoryCard> _memories = const [];
  bool _loading = false;
  bool _saving = false;
  String? _error;

  AccountUserProfileData? get profile => _profile;
  List<UserMemoryCard> get memories => _memories;
  bool get loading => _loading;
  bool get saving => _saving;
  String? get error => _error;

  Future<void> load() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      _profile = AccountUserProfileData.fromJson(await readProfileFn());
    } catch (err) {
      _error = formatSettingsGatewayError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<bool> savePatch(Map<String, dynamic> patch) async {
    _saving = true;
    _error = null;
    notifyListeners();
    try {
      _profile = AccountUserProfileData.fromJson(await saveProfileFn(patch));
      return true;
    } catch (err) {
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _saving = false;
      notifyListeners();
    }
  }

  void _applyMemories(Map<String, dynamic> json) {
    final raw = json['items'];
    _memories = raw is List
        ? raw
              .whereType<Map>()
              .map((e) => UserMemoryCard.fromJson(Map<String, dynamic>.from(e)))
              .toList()
        : const [];
    if (_profile != null) {
      _profile = AccountUserProfileData(
        avatarUrl: _profile!.avatarUrl,
        userMemoryCount: _memories.length,
      );
    }
  }

  Future<void> loadMemories() async {
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      _applyMemories(await readMemoryFn());
    } catch (err) {
      _error = formatSettingsGatewayError(err);
    } finally {
      _loading = false;
      notifyListeners();
    }
  }

  Future<bool> addMemory(String text) async {
    _saving = true;
    _error = null;
    notifyListeners();
    try {
      _applyMemories(await addMemoryFn(text));
      return true;
    } catch (err) {
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _saving = false;
      notifyListeners();
    }
  }

  Future<bool> deleteMemory(String id) async {
    _saving = true;
    _error = null;
    notifyListeners();
    try {
      _applyMemories(await deleteMemoryFn(id));
      return false == _error?.isNotEmpty;
    } catch (err) {
      _error = formatSettingsGatewayError(err);
      return false;
    } finally {
      _saving = false;
      notifyListeners();
    }
  }
}
