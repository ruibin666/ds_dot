import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:ui' show FrameTiming;

import 'package:flutter/services.dart';
import 'package:flutter/foundation.dart' show listEquals;
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:scroll_to_index/scroll_to_index.dart';

import '../settings/ui/settings_list.dart';
import '../search/search_dialog.dart';
import '../search/search_models.dart';
import '../plugins/plugins_page.dart';
import '../settings/pages/account_page.dart';
import '../settings/pages/system_page.dart';
import '../settings/pages/appearance_page.dart';
import '../settings/pages/background_optimization_page.dart';
import '../settings/pages/model_permission_page.dart';
import '../settings/pages/model_service_page.dart';
import '../settings/pages/notifications_page.dart';
import '../settings/pages/runtime_environment_page.dart';
import '../settings/pages/system_permissions_page.dart';
import '../library/library_page.dart';
import '../xfce_desktop/cloud_computer_page.dart';
import '../xfce_desktop/desktop_viewport_controller.dart';
import '../notices/chat_notice.dart';
import '../notices/notification_task_page.dart';
import '../notices/chat_toast.dart';
import '../gateway/gateway.dart';
import '../gateway/gateway_messaging.dart';
import '../gateway/gateway_cache.dart';
import 'chat_theme.dart';
import 'chat_motion.dart';
import 'widgets/typing_indicator.dart';
import 'bot_profile_page.dart';
import 'message_reveal_queue.dart';
import 'widgets/message_actions.dart';
import 'widgets/harness_status_bar.dart';
import 'widgets/app_bottom_nav.dart';
import 'widgets/chat_bubble.dart';
import 'widgets/chat_composer.dart';
import 'widgets/phosphor_icon.dart';
import 'widgets/bot_header.dart';
import 'widgets/chat_edge_fade.dart';

class ChatPage extends StatefulWidget {
  const ChatPage({
    super.key,
    this.settingsBuilder,
    this.settingsWithClientBuilder,
    this.pluginsBuilder,
    this.localAutoConnect,
    this.client,
    this.storageDirectory,
  });
  final GatewayClient? client;
  final Directory? storageDirectory;
  final WidgetBuilder? settingsBuilder;
  final Widget Function(BuildContext context, GatewayClient client)?
  settingsWithClientBuilder;
  final Widget Function(BuildContext context, GatewayClient client)?
  pluginsBuilder;
  final Future<bool> Function(GatewayClient client)? localAutoConnect;

  /// Interleaves older failed outbox entries before newer server messages so a
  /// failed send never stays glued below subsequent successful replies.
  static List<GatewayChatMessage> mergeMessagesWithPending(
    List<GatewayChatMessage> messages,
    List<GatewayPendingMessage> pending,
  ) {
    final rows = <GatewayChatMessage>[
      ...messages.where(
        (m) => m.text.trim().isNotEmpty || m.attachments.isNotEmpty,
      ),
    ];
    for (final item in pending) {
      final bubble = GatewayChatMessage(
        messageId: 'pending-${item.clientMessageId}',
        clientMessageId: item.clientMessageId,
        role: 'user',
        text: item.text,
        attachments: item.attachments,
        quote: item.quote,
      );
      if (item.state == 'failed') {
        final insertAt = rows.indexWhere((m) {
          final ts = m.createdAt == null
              ? null
              : DateTime.tryParse(m.createdAt!)?.millisecondsSinceEpoch;
          return ts != null && ts > item.createdAtMs;
        });
        if (insertAt >= 0) {
          rows.insert(insertAt, bubble);
          continue;
        }
      }
      rows.add(bubble);
    }
    return rows;
  }

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> with WidgetsBindingObserver {
  late final AutoScrollController _scroll = AutoScrollController(
    viewportBoundaryGetter: () =>
        Rect.fromLTRB(0, _headerInset, 0, _footerInset),
  );
  double _headerInset = 120;
  double _footerInset = 90;
  bool _userScrolling = false;
  bool _jumpingToQuote = false;
  bool _scrollingToLatest = false;
  Future<void>? _historyLoading;
  final _botHeaderKey = GlobalKey();
  late final _client = widget.client ?? GatewayClient();
  final _reveal = MessageRevealQueue();
  final _composerFocus = FocusNode();
  final _messageKeys = <String, GlobalKey>{};
  final _locallySent = <String>{};
  Map<String, dynamic>? _quote;
  double _composerExtras = 0;
  String? _presentationScope;
  String? _highlighted;
  Timer? _highlightTimer;
  GatewayMessaging? _messaging;
  GatewaySessionStore? _store;
  GatewayConversationCache? _cache;
  DateTime? _profileRefreshedAt;
  String? _profileScope;
  String? _avatarSource;
  bool _foreground = true;
  AppTab _tab = AppTab.chat;
  Uint8List? _avatar;
  String _botName = '';
  bool _away = false;
  static const _notificationChannel = MethodChannel(
    'dev.personalagent/notification_navigation',
  );
  Map<String, dynamic>? _pendingNotification;
  bool _routingNotification = false;
  final _notificationWatch = Stopwatch();
  final _frameSamples = <FrameTiming>[];
  bool _searchOpen = false;
  bool _locatingSearchResult = false;

  bool _initialized = false;
  int _count = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _scroll.addListener(_onScroll);
    _reveal.addListener(_onPresentationChanged);
    if (const bool.fromEnvironment('CHAT_PERF')) {
      WidgetsBinding.instance.addTimingsCallback(_sampleFrames);
    }
    _notificationChannel.setMethodCallHandler((call) async {
      if (call.method == 'available') await _receiveNotification();
    });
    unawaited(_receiveNotification());
    unawaited(_initialize());
  }

