import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../runtime/runtime_controller.dart';

enum DeepSeekAccountPhase { unknown, signedOut, signingIn, signedIn }

enum DeepSeekSignInStage { preparing, waitingBrowser, finishing }

enum DeepSeekBrowserHint { none, notOpened, returned }

class DeepSeekProfile {
  const DeepSeekProfile({this.id, this.name, this.contact, this.avatarUrl});

  final String? id;
  final String? name;
  final String? contact;
  final String? avatarUrl;

  String get displayName {
    final n = name?.trim() ?? '';
    if (n.isNotEmpty) return n;
    final c = contact?.trim() ?? '';
    return c.isNotEmpty ? c : tr('DeepSeek 账号');
  }

  factory DeepSeekProfile.fromJson(Map<String, dynamic> json) =>
      DeepSeekProfile(
        id: json['id'] as String?,
        name: json['name'] as String?,
        contact: json['contact'] as String?,
        avatarUrl: json['avatarUrl'] as String?,
      );
}

class DeepSeekWallet {
  const DeepSeekWallet({required this.currency, required this.balance});

  final String currency;
  final String balance;

  String get formatted {
    final symbol = switch (currency) {
      'CNY' => '¥',
      'USD' => r'$',
      _ => '$currency ',
    };
    final numVal = double.tryParse(balance);
    if (numVal == null) return '$symbol$balance';
    return '$symbol${numVal.toStringAsFixed(2)}';
  }

  factory DeepSeekWallet.fromJson(Map<String, dynamic> json) => DeepSeekWallet(
    currency: json['currency'] as String? ?? 'CNY',
    balance: json['balance'] as String? ?? '0.00',
  );
}

class DeepSeekBalance {
  const DeepSeekBalance({this.recharge = const [], this.bonus = const []});

  final List<DeepSeekWallet> recharge;
  final List<DeepSeekWallet> bonus;

  factory DeepSeekBalance.fromJson(Map<String, dynamic> json) {
    List<DeepSeekWallet> parse(Object? list) =>
        (list as List<dynamic>? ?? const [])
            .whereType<Map<String, dynamic>>()
            .map(DeepSeekWallet.fromJson)
            .toList();
    return DeepSeekBalance(
      recharge: parse(json['recharge']),
      bonus: parse(json['bonus']),
    );
  }
}

class DeepSeekAccountState {
  const DeepSeekAccountState({
    this.phase = DeepSeekAccountPhase.unknown,
    this.stage,
    this.active = false,
    this.activeModel = 'deepseek-flash',
    this.attemptId,
    this.authorizeUrl,
    this.browserHint = DeepSeekBrowserHint.none,
    this.usageUrl,
    this.topUpUrl,
    this.profile,
    this.balance,
    this.errorText,
    this.engineConnected = false,
  });

  final DeepSeekAccountPhase phase;
  final DeepSeekSignInStage? stage;
  final bool active;
  final String activeModel;
  final String? attemptId;
  final String? authorizeUrl;
  final DeepSeekBrowserHint browserHint;
  final String? usageUrl;
  final String? topUpUrl;
  final DeepSeekProfile? profile;
  final DeepSeekBalance? balance;
  final String? errorText;
  final bool engineConnected;

  bool get signedIn => phase == DeepSeekAccountPhase.signedIn;
  bool get signingIn => phase == DeepSeekAccountPhase.signingIn;

  DeepSeekAccountState copyWith({
    DeepSeekAccountPhase? phase,
    DeepSeekSignInStage? stage,
    bool? active,
    String? activeModel,
    String? attemptId,
    String? authorizeUrl,
    DeepSeekBrowserHint? browserHint,
    String? usageUrl,
    String? topUpUrl,
    DeepSeekProfile? profile,
    DeepSeekBalance? balance,
    String? errorText,
    bool? engineConnected,
    bool clearAttempt = false,
    bool clearProfile = false,
    bool clearError = false,
  }) => DeepSeekAccountState(
    phase: phase ?? this.phase,
    stage: clearAttempt ? stage : (stage ?? this.stage),
    active: active ?? this.active,
    activeModel: activeModel ?? this.activeModel,
    attemptId: clearAttempt ? attemptId : (attemptId ?? this.attemptId),
    authorizeUrl: clearAttempt
        ? authorizeUrl
        : (authorizeUrl ?? this.authorizeUrl),
    browserHint: clearAttempt
        ? (browserHint ?? DeepSeekBrowserHint.none)
        : (browserHint ?? this.browserHint),
    usageUrl: usageUrl ?? this.usageUrl,
    topUpUrl: topUpUrl ?? this.topUpUrl,
    profile: clearProfile ? profile : (profile ?? this.profile),
    balance: clearProfile ? balance : (balance ?? this.balance),
    errorText: clearError ? errorText : (errorText ?? this.errorText),
    engineConnected: engineConnected ?? this.engineConnected,
  );
}