  Future<void> _openSearch() async {
    if (_searchOpen) return;
    _searchOpen = true;
    final origin = _client.origin;
    final identity = _client.pinnedIdentity;
    try {
      final target = await showSearchDialog(context, _client);
      if (!mounted || target == null) return;
      if (origin != _client.origin ||
          (identity != null &&
              !(_client.pinnedIdentity?.matchesExpected(identity) ?? false))) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(tr('服务已切换，请重新搜索'))));
        return;
      }
      switch (target) {
        case MessageSearchTarget():
          if (target.botId != _client.pinnedIdentity?.bot.id) return;
          _locatingSearchResult = true;
          setState(() {
            _setTab(AppTab.chat);
            _away = true;
          });
          _messaging?.setActive(true);
          await _messaging?.synchronize();
          if (!mounted) return;
          await _locateMessage(
            messageId: target.messageId,
            groupId: target.groupId,
          );
        case FileSearchTarget():
          if (target.botId != _client.pinnedIdentity?.bot.id) return;
          await Navigator.of(context).push<void>(
            MaterialPageRoute(
              builder: (_) =>
                  LibraryPreviewPage(file: target.file, client: _client),
            ),
          );
        case SettingSearchTarget():
          final page = switch (target.settingId) {
            'system' => SystemPage(client: _client),
            'account' => AccountPage(client: _client),
            'account.memory' => AccountPage(
              client: _client,
              initialSection: 'memory',
            ),
            'plugins' => PluginsPage(client: _client),
            'model_service' => ModelServicePage(client: _client),
            'runtime' ||
            'runtime.desktop' => RuntimeEnvironmentPage(client: _client),
            'model_permission' => ModelPermissionPage(client: _client),
            'notifications' => NotificationsPage(client: _client),
            'system_permissions' => const SystemPermissionsPage(),
            'background' => const BackgroundOptimizationPage(),
            'appearance' => const AppearancePage(),
            _ => null,
          };
          if (page != null) {
            await Navigator.of(context)
                .push<void>(MaterialPageRoute(builder: (_) => page));
          }
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(tr('搜索结果暂时无法打开，请重试'))));
      }
    } finally {
      _searchOpen = false;
      _locatingSearchResult = false;
      if (mounted && _pendingNotification != null) {
        unawaited(_routeNotification());
      }
    }
  }

  void _sampleFrames(List<FrameTiming> frames) {
    _frameSamples.addAll(frames);
    if (_frameSamples.length < 120) return;
    final build =
        _frameSamples.map((f) => f.buildDuration.inMicroseconds / 1000).toList()
          ..sort();
    final raster =
        _frameSamples
            .map((f) => f.rasterDuration.inMicroseconds / 1000)
            .toList()
          ..sort();
    final index = (build.length * .95).floor().clamp(0, build.length - 1);
    debugPrint(
      '[chat-perf] frames=${build.length} build-p95-ms=${build[index].toStringAsFixed(2)} raster-p95-ms=${raster[index].toStringAsFixed(2)}',
    );
    _frameSamples.clear();
  }

  Future<void> _receiveNotification() async {
    try {
      final raw = await _notificationChannel.invokeMethod<String>('consume');
      if (raw == null || !mounted) return;
      _notificationWatch
        ..reset()
        ..start();
      _pendingNotification = jsonDecode(raw) as Map<String, dynamic>;
      Navigator.of(context).popUntil((route) => route.isFirst);
      setState(() {
        _setTab(AppTab.chat);
        _away = true;
      });
      _messaging?.setActive(true);
      unawaited(_routeNotification());
    } on MissingPluginException {
      // Desktop previews do not have Android notification intents.
    }
  }

  Future<void> _routeNotification() async {
    if (!mounted ||
        _routingNotification ||
        _locatingSearchResult ||
        _pendingNotification == null ||
        _messaging?.connected != true) {
      return;
    }
    setState(() => _routingNotification = true);
    final target = _pendingNotification!;
    _pendingNotification = null;
    try {
      final identity = _client.pinnedIdentity;
      if (_client.serviceType != GatewayServiceType.local ||
          target['bot_id'] != identity?.bot.id) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(tr('此通知属于其他助手或本机服务，请先切换到对应服务'))));
        return;
      }
      final alreadyLoaded = _messaging!.messages.any(
        (m) =>
            m.messageId == target['message_id'] ||
            (target['group_id'] != null && m.groupId == target['group_id']),
      );
      if (!alreadyLoaded) await _messaging!.refreshHistory();
      if (!mounted || _pendingNotification != null) return;
      if (target['kind'] == 'task') {
        final group = await Navigator.of(context).push<String>(
          MaterialPageRoute(
            builder: (_) => NotificationTaskPage(
              client: _client,
              taskId: target['task_id'] as String,
            ),
          ),
        );
        if (group != null && mounted && _pendingNotification == null) {
          await _locateMessage(groupId: group);
        }
      } else {
        await _locateMessage(
          messageId: target['message_id'] as String?,
          groupId: target['group_id'] as String?,
        );
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(tr('通知内容暂时无法打开')),
            action: SnackBarAction(
              label: tr('重试'),
              onPressed: () {
                _pendingNotification = target;
                unawaited(_routeNotification());
              },
            ),
          ),
        );
      }
    } finally {
      if (const bool.fromEnvironment('CHAT_PERF')) {
        debugPrint(
          '[chat-perf] notification-route-ms=${_notificationWatch.elapsedMilliseconds}',
        );
      }
      if (mounted) setState(() => _routingNotification = false);
      if (_pendingNotification != null && mounted) {
        unawaited(_routeNotification());
      }
    }
  }

  Future<void> _locateMessage({String? messageId, String? groupId}) async {
    while (mounted && _pendingNotification == null) {
      final matches = _messaging!.messages.where(
        (m) =>
            (messageId != null &&
                messageId.isNotEmpty &&
                m.messageId == messageId) ||
            (groupId != null && groupId.isNotEmpty && m.groupId == groupId),
      );
      if (matches.isNotEmpty) {
        await _jumpToMessage(matches.first.messageId);
        return;
      }
      final cursor = _messaging!.olderCursor;
      if (cursor == null) break;
      await _loadOlder(preserve: false);
      if (_messaging!.olderCursor == cursor) break;
    }
    if (mounted && _pendingNotification == null) {
      showChatToast(context, ChatLocalNotice.messageUnavailable);
    }
  }

  Future<void> _initialize() async {
    try {
      final dir =
          widget.storageDirectory ?? await getApplicationSupportDirectory();
      if (!mounted) return;
      _store = GatewaySessionStore(File('${dir.path}/gateway-session.json'));
      _cache = GatewayConversationCache(
        Directory('${dir.path}/conversation-cache'),
      );
      _client.onSessionChanged = () => _store!.save(_client);
      _messaging = GatewayMessaging(
        client: _client,
        prepareConnection: () async {
          await widget.localAutoConnect?.call(_client);
        },
        outbox: GatewayOutbox(filePath: '${dir.path}/pending-sends.json'),
        cache: _cache,
      );
      _messaging!.addListener(_onMessages);
      var restored = false;
      try {
        restored = await _store!.restore(_client);
      } catch (_) {}
      if (restored) {
        await _messaging!.restoreCached();
        await _restoreProfile();
      }
      if (!mounted) return;
      if (mounted) setState(() => _initialized = true);
      if (widget.localAutoConnect != null || restored) {
        await _connect();
      }
    } catch (_) {
      // Connection configuration is intentionally outside this first UI pass.
    } finally {
      if (mounted) {
        setState(() {
          _initialized = true;
        });
      }
    }
  }

  Future<void> _restoreProfile() async {
    final identity = _client.pinnedIdentity;
    final origin = _client.origin;
    if (identity == null || origin == null) return;
    final scope = GatewayConversationCache.scope(identity, origin);
    final data = await _cache?.read(scope, 'profile');
    final bytes = await _cache?.readAvatar(scope);
    if (!mounted) return;
    setState(() {
      _profileScope = scope;
      _botName = data?['name'] as String? ?? identity.bot.displayName;
      _avatar = bytes;
    });
  }

  Future<void> _connect() async {
    await _messaging?.connect();
    final identity = _client.pinnedIdentity;
    if (!mounted || identity == null || _messaging?.connected != true) return;
    await _store?.save(_client);
    if (!mounted) return;
    final scope = GatewayConversationCache.scope(identity, _client.origin!);
    if (_profileScope != scope) {
      _profileRefreshedAt = null;
      await _restoreProfile();
    }
    if (_profileRefreshedAt != null &&
        _avatarSource == identity.bot.avatarUrl &&
        DateTime.now().difference(_profileRefreshedAt!) <
            const Duration(minutes: 5)) {
      return;
    }
    _profileRefreshedAt = DateTime.now();
    _avatarSource = identity.bot.avatarUrl;
    try {
      final profile = await _client.readProfile();
      final bytes = await _client.downloadBotAvatar(identity.bot.id);
      if (!mounted || _profileScope != scope) return;
      final name = profile['name'] as String? ?? identity.bot.displayName;
      if (name != _botName || (bytes != null && !listEquals(bytes, _avatar))) {
        setState(() {
          _botName = name;
          if (bytes != null) _avatar = bytes;
        });
      }
      unawaited(_cache?.saveProfile(scope, _botName, _avatar));
    } catch (_) {
      _profileRefreshedAt = null;
    }
  }

  void _setTab(AppTab tab) {
    _tab = tab;
    _setComposerEnabled(tab == AppTab.chat);
  }

  void _setComposerEnabled(bool enabled) {
    if (!enabled && _composerFocus.hasFocus) {
      _composerFocus.unfocus();
      FocusManager.instance.primaryFocus?.unfocus();
      unawaited(SystemChannels.textInput.invokeMethod<void>('TextInput.hide'));
    }
    _composerFocus.canRequestFocus = enabled;
  }

  Future<String> _readComputerState() async {
    final controller = DesktopViewportController();
    try {
      await controller.connectDesktopControls();
      return switch (controller.desktopState) {
        'running' => tr('运行中'),
        'paused' || 'stopped' => tr('已暂停'),
        'unavailable' => tr('未安装'),
        _ => tr('未连接'),
      };
    } finally {
      controller.dispose();
    }
  }

  Future<void> _openBotMenu() async {
    _setComposerEnabled(false);
    try {
      final box = _botHeaderKey.currentContext!.findRenderObject() as RenderBox;
      final top = box.localToGlobal(Offset.zero).dy + box.size.height + 8;
      final colors = ChatPalette.of(context);
      final computerState = _readComputerState();
      final selected = await showGeneralDialog<String>(
        context: context,
        barrierDismissible: true,
        barrierLabel: tr('关闭 Bot 菜单'),
        barrierColor: const Color(0x52000000),
        transitionDuration: const Duration(milliseconds: 320),
        transitionBuilder: chatTransition,
        pageBuilder: (dialog, _, _) => Align(
          alignment: Alignment.topCenter,
          child: Padding(
            padding: EdgeInsets.only(top: top, left: 16, right: 16),
            child: Material(
              color: colors.input,
              elevation: 16,
              shadowColor: const Color(0x66000000),
              borderRadius: BorderRadius.circular(16),
              clipBehavior: Clip.antiAlias,
              child: SizedBox(
                width: 280,
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      SettingsRow(
                        icon: 'pencil-simple',
                        label: tr("{arg0}的资料", [_botName]),
                        showChevron: false,
                        onTap: () => Navigator.of(dialog).pop('edit'),
                      ),
                      FutureBuilder<String>(
                        future: computerState,
                        builder: (context, snapshot) => SettingsRow(
                          icon: 'monitor',
                          label: tr("{arg0}的电脑", [_botName]),
                          value: snapshot.data ?? '…',
                          showChevron: false,
                          onTap: () => Navigator.of(dialog).pop('computer'),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      if (!mounted) return;
      if (selected == 'edit') {
        await _openProfile();
      } else if (selected == 'computer') {
        await Navigator.of(context).push<void>(
          MaterialPageRoute(builder: (_) => const CloudComputerPage()),
        );
      }
    } finally {
      if (mounted) _setComposerEnabled(_tab == AppTab.chat);
    }
  }

  Future<void> _openProfile() async {
    FocusScope.of(context).unfocus();
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => BotProfilePage(
          client: _client,
          name: _botName,
          avatar: _avatar,
          onChanged: (name, avatar) {
            if (mounted) {
              setState(() {
                _botName = name;
                _avatar = avatar;
              });
              final identity = _client.pinnedIdentity;
              if (identity != null && _client.origin != null) {
                unawaited(
                  _cache?.saveProfile(
                    GatewayConversationCache.scope(identity, _client.origin!),
                    name,
                    avatar,
                  ),
                );
              }
            }
          },
        ),
      ),
    );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final active = state == AppLifecycleState.resumed;
    _messaging?.setActive(active && _tab == AppTab.chat);
    if (mounted) setState(() => _foreground = active);
    if (active && _initialized && _client.session != null) {
      unawaited(_connect());
    }
  }

  @override
  void didChangeMetrics() {
    if (_tab == AppTab.chat && !_away) _jumpToLatest();
  }

  void _onMessages() {
    if (!mounted) return;
    final service = _messaging;
    final scope =
        '${_client.pinnedIdentity?.scopeKey(_client.origin!)}|${service?.sessionId}';
    if (scope != _presentationScope && service?.historyLoaded == true) {
      _reveal.reset();
      _presentationScope = scope;
    }
    _reveal.update(
      service?.messages ?? [],
      historyLoaded: service?.historyLoaded ?? false,
    );
    _onPresentationChanged();
    unawaited(_routeNotification());
  }

  void _onPresentationChanged() {
    if (!mounted || _tab != AppTab.chat) return;
    final count =
        (_messaging?.messages.where(_reveal.isVisible).length ?? 0) +
        (_messaging?.pending.length ?? 0) +
        (_messaging?.typing == true ? 1 : 0);
    final scroll =
        !_routingNotification &&
        !_locatingSearchResult &&
        _pendingNotification == null &&
        _historyLoading == null &&
        count > _count &&
        (!_away || _count == 0);
    _count = count;
    setState(() {});
    if (scroll) _jumpToLatest();
  }

  String _rowId(GatewayChatMessage m) => m.clientMessageId ?? m.messageId;
  GlobalKey _rowKey(GatewayChatMessage m) =>
      _messageKeys.putIfAbsent(_rowId(m), () => GlobalKey());

  Future<void> _loadOlder({bool preserve = true}) {
    return _historyLoading ??= _loadOlderOnce(preserve)
        .whenComplete(() => _historyLoading = null);
  }

  Future<void> _loadOlderOnce(bool preserve) async {
    final service = _messaging;
    if (service == null || service.olderCursor == null) return;
    // Older rows append at the far end of a reversed list. The viewport's
    // bottom-relative offset stays fixed without measuring or scrolling rows.
    final loaded = await service.loadOlder();
    if (!loaded && mounted) {
      showChatToast(context, ChatLocalNotice.historyFailed);
    }
  }

  Future<void> _jumpToMessage(String id) async {
    if (id.isEmpty || _messaging == null || _jumpingToQuote) return;
    _jumpingToQuote = true;
    FocusScope.of(context).unfocus();
    try {
      while (mounted &&
          !_messaging!.messages.any((m) => m.messageId == id) &&
          _messaging!.olderCursor != null) {
        final before = _messaging!.olderCursor;
        await _loadOlder(preserve: false);
        if (_messaging!.olderCursor == before) break;
      }
      if (!mounted) return;
      _reveal.revealNow(id);
      setState(() {});
      await WidgetsBinding.instance.endOfFrame;
      if (!mounted || !_scroll.hasClients) return;
      final rows = ChatPage.mergeMessagesWithPending(
        _messaging!.messages.where(_reveal.isVisible).toList(),
        _messaging!.pending,
      );
      final index = rows.indexWhere((m) => m.messageId == id);
      if (index < 0) {
        showChatToast(context, ChatLocalNotice.messageUnavailable);
        return;
      }
      if (_routingNotification && index == rows.length - 1) {
        _scroll.jumpTo(0);
      } else {
        await _scroll.scrollToIndex(
          rows.length - index - 1 + (_messaging?.typing == true ? 1 : 0),
          preferPosition: AutoScrollPosition.middle,
          duration: MediaQuery.disableAnimationsOf(context)
              ? Duration.zero
              : const Duration(milliseconds: 260),
        );
      }
      if (!mounted) return;
      _highlightTimer?.cancel();
      setState(() => _highlighted = id);
      _highlightTimer = Timer(const Duration(milliseconds: 1500), () {
        if (mounted) setState(() => _highlighted = null);
      });
    } finally {
      _jumpingToQuote = false;
    }
  }

  Future<void> _messageActions(
    GatewayChatMessage message,
    Offset anchor,
  ) async {
    final action = await showMessageActions(
      context,
      anchor,
      remote: !message.messageId.startsWith('pending-'),
    );
    if (!mounted || action == null) return;
    if (action == 'copy') {
      await Clipboard.setData(
        ClipboardData(
          text: message.text.isNotEmpty
              ? message.text
              : message.attachments.map((a) => a.name).join('\n'),
        ),
      );
    } else if (action == 'quote') {
      setState(
        () => _quote = {
          'message_id': message.messageId,
          'role': message.role,
          'text': message.text.isNotEmpty
              ? message.text
              : message.attachments.map((a) => a.name).join('、'),
          'author': message.role == 'user' ? tr('我') : _botName,
        },
      );
      _composerFocus.requestFocus();
    } else if (action.startsWith('emoji:')) {
      await _react(message.messageId, action.substring(6));
    }
  }

  Future<void> _react(String messageId, String emoji) async {
    final ok = await _messaging?.toggleReaction(messageId, emoji);
    if (ok == false && mounted) {
      showChatToast(context, ChatLocalNotice.reactionFailed);
    }
  }

  void _onScroll() {
    if (!_scroll.hasClients) return;
    final away = _scroll.position.extentBefore > 100;
    if (away != _away) setState(() => _away = away);
    if (_userScrolling &&
        !_jumpingToQuote &&
        !_scrollingToLatest &&
        _historyLoading == null &&
        _scroll.position.extentAfter < 100 &&
        _messaging?.olderCursor != null) {
      unawaited(_loadOlder());
    }
  }

  void _jumpToLatest() {
    if (_jumpingToQuote ||
        _scrollingToLatest ||
        _routingNotification ||
        _locatingSearchResult ||
        _pendingNotification != null) {
      return;
    }
    _scrollingToLatest = true;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      try {
        if (!mounted ||
            !_scroll.hasClients ||
            _scroll.offset == 0 ||
            _routingNotification ||
            _locatingSearchResult ||
            _pendingNotification != null) {
          return;
        }
        await _scroll.animateTo(
          0,
          duration: MediaQuery.disableAnimationsOf(context)
              ? Duration.zero
              : const Duration(milliseconds: 320),
          curve: chatSpringCurve,
        );
      } finally {
        _scrollingToLatest = false;
      }
    });
  }

  Future<bool> _send(
    String text,
    List<GatewayAttachment> files,
    Map<String, dynamic>? quote,
  ) async {
    try {
      final id = await _messaging?.send(
        text,
        attachments: files,
        quote: quote,
        waitForReceipt: false,
      );
      if (id == null) return false;
      _locallySent.add(id);
      _jumpToLatest();
      return true;
    } catch (_) {
      return false;
    }
  }

  @override
  void dispose() {
    _notificationChannel.setMethodCallHandler(null);
    WidgetsBinding.instance.removeObserver(this);
    _messaging?.removeListener(_onMessages);
    _messaging?.dispose();
    _client.close(force: true);
    _scroll.dispose();
    if (const bool.fromEnvironment('CHAT_PERF')) {
      WidgetsBinding.instance.removeTimingsCallback(_sampleFrames);
    }
    _reveal.dispose();
    _composerFocus.dispose();
    _highlightTimer?.cancel();
    super.dispose();
  }

  double _rowFooter(GatewayChatMessage row, GatewayChatMessage? next) {
    final sameNext =
        next != null && (next.role == 'user') == (row.role == 'user');
    if (row.reactions.isNotEmpty) return sameNext ? 8 : 16;
    return row.role == 'user' && !sameNext ? 18 : 0;
  }

  String? _delivery(GatewayChatMessage row, GatewayPendingMessage? pending) {
    if (pending != null) {
      return switch (pending.state) {
        'sending' => tr('发送中…'),
        'unconfirmed' => tr('发送结果待确认 · 重试'),
        'failed' => tr('处理失败'),
        _ => tr('已发送'),
      };
    }
    return _locallySent.contains(row.clientMessageId) ? tr('已发送') : null;
  }

  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    final service = _messaging;
    final messages = (service?.messages ?? <GatewayChatMessage>[])
        .where(_reveal.isVisible)
        .toList();
    final pending = service?.pending ?? const <GatewayPendingMessage>[];
    final rows = ChatPage.mergeMessagesWithPending(messages, pending);
    final pendingById = {for (final p in pending) p.clientMessageId: p};
    final showTyping = service?.typing == true;
    final waiting =
        service?.typing == true ||
        _routingNotification ||
        _pendingNotification != null;
    final rowIndices = <String, int>{
      for (var i = 0; i < rows.length; i++)
        _rowId(rows[i]): rows.length - i - 1 + (showTyping ? 1 : 0),
      if (showTyping) 'typing-bubble': 0,
    };
    final padding = MediaQuery.viewPaddingOf(context);
    final keyboard = MediaQuery.viewInsetsOf(context).bottom;
    final bottomSafe = padding.bottom;
    final navigationHeight = AppBottomNav.height + bottomSafe;
    final footerBottom = math.max(keyboard, navigationHeight);
    final headerHeight = padding.top + BotHeader.height + 22;
    final receiptNotice = service?.receiptNotice;
    const controlsHeight = 32.0;
    final footerHeight =
        ChatComposer.baseHeight +
        _composerExtras +
        (_quote != null ? 38 : 0) +
        controlsHeight;
    // The final message footer lives inside the control lane, not above it.
    final trailingFooter = !showTyping && rows.isNotEmpty
        ? _rowFooter(rows.last, null)
        : 0.0;

    _headerInset = headerHeight + 8;
    _footerInset = footerHeight + 8;
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: colors.dark
          ? SystemUiOverlayStyle.light
          : SystemUiOverlayStyle.dark,
      child: Scaffold(
        // The system navigation remains at the physical bottom, under the IME.
        // Only the conversation viewport and composer follow keyboard insets.
        resizeToAvoidBottomInset: false,
        backgroundColor: colors.page,
        body: Stack(
          children: [
            Positioned.fill(
              child: Visibility(
                visible: _tab == AppTab.chat,
                maintainState: true,
                child: TickerMode(
                  enabled: _tab == AppTab.chat && _foreground,
                  child: Stack(
                    children: [
                      Positioned.fill(
                        key: const ValueKey('thread'),
                        bottom: footerBottom,
                        child: GestureDetector(
                          onTap: () => FocusScope.of(context).unfocus(),
                          child: NotificationListener<ScrollNotification>(
                            onNotification: (notification) {
                              if (notification is ScrollStartNotification &&
                                  notification.dragDetails != null) {
                                _userScrolling = true;
                              }
                              if (notification is ScrollUpdateNotification ||
                                  notification is OverscrollNotification) {
                                _onScroll();
                              }
                              if (notification is ScrollEndNotification) {
                                _userScrolling = false;
                              }
                              return false;
                            },
                            child: Align(
                              alignment: Alignment.topCenter,
                              // Keep short conversations at the top; reverse order still
                              // anchors long conversations and pagination at the latest row.
                              child: ListView.builder(
                                controller: _scroll,
                                reverse: true,
                                shrinkWrap: true,
                                physics: const BouncingScrollPhysics(
                                  parent: AlwaysScrollableScrollPhysics(),
                                ),
                                findChildIndexCallback: (key) =>
                                    key is ValueKey<String>
                                    ? rowIndices[key.value]
                                    : null,
                                keyboardDismissBehavior:
                                    ScrollViewKeyboardDismissBehavior.onDrag,
                                padding: EdgeInsets.fromLTRB(
                                  16,
                                  headerHeight + 12,
                                  16,
                                  footerHeight - trailingFooter,
                                ),
                                itemCount:
                                    rows.length + 1 + (showTyping ? 1 : 0),
                                itemBuilder: (context, listIndex) {
                                  final index =
                                      rows.length +
                                      (showTyping ? 1 : 0) -
                                      listIndex;
                                  if (index == 0) {
                                    return const SizedBox.shrink();
                                  }
                                  if (index == rows.length + 1) {
                                    return AutoScrollTag(
                                      key: const ValueKey('typing-bubble'),
                                      controller: _scroll,
                                      index: listIndex,
                                      child: const Padding(
                                        padding: EdgeInsets.only(top: 8),
                                        child: TypingIndicator(),
                                      ),
                                    );
                                  }
                                  final row = rows[index - 1];
                                  return AutoScrollTag(
                                    key: ValueKey(_rowId(row)),
                                    controller: _scroll,
                                    index: listIndex,
                                    child: Padding(
                                      key: _rowKey(row),
                                      padding: EdgeInsets.only(
                                        top: index == 1
                                            ? 0
                                            : (((rows[index - 2].role ==
                                                                  'user') ==
                                                              (row.role ==
                                                                  'user')
                                                          ? 8.0
                                                          : 24.0) -
                                                      _rowFooter(
                                                        rows[index - 2],
                                                        row,
                                                      ))
                                                  .clamp(0.0, 24.0),
                                      ),
                                      child: ChatBubble(
                                        message: row,
                                        client: _client,
                                        footerSpace: _rowFooter(
                                          row,
                                          index < rows.length
                                              ? rows[index]
                                              : null,
                                        ),
                                        showDelivery:
                                            index == rows.length ||
                                            rows[index].role != row.role,
                                        animate:
                                            row.messageId.startsWith(
                                              'pending-',
                                            ) ||
                                            _reveal.animated.remove(
                                              row.messageId,
                                            ),
                                        highlighted:
                                            _highlighted == row.messageId,
                                        delivery: _delivery(
                                          row,
                                          pendingById[row.clientMessageId],
                                        ),
                                        onRetry: switch (pendingById[row
                                                .clientMessageId]
                                            ?.state) {
                                          'unconfirmed' => () => unawaited(
                                            service!.retry(
                                              row.clientMessageId!,
                                            ),
                                          ),
                                          _ => null,
                                        },
                                        onLongPress: (anchor) => unawaited(
                                          _messageActions(row, anchor),
                                        ),
                                        onReact: (emoji) => unawaited(
                                          _react(row.messageId, emoji),
                                        ),
                                        onJump: (id) =>
                                            unawaited(_jumpToMessage(id)),
                                      ),
                                    ),
                                  );
                                },
                              ),
                            ),
                          ),
                        ),
                      ),
                      if (service?.historyLoaded != true && rows.isEmpty)
                        Positioned(
                          top: headerHeight + 24,
                          left: 24,
                          right: 24,
                          child: const Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              ChatSkeleton(width: 230, height: 18),
                              SizedBox(height: 12),
                              ChatSkeleton(width: 180, height: 18),
                              SizedBox(height: 12),
                              ChatSkeleton(width: 210, height: 18),
                            ],
                          ),
                        ),
                      // Both edges are opacity overlays; the thread continues underneath.
                      Positioned(
                        key: const ValueKey('top-fade'),
                        top: 0,
                        left: 0,
                        right: 0,
                        child: ChatEdgeFade(
                          isTop: true,
                          height: headerHeight + 30,
                        ),
                      ),
                      Positioned(
                        key: const ValueKey('bot-header'),
                        top: padding.top + 4,
                        left: 0,
                        right: 0,
                        child: BotHeader(
                          key: _botHeaderKey,
                          onAvatarTap: () => unawaited(_openBotMenu()),
                          name: _botName,
                          avatar: _avatar,
                          onSearch: () => unawaited(_openSearch()),
                          label: HarnessStatusBar(
                            name: _botName,
                            active: service?.typing ?? false,
                            steps: service?.steps ?? [],
                            waitingApproval: false,
                          ),
                        ),
                      ),
                      if (service?.loadingOlder == true)
                        Positioned(
                          key: const ValueKey('older-history-control'),
                          top: padding.top + BotHeader.height - 2,
                          left: 0,
                          right: 0,
                          child: Center(
                            child: const ChatSkeleton(width: 120, height: 14),
                          ),
                        ),
                      Positioned(
                        key: const ValueKey('bottom-fade'),
                        bottom: footerBottom,
                        left: 0,
                        right: 0,
                        child: ChatEdgeFade(
                          isTop: false,
                          height: footerHeight + 8,
                        ),
                      ),
                      Positioned(
                        key: const ValueKey('composer-layer'),
                        bottom: footerBottom,
                        left: 0,
                        right: 0,
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            SizedBox(
                              key: const ValueKey('receipt-lane'),
                              height: controlsHeight,
                              child: Stack(
                                alignment: Alignment.center,
                                children: [
                                  if (waiting && !showTyping)
                                    const Align(
                                      alignment: Alignment.centerLeft,
                                      child: Padding(
                                        padding: EdgeInsets.only(left: 24),
                                        child: ChatSkeleton(),
                                      ),
                                    ),
                                  if (!waiting && receiptNotice != null)
                                    Positioned.fill(
                                      left: _away ? 80 : 20,
                                      right: _away ? 80 : 20,
                                      child: Align(
                                        alignment: Alignment.center,
                                        child: Text(
                                          receiptNotice.text,
                                          textAlign: TextAlign.center,
                                          key: const ValueKey('receipt-notice'),
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: 11,
                                            color: colors.muted,
                                          ),
                                        ),
                                      ),
                                    ),
                                  if (_away)
                                    Align(
                                      alignment: receiptNotice == null
                                          ? Alignment.center
                                          : Alignment.centerRight,
                                      child: Padding(
                                        padding: EdgeInsets.only(
                                          right: receiptNotice == null ? 0 : 20,
                                        ),
                                        child: Material(
                                          key: const ValueKey(
                                            'scroll-to-bottom',
                                          ),
                                          color: colors.assistant,
                                          elevation: 2,
                                          shadowColor: colors.shadow,
                                          borderRadius: BorderRadius.circular(
                                            30,
                                          ),
                                          child: InkWell(
                                            onTap: _jumpToLatest,
                                            borderRadius: BorderRadius.circular(
                                              30,
                                            ),
                                            child: Semantics(
                                              button: true,
                                              label: showTyping
                                                  ? tr('对方正在输入，点按返回最新消息')
                                                  : tr('回到最新消息'),
                                              child: SizedBox(
                                                width: 48,
                                                height: 28,
                                                child: Center(
                                                  child: showTyping
                                                      ? const TypingDots()
                                                      : const PhosphorIcon(
                                                          'caret-down',
                                                          size: 17,
                                                        ),
                                                ),
                                              ),
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                            ChatComposer(
                              key: const ValueKey('composer'),
                              connected: service?.connected == true,
                              client: _client,
                              focusNode: _composerFocus,
                              quote: _quote,
                              onClearQuote: () => setState(() => _quote = null),
                              onJumpQuote: (id) =>
                                  unawaited(_jumpToMessage(id)),
                              onExtrasChanged: (height) {
                                if (mounted) {
                                  setState(() => _composerExtras = height);
                                }
                              },
                              botName: _botName,
                              onSend: _send,
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            if (_tab == AppTab.library)
              Positioned.fill(
                bottom: footerBottom,
                child: LibraryPage(client: _client),
              ),
            if (_tab == AppTab.settings &&
                (widget.settingsWithClientBuilder != null ||
                    widget.settingsBuilder != null))
              Positioned.fill(
                bottom: AppBottomNav.height + bottomSafe,
                child: widget.settingsWithClientBuilder != null
                    ? widget.settingsWithClientBuilder!(context, _client)
                    : widget.settingsBuilder!(context),
              ),
            Positioned(
              key: const ValueKey('system-navigation'),
              bottom: 0,
              left: 0,
              right: 0,
              child: ExcludeSemantics(
                excluding: keyboard > 0,
                child: IgnorePointer(
                  ignoring: keyboard > 0,
                  child: ColoredBox(
                    color: colors.page,
                    child: Padding(
                      padding: EdgeInsets.only(bottom: bottomSafe),
                      child: AppBottomNav(
                        selected: _tab,
                        onSelect: (tab) {
                          if (tab == _tab) return;
                          final prev = _tab;
                          setState(() => _setTab(tab));
                          _messaging?.setActive(
                            tab == AppTab.chat && _foreground,
                          );
                          if (tab == AppTab.chat &&
                              prev == AppTab.settings &&
                              widget.localAutoConnect != null) {
                            unawaited(() async {
                              if (await widget.localAutoConnect!(_client)) {
                                await _connect();
                              }
                            }());
                          }
                        },
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