/// Manages DeepSeek official website OAuth PKCE sign-in via the local Gateway.
/// Tokens never leave the local Gateway / `.credentials.yaml`.
class DeepSeekAccountController extends ChangeNotifier {
  DeepSeekAccountController({RuntimeController? runtime})
    : _runtime = runtime ?? RuntimeController();

  final RuntimeController _runtime;
  DeepSeekAccountState _state = const DeepSeekAccountState();
  Timer? _pollTimer;
  Timer? _returnGraceTimer;
  String? _openedUrl;
  bool _disposed = false;

  DeepSeekAccountState get state => _state;

  void _emit(DeepSeekAccountState next) {
    if (_disposed) return;
    _state = next;
    notifyListeners();
  }

  Future<LocalGatewayDiscovery?> _discover() async {
    final discovery = await _runtime.readLocalDiscovery();
    if (discovery == null) return null;
    final live = await _runtime.probeHealth(discovery.origin.toString());
    return live ? discovery : null;
  }

  Future<Map<String, dynamic>> _requestJson(
    LocalGatewayDiscovery discovery,
    String method,
    String path, {
    Map<String, dynamic>? body,
  }) async {
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 15);
    try {
      final uri = discovery.origin.replace(path: path);
      final req = await client.openUrl(method, uri);
      req.headers.set(
        HttpHeaders.authorizationHeader,
        'Bearer ${discovery.localToken}',
      );
      if (body != null) {
        req.headers.contentType = ContentType.json;
        req.write(jsonEncode(body));
      }
      final res = await req.close();
      final text = await res.transform(utf8.decoder).join();
      final decoded = text.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(text) as Map<String, dynamic>;
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final code =
            (decoded['error'] as Map<String, dynamic>?)?['code'] ??
            'http_${res.statusCode}';
        throw HttpException('$code', uri: uri);
      }
      return decoded;
    } finally {
      client.close(force: true);
    }
  }

  Future<void> refresh() async {
    final discovery = await _discover();
    if (discovery == null) {
      _stopPolling();
      _emit(
        _state.copyWith(
          phase: DeepSeekAccountPhase.unknown,
          engineConnected: false,
        ),
      );
      return;
    }
    try {
      final view = await _requestJson(
        discovery,
        'GET',
        '/api/v1/account/deepseek',
      );
      _applyView(view, discovery);
    } catch (e) {
      _emit(
        _state.copyWith(
          engineConnected: true,
          errorText: tr("读取 DeepSeek 账号状态失败：{arg0}", [e]),
        ),
      );
    }
  }

  Future<void> startSignIn() async {
    if (_state.signingIn) {
      await reopenBrowser();
      return;
    }
    _emit(
      _state.copyWith(
        phase: DeepSeekAccountPhase.signingIn,
        stage: DeepSeekSignInStage.preparing,
        clearAttempt: true,
        clearError: true,
      ),
    );

    final discovery = await _discover();
    if (discovery == null) {
      _emit(
        _state.copyWith(
          phase: DeepSeekAccountPhase.signedOut,
          engineConnected: false,
          clearAttempt: true,
          errorText: tr('请先启动本地引擎后再使用 DeepSeek 官网授权登录'),
        ),
      );
      return;
    }

    try {
      final view = await _requestJson(
        discovery,
        'POST',
        '/api/v1/account/deepseek/start',
        body: {
          'callbackOrigin': discovery.origin.toString(),
          'client': {
            'version': '1.0.0',
            'locale': AppLocale.code,
            'timezoneOffsetSeconds': DateTime.now().timeZoneOffset.inSeconds,
          },
        },
      );
      _openedUrl = null;
      _applyView(view, discovery);
    } catch (e) {
      _emit(
        _state.copyWith(
          phase: DeepSeekAccountPhase.signedOut,
          clearAttempt: true,
          errorText: tr("发起 DeepSeek 授权失败：{arg0}", [e]),
        ),
      );
    }
  }

  Future<void> reopenBrowser() async {
    final raw = _state.authorizeUrl;
    if (raw == null || raw.isEmpty) return;
    final uri = Uri.tryParse(raw);
    if (uri == null) return;
    _openedUrl = raw;
    final opened = await _runtime.openBrowser(uri);
    _emit(
      _state.copyWith(
        browserHint: opened
            ? DeepSeekBrowserHint.none
            : DeepSeekBrowserHint.notOpened,
      ),
    );
  }

  Future<void> openLink(String? rawUrl) async {
    if (rawUrl == null || rawUrl.isEmpty) return;
    final uri = Uri.tryParse(rawUrl);
    if (uri == null) return;
    await _runtime.openBrowser(uri);
  }

  /// Call when app resumes from background while waiting for the browser OAuth tab.
  void noteAppResumed() {
    if (!_state.signingIn ||
        _state.stage != DeepSeekSignInStage.waitingBrowser ||
        _openedUrl == null) {
      return;
    }
    unawaited(refresh());
    _returnGraceTimer?.cancel();
    _returnGraceTimer = Timer(const Duration(milliseconds: 1500), () {
      if (!_disposed &&
          _state.signingIn &&
          _state.stage == DeepSeekSignInStage.waitingBrowser) {
        _emit(_state.copyWith(browserHint: DeepSeekBrowserHint.returned));
      }
    });
  }

  Future<void> cancelSignIn() async {
    _stopPolling();
    final discovery = await _discover();
    if (discovery != null) {
      try {
        final view = await _requestJson(
          discovery,
          'POST',
          '/api/v1/account/deepseek/cancel',
          body: {'attemptId': _state.attemptId},
        );
        _applyView(view, discovery);
        return;
      } catch (_) {}
    }
    _emit(
      _state.copyWith(
        phase: DeepSeekAccountPhase.signedOut,
        clearAttempt: true,
      ),
    );
  }

  Future<void> signOut() async {
    _stopPolling();
    final discovery = await _discover();
    if (discovery == null) return;
    try {
      final view = await _requestJson(
        discovery,
        'POST',
        '/api/v1/account/deepseek/sign-out',
        body: {
          'client': {
            'version': '1.0.0',
            'locale': AppLocale.code,
            'timezoneOffsetSeconds': DateTime.now().timeZoneOffset.inSeconds,
          },
        },
      );
      _applyView(view, discovery);
    } catch (e) {
      _emit(_state.copyWith(errorText: tr("退出登录失败：{arg0}", [e])));
    }
  }

  Future<void> activateModel({String model = 'deepseek-flash'}) async {
    final discovery = await _discover();
    if (discovery == null) {
      _emit(_state.copyWith(engineConnected: false, errorText: tr('本地引擎未连接')));
      return;
    }
    try {
      final view = await _requestJson(
        discovery,
        'POST',
        '/api/v1/account/deepseek/activate',
        body: {'model': model},
      );
      _applyView(view, discovery);
    } catch (e) {
      _emit(_state.copyWith(errorText: tr("切换 DeepSeek 账号模型失败：{arg0}", [e])));
    }
  }

  Future<void> refreshBalance() async {
    final discovery = await _discover();
    if (discovery == null) return;
    await _loadProfileAndBalance(discovery);
  }

  void dismissError() {
    if (_state.errorText != null) _emit(_state.copyWith(clearError: true));
  }

  void _applyView(Map<String, dynamic> json, LocalGatewayDiscovery discovery) {
    final status = json['status'] as String? ?? 'signed-out';
    final active = json['active'] as bool? ?? false;
    final activeModel = json['activeModel'] as String? ?? 'deepseek-flash';
    final links = json['links'] as Map<String, dynamic>?;
    final usageUrl = links?['usageUrl'] as String?;
    final topUpUrl = links?['topUpUrl'] as String?;
    final attempt = json['attempt'] as Map<String, dynamic>?;
    final attemptPhase = attempt?['phase'] as String?;

    if (status == 'credential-stored') {
      _stopPolling();
      final wasSignedIn = _state.signedIn;
      _emit(
        _state.copyWith(
          phase: DeepSeekAccountPhase.signedIn,
          active: active,
          activeModel: activeModel,
          usageUrl: usageUrl,
          topUpUrl: topUpUrl,
          engineConnected: true,
          clearAttempt: true,
          clearError: true,
        ),
      );
      if (!wasSignedIn || _state.profile == null) {
        unawaited(_loadProfileAndBalance(discovery));
      }
      return;
    }

    final isAttemptActive =
        attemptPhase == 'initializing' ||
        attemptPhase == 'waiting-browser' ||
        attemptPhase == 'exchanging' ||
        attemptPhase == 'committing';

    if (isAttemptActive && attempt != null) {
      final stage = switch (attemptPhase) {
        'initializing' => DeepSeekSignInStage.preparing,
        'waiting-browser' => DeepSeekSignInStage.waitingBrowser,
        _ => DeepSeekSignInStage.finishing,
      };
      final authorizeUrl = attempt['authorizeUrl'] as String?;
      _emit(
        _state.copyWith(
          phase: DeepSeekAccountPhase.signingIn,
          stage: stage,
          active: false,
          attemptId: attempt['id'] as String?,
          authorizeUrl: authorizeUrl ?? _state.authorizeUrl,
          usageUrl: usageUrl,
          topUpUrl: topUpUrl,
          engineConnected: true,
          clearProfile: true,
          clearError: true,
        ),
      );
      _startPolling();
      if (stage == DeepSeekSignInStage.waitingBrowser &&
          authorizeUrl != null &&
          authorizeUrl != _openedUrl) {
        unawaited(reopenBrowser());
      }
      return;
    }

    _stopPolling();
    String? errorText;
    if (attemptPhase == 'failed' || attemptPhase == 'expired') {
      errorText = _formatErrorCode(attempt?['errorCode'] as String?);
    }
    _emit(
      _state.copyWith(
        phase: DeepSeekAccountPhase.signedOut,
        active: false,
        usageUrl: usageUrl,
        topUpUrl: topUpUrl,
        engineConnected: true,
        clearAttempt: true,
        clearProfile: true,
        errorText: errorText,
        clearError: errorText == null,
      ),
    );
  }

  Future<void> _loadProfileAndBalance(LocalGatewayDiscovery discovery) async {
    try {
      final profJson = await _requestJson(
        discovery,
        'GET',
        '/api/v1/account/deepseek/profile',
      );
      final profWrap = profJson['profile'] as Map<String, dynamic>?;
      if (profWrap != null &&
          profWrap['status'] == 'ready' &&
          profWrap['value'] is Map<String, dynamic>) {
        _emit(
          _state.copyWith(
            profile: DeepSeekProfile.fromJson(
              profWrap['value'] as Map<String, dynamic>,
            ),
          ),
        );
      }
    } catch (_) {}
    try {
      final balJson = await _requestJson(
        discovery,
        'GET',
        '/api/v1/account/deepseek/balance',
      );
      final balWrap = balJson['balance'] as Map<String, dynamic>?;
      if (balWrap != null &&
          balWrap['status'] == 'ready' &&
          balWrap['value'] is Map<String, dynamic>) {
        _emit(
          _state.copyWith(
            balance: DeepSeekBalance.fromJson(
              balWrap['value'] as Map<String, dynamic>,
            ),
          ),
        );
      }
    } catch (_) {}
  }

  void _startPolling() {
    _pollTimer ??= Timer.periodic(const Duration(milliseconds: 800), (_) {
      unawaited(refresh());
    });
  }

  void _stopPolling() {
    _pollTimer?.cancel();
    _pollTimer = null;
    _returnGraceTimer?.cancel();
    _returnGraceTimer = null;
  }

  static String _formatErrorCode(String? code) => switch (code) {
    'no-response' => tr('无法连接 DeepSeek 服务，请检查手机网络'),
    'network' => tr('DeepSeek 授权服务暂时不可用，请稍后重试'),
    'expired' => tr('授权已超时，请重新点击登录'),
    'storage' => tr('本地凭据写入失败，请重启本地引擎后重试'),
    _ => tr('授权未完成，请重新尝试'),
  };

  @override
  void dispose() {
    _disposed = true;
    _stopPolling();
    super.dispose();
  }
}
