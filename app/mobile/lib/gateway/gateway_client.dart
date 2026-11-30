import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import '../search/search_models.dart';
import 'gateway_exception.dart';
import 'gateway_models.dart';
import 'gateway_outbox.dart';
import 'gateway_sse_client.dart';

/// Mobile Gateway HTTP + SSE client aligned with `gateway/src/gateway.ts`
/// (including `c8fdc46` refresh token rotation, device sessions, and identity pinning).
class GatewayClient {
  GatewayClient({
    HttpClient? httpClient,
    GatewayOutbox? outbox,
    this.requestTimeout = const Duration(seconds: 10),
  }) : _httpClient = httpClient ?? HttpClient(),
       outbox = outbox ?? GatewayOutbox() {
    _sseClient = GatewaySseClient();
  }

  static const int maxAttachmentBytes = 8 * 1024 * 1024;
  static const Map<String, String> _groupedHeaders = {
    'X-DS-Dot-Format': 'grouped',
  };

  final HttpClient _httpClient;
  final GatewayOutbox outbox;
  final Duration requestTimeout;
  late final GatewaySseClient _sseClient;

  Uri? _origin;
  GatewayServiceType _serviceType = GatewayServiceType.unknown;
  GatewayAuthSession? _session;
  GatewayIdentity? _pinnedIdentity;
  bool _identityBlocked = false;
  Future<bool>? _inFlightRefresh;

  Uri? get origin => _origin;
  GatewayServiceType get serviceType => _serviceType;
  GatewayAuthSession? get session => _session;
  GatewayIdentity? get pinnedIdentity => _pinnedIdentity;

  /// Persist rotated credentials before a caller continues using them.
  Future<void> Function()? onSessionChanged;

  /// Remote services require TLS; the embedded loopback service uses HTTP.
  void selectServer(
    Uri origin, {
    GatewayAuthSession? existingSession,
    GatewayIdentity? expectedIdentity,
    GatewayServiceType serviceType = GatewayServiceType.remote,
  }) {
    if (!_secureEndpoint(origin)) {
      throw ArgumentError('Gateway requires HTTPS except on loopback');
    }
    _origin = Uri(
      scheme: origin.scheme,
      host: origin.host,
      port: origin.hasPort ? origin.port : null,
    );
    _serviceType = serviceType;
    _session = existingSession;
    _pinnedIdentity = expectedIdentity;
    _identityBlocked = false;
  }

  void disconnect() {
    _session = null;
    _identityBlocked = false;
  }

  /// Liveness probe (`GET /health/live`).
  Future<bool> probeLive() async {
    final data = await _requestJson('GET', '/health/live', auth: false);
    return data['status'] == 'live';
  }

  /// Remote password login (`POST /api/v1/login/password`).
  Future<GatewayIdentity> loginWithPassword({
    required String username,
    required String password,
    String? deviceLabel,
  }) async {
    final body = await _requestJson(
      'POST',
      '/api/v1/login/password',
      auth: false,
      body: {
        'username': username,
        'password': password,
        if (deviceLabel != null && deviceLabel.trim().isNotEmpty)
          'device_label': deviceLabel.trim(),
      },
    );
    _session = GatewayAuthSession.fromJson(body);
    await onSessionChanged?.call();
    return identify();
  }

  /// Single-flight refresh token rotation (`POST /api/v1/auth/refresh`).
  /// Concurrent 401 callers share the same refresh future to avoid `token_reused`.
  Future<bool> refreshAccessToken() {
    final existing = _inFlightRefresh;
    if (existing != null) return existing;

    final completer = Completer<bool>();
    _inFlightRefresh = completer.future;

    () async {
      try {
        final currentRefresh = _session?.refreshToken;
        if (currentRefresh == null || currentRefresh.isEmpty) {
          completer.complete(false);
          return;
        }
        final body = await _requestJson(
          'POST',
          '/api/v1/auth/refresh',
          auth: false,
          retryOnUnauthorized: false,
          body: {'refresh_token': currentRefresh},
        );
        _session = GatewayAuthSession.fromJson(body);
        await onSessionChanged?.call();
        completer.complete(true);
      } catch (error) {
        if (error is GatewayException &&
            error.state == GatewayAccountState.loginRequired) {
          _session = null;
        }
        completer.complete(false);
      } finally {
        _inFlightRefresh = null;
      }
    }();

    return completer.future;
  }

  /// Revoke current session (`POST /api/v1/auth/logout`).
  Future<void> logout() async {
    try {
      await _requestJson('POST', '/api/v1/auth/logout');
    } finally {
      _session = null;
    }
  }

  /// List active device sessions (`GET /api/v1/auth/sessions`).
  Future<List<Map<String, dynamic>>> listSessions() async {
    final body = await _requestJson('GET', '/api/v1/auth/sessions');
    final list =
        ((body['items'] ?? body['sessions']) as List<dynamic>?) ?? const [];
    return list.whereType<Map<String, dynamic>>().toList();
  }

  /// Revoke a specific device session (`DELETE /api/v1/auth/sessions/:deviceId`).
  Future<void> revokeSession(String deviceId) async {
    await _requestJson('DELETE', '/api/v1/auth/sessions/$deviceId');
  }

  /// Verify and pin `(instance_id, account_id, bot.id)` via `GET /api/v1/me`.
  Future<GatewayIdentity> identify() async {
    if (_identityBlocked) {
      throw const GatewayException(
        state: GatewayAccountState.identityChanged,
        code: 'identity_changed',
      );
    }
    final body = await _requestJson('GET', '/api/v1/me');
    final identity = GatewayIdentity.fromJson(body);
    final expected = _pinnedIdentity;
    if (expected != null && !identity.matchesExpected(expected)) {
      _session = null;
      _identityBlocked = true;
      throw const GatewayException(
        state: GatewayAccountState.identityChanged,
        code: 'identity_changed',
      );
    }
    _pinnedIdentity = identity;
    return identity;
  }

  /// Read cursor-paginated chat history (`GET /api/v1/chat/messages`).
  Future<GatewayMessagePage> readMessages({
    int? limit,
    String? after,
    String? before,
  }) async {
    final query = <String, String>{
      if (limit != null) 'limit': '$limit',
      'after': ?after,
      'before': ?before,
    };
    final body = await _requestJson(
      'GET',
      '/api/v1/chat/messages',
      query: query,
      headers: _groupedHeaders,
    );
    final rawMessages = (body['messages'] as List<dynamic>?) ?? const [];
    final messages = <GatewayChatMessage>[];
    for (final raw in rawMessages.whereType<Map<String, dynamic>>()) {
      final outputGroup = raw['output_group'];
      if (outputGroup is Map<String, dynamic> &&
          outputGroup['items'] is List<dynamic>) {
        final groupId = outputGroup['group_id'] as String?;
        final runId = outputGroup['run_id'] as String?;
        for (final item
            in (outputGroup['items'] as List<dynamic>)
                .whereType<Map<String, dynamic>>()) {
          final parts = (item['parts'] as List<dynamic>?) ?? const [];
          final textBuf = StringBuffer();
          final attachments = <GatewayAttachment>[];
          for (final part in parts.whereType<Map<String, dynamic>>()) {
            if (part['type'] == 'text' && part['text'] is String) {
              textBuf.write(part['text']);
            } else if (part['type'] == 'attachment' &&
                part['attachment'] is Map<String, dynamic>) {
              attachments.add(
                GatewayAttachment.fromJson(
                  part['attachment'] as Map<String, dynamic>,
                ),
              );
            }
          }
          messages.add(
            GatewayChatMessage(
              messageId: item['message_id'] as String,
              role: 'assistant',
              text: textBuf.toString(),
              createdAt: raw['created_at'] as String?,
              runId: runId,
              groupId: groupId,
              reactions:
                  ((item['reactions'] ?? raw['reactions']) as List<dynamic>? ??
                          const [])
                      .whereType<Map<String, dynamic>>()
                      .toList(),
              attachments: attachments,
            ),
          );
        }
      } else {
        final rawAtt = (raw['attachments'] as List<dynamic>?) ?? const [];
        messages.add(
          GatewayChatMessage(
            messageId: raw['message_id'] as String,
            role: raw['role'] as String,
            text: (raw['text'] as String?) ?? '',
            createdAt: raw['created_at'] as String?,
            clientMessageId: raw['client_message_id'] as String?,
            runId: raw['run_id'] as String?,
            quote: raw['quote'] is Map<String, dynamic>
                ? raw['quote'] as Map<String, dynamic>
                : null,
            reactions: (raw['reactions'] as List<dynamic>? ?? const [])
                .whereType<Map<String, dynamic>>()
                .toList(),
            attachments: rawAtt
                .whereType<Map<String, dynamic>>()
                .map(GatewayAttachment.fromJson)
                .toList(),
          ),
        );
      }
    }
    return GatewayMessagePage(
      sessionId: body['session_id'] as String?,
      messages: messages,
      olderCursor: body['older_cursor'] as String?,
      resumeCursor: body['resume_cursor'] as String?,
      hasMoreAfter: body['has_more_after'] == true,
    );
  }

  String? _languageScope;
  Future<void> syncLanguage() async {
    final scope = '$origin|${pinnedIdentity?.accountId}|${AppLocale.code}';
    if (_languageScope == scope) return;
    await saveAccountUserProfile({'language': AppLocale.code});
    _languageScope = scope;
  }

  /// Submit a chat message asynchronously (`POST /api/v1/chat/messages`).
  Future<GatewaySubmissionReceipt> submitMessage({
    required String clientMessageId,
    required String text,
    List<String> attachmentIds = const [],
    Map<String, dynamic>? quote,
  }) async {
    await syncLanguage();
    final body = await _requestJson(
      'POST',
      '/api/v1/chat/messages',
      headers: {..._groupedHeaders, 'Prefer': 'respond-async'},
      body: {
        'text': text,
        'attachment_ids': attachmentIds,
        'client_message_id': clientMessageId,
        'quote': ?quote,
      },
    );
    return GatewaySubmissionReceipt.fromJson({
      'client_message_id': clientMessageId,
      ...body,
    });
  }

  /// Onboarding talks directly to the chosen provider, before the local engine exists.
  Future<List<String>> listProviderModelsDirect(
    String provider,
    String address,
    String key,
  ) async {
    final base = Uri.tryParse(address);
    if (base == null ||
        !_secureEndpoint(base) ||
        base.host.isEmpty ||
        base.userInfo.isNotEmpty ||
        base.hasQuery ||
        base.hasFragment) {
      throw const GatewayException(
        state: GatewayAccountState.connectionError,
        code: 'invalid_provider_url',
      );
    }
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 15);
    final anthropic = provider == 'anthropic';
    final path = base.path.replaceAll(RegExp(r'/+$'), '');
    final endpoint = base.replace(
      path: '$path${anthropic && !path.endsWith('/v1') ? '/v1' : ''}/models',
    );
    final models = <String>{};
    String? after;
    try {
      do {
        final uri = anthropic
            ? endpoint.replace(
                queryParameters: {'limit': '1000', 'after_id': ?after},
              )
            : endpoint;
        final request = await client.getUrl(uri);
        request.followRedirects = false;
        if (anthropic) {
          request.headers.set('x-api-key', key);
          request.headers.set('anthropic-version', '2023-06-01');
        } else {
          request.headers.set('Authorization', 'Bearer $key');
        }
        final response = await request.close().timeout(
          const Duration(seconds: 15),
        );
        if (response.statusCode != 200) {
          throw GatewayException(
            state: GatewayAccountState.connectionError,
            code: [401, 403].contains(response.statusCode)
                ? 'provider_auth_failed'
                : 'provider_models_failed',
          );
        }
        final body = jsonDecode(
          await utf8.decoder
              .bind(response)
              .join()
              .timeout(const Duration(seconds: 15)),
        ) as Map<String, dynamic>;
        for (final item in body['data'] as List<dynamic>) {
          final id = (item as Map<String, dynamic>)['id'] as String;
          if (id.trim().isNotEmpty) models.add(id);
        }
        final next = anthropic && body['has_more'] == true
            ? body['last_id'] as String?
            : null;
        if (next != null && next == after) {
          throw const FormatException('Invalid model pagination');
        }
        after = next;
      } while (after != null);
      return models.toList()..sort();
    } finally {
      client.close(force: true);
    }
  }

  Future<String> startOnboardingGreeting() async {
    final body = await _requestJson('POST', '/api/v1/onboarding/greeting');
    return body['client_message_id'] as String;
  }

  /// Query submission receipt (`GET /api/v1/chat/submissions/:id`).
  Future<GatewaySubmissionReceipt> readSubmissionReceipt(
    String clientMessageId,
  ) async {
    final body = await _requestJson(
      'GET',
      '/api/v1/chat/submissions/$clientMessageId',
      headers: _groupedHeaders,
    );
    return GatewaySubmissionReceipt.fromJson(body);
  }

  /// Toggle an emoji reaction on a message (`POST /api/v1/chat/reactions`).
  Future<Map<String, dynamic>> toggleReaction({
    required String messageId,
    required String emoji,
  }) {
    return _requestJson(
      'POST',
      '/api/v1/chat/reactions',
      body: {'message_id': messageId, 'emoji': emoji},
    );
  }

  /// Upload attachment raw bytes (`POST /api/v1/attachments`).
  Future<GatewayAttachment> uploadAttachment(GatewayUploadFile file) async {
    if (file.bytes.length > maxAttachmentBytes) {
      throw const GatewayException(
        state: GatewayAccountState.connectionError,
        code: 'attachment_too_large',
      );
    }
    final body = await _requestBinaryUpload(
      '/api/v1/attachments',
      bytes: file.bytes,
      headers: {
        HttpHeaders.contentTypeHeader: file.mediaType,
        'X-Filename': Uri.encodeComponent(file.name),
      },
    );
    return GatewayAttachment.fromJson(body);
  }

  /// Download attachment bytes and verify size + SHA-256 integrity.
  Future<Uint8List> downloadAttachment(GatewayAttachment attachment) async {
    final bytes = await _requestBinaryDownload(
      '/api/v1/attachments/${attachment.attachmentId}/content',
      maxBytes: maxAttachmentBytes,
    );
    final actualSha = sha256.convert(bytes).toString();
    if (bytes.length != attachment.size || actualSha != attachment.sha256) {
      throw const GatewayException(
        state: GatewayAccountState.connectionError,
        code: 'attachment_integrity_error',
      );
    }
    return bytes;
  }

  /// Subscribe to real-time SSE stream (`GET /api/v1/events/stream`).
  Stream<GatewayStreamEvent> subscribeEvents({String? initialLastEventId}) {
    final target = _requireOrigin();
    return _sseClient.subscribe(
      origin: target,
      readAccessToken: () => _session?.accessToken,
      onUnauthorized: refreshAccessToken,
      initialLastEventId: initialLastEventId,
    );
  }

  /// Permissions approval APIs.
  Future<List<Map<String, dynamic>>> readApprovals({
    String status = 'pending',
  }) async {
    final body = await _requestJson(
      'GET',
      '/api/v1/approvals',
      query: {'status': status},
    );
    return ((body['items'] as List<dynamic>?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .toList();
  }

  Future<Map<String, dynamic>> decideApproval({
    required String approvalId,
    required String decision,
    String? note,
  }) {
    return _requestJson(
      'POST',
      '/api/v1/approvals/$approvalId/decision',
      body: {
        'decision': decision,
        if (note != null && note.isNotEmpty) 'note': note,
      },
    );
  }

  /// Bot profile, memory, schedules, tasks, tracking, and library endpoints.
  Future<Map<String, dynamic>> readProfile() =>
      _requestJson('GET', '/api/v1/profile');

  Future<Map<String, dynamic>> saveProfile(Map<String, dynamic> patch) =>
      _requestJson('PUT', '/api/v1/profile', body: patch);

  Future<Map<String, dynamic>> uploadBotAvatar(
    Uint8List bytes,
    String mediaType,
  ) {
    if (bytes.length > 2 * 1024 * 1024 ||
        !const [
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
        ].contains(mediaType)) {
      throw ArgumentError(tr('头像仅支持 PNG、JPEG、WebP、GIF，且不能超过 2 MB'));
    }
    return _requestBinaryUpload(
      '/api/v1/profile/avatar',
      bytes: bytes,
      headers: {HttpHeaders.contentTypeHeader: mediaType},
    );
  }

  Future<Map<String, dynamic>> readMemory() =>
      _requestJson('GET', '/api/v1/memory');

  Future<Map<String, dynamic>> saveMemory(String content) =>
      _requestJson('PUT', '/api/v1/memory', body: {'content': content});

  Future<Map<String, dynamic>> addMemoryEntry({
    required String text,
    bool pinned = false,
  }) => _requestJson(
    'POST',
    '/api/v1/memory/entries',
    body: {'text': text, 'pinned': pinned},
  );

  Future<Map<String, dynamic>> updateMemoryEntry(
    String entryId, {
    String? text,
    bool? pinned,
  }) => _requestJson(
    'PATCH',
    '/api/v1/memory/entries/$entryId',
    body: {'text': ?text, 'pinned': ?pinned},
  );

  Future<Map<String, dynamic>> deleteMemoryEntry(String entryId) =>
      _requestJson('DELETE', '/api/v1/memory/entries/$entryId');

  Future<Map<String, dynamic>> rebuildMemorySummary() =>
      _requestJson('POST', '/api/v1/memory/summary/rebuild');

  Future<Map<String, dynamic>> readSchedules({int limit = 100}) =>
      _requestJson('GET', '/api/v1/schedules', query: {'limit': '$limit'});

  Future<Map<String, dynamic>> createSchedule(Map<String, dynamic> payload) =>
      _requestJson('POST', '/api/v1/schedules', body: payload);

  Future<Map<String, dynamic>> updateSchedule(
    String scheduleId,
    Map<String, dynamic> payload,
  ) => _requestJson('PATCH', '/api/v1/schedules/$scheduleId', body: payload);

  Future<Map<String, dynamic>> deleteSchedule(String scheduleId) =>
      _requestJson('DELETE', '/api/v1/schedules/$scheduleId');

  Future<Map<String, dynamic>> readTasks({int limit = 20, String? cursor}) =>
      _requestJson(
        'GET',
        '/api/v1/inbox/tasks',
        query: {
          'status': 'all',
          'limit': '$limit',
          if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
        },
      );

  Future<Map<String, dynamic>> readTask(String taskId) =>
      _requestJson('GET', '/api/v1/inbox/tasks/${Uri.encodeComponent(taskId)}');

  Future<Map<String, dynamic>> cancelTask(String taskId, {String? reason}) =>
      _requestJson(
        'POST',
        '/api/v1/inbox/tasks/$taskId/cancel',
        body: {'reason': ?reason},
      );

  Future<Map<String, dynamic>> readTracking({String status = 'all'}) =>
      _requestJson('GET', '/api/v1/tracking', query: {'status': status});

  Future<SearchPage> search(
    String query, {
    SearchScope scope = SearchScope.all,
    int limit = 30,
    String? cursor,
  }) async => SearchPage.fromJson(
    await _requestJson(
      'GET',
      '/api/v1/search',
      query: {
        'q': query,
        'kind': scope.name,
        'limit': '$limit',
        'cursor': ?cursor,
      },
    ),
  );

  Future<Map<String, dynamic>> readLibraryFiles() =>
      _requestJson('GET', '/api/v1/library/files');

  Future<void> downloadLibraryFileTo({
    required String source,
    required File destination,
    String? relativePath,
    String? attachmentId,
  }) async {
    final path = source == 'workspace'
        ? '/api/v1/library/files/content?path=${Uri.encodeQueryComponent(relativePath!)}'
        : '/api/v1/attachments/$attachmentId/content';
    await _requestBinaryDownload(
      path,
      maxBytes: null,
      destination: destination,
    );
  }

  Future<String> readLibraryDocumentText({
    required String source,
    String? relativePath,
    String? attachmentId,
  }) async {
    final response = await _requestJson(
      'GET',
      '/api/v1/library/files/text',
      query: {
        'source': source,
        'path': ?relativePath,
        'attachment_id': ?attachmentId,
      },
    );
    return response['text'] as String;
  }

  Future<Map<String, dynamic>> deleteLibraryFile(String relativePath) =>
      _requestJson(
        'DELETE',
        '/api/v1/library/files',
        query: {'path': relativePath},
      );

  Future<Map<String, dynamic>> readPlugins() =>
      _requestJson('GET', '/api/v1/plugins');

  Future<Map<String, dynamic>> updatePlugin(
    String pluginId, {
    bool? installed,
    bool? enabled,
    Map<String, String>? config,
  }) => _requestJson(
    'PUT',
    '/api/v1/plugins/${Uri.encodeComponent(pluginId)}',
    body: {'installed': ?installed, 'enabled': ?enabled, 'config': ?config},
  );

  Future<Map<String, dynamic>> verifyPlugin(String pluginId) => _requestJson(
    'POST',
    '/api/v1/plugins/${Uri.encodeComponent(pluginId)}/verify',
  );

  Future<Map<String, dynamic>> startPluginOAuth(String pluginId) =>
      _requestJson(
        'POST',
        '/api/v1/plugins/${Uri.encodeComponent(pluginId)}/oauth/start',
      );

  Future<Map<String, dynamic>> readProactive() =>
      _requestJson('GET', '/api/v1/account/proactive');

  Future<Map<String, dynamic>> saveProactive(Map<String, dynamic> payload) =>
      _requestJson('PUT', '/api/v1/account/proactive', body: payload);

  Future<Map<String, dynamic>> readPermissionMode() =>
      _requestJson('GET', '/api/v1/account/permission');

  Future<Map<String, dynamic>> savePermissionMode(String mode) =>
      _requestJson('PUT', '/api/v1/account/permission', body: {'mode': mode});

  Future<Map<String, dynamic>> readAccountUserProfile() =>
      _requestJson('GET', '/api/v1/account/profile');

  Future<Map<String, dynamic>> saveAccountUserProfile(
    Map<String, dynamic> patch,
  ) => _requestJson('PUT', '/api/v1/account/profile', body: patch);

  Future<Map<String, dynamic>> readAccountMemory() =>
      _requestJson('GET', '/api/v1/account/memory');

  Future<Map<String, dynamic>> addAccountMemory({
    required String text,
    String? topic,
  }) => _requestJson(
    'POST',
    '/api/v1/account/memory',
    body: {'text': text, 'topic': ?topic},
  );

  Future<Map<String, dynamic>> deleteAccountMemory(String entryId) =>
      _requestJson(
        'DELETE',
        '/api/v1/account/memory/${Uri.encodeComponent(entryId)}',
      );

  Future<Map<String, dynamic>> readDesktopControl() =>
      _requestJson('GET', '/api/v1/settings/desktop-control');

  Future<Map<String, dynamic>> saveDesktopControl(
    Map<String, dynamic> payload,
  ) => _requestJson('PUT', '/api/v1/settings/desktop-control', body: payload);

  Future<Map<String, dynamic>> revokeDesktopControlApp(String appId) =>
      _requestJson(
        'DELETE',
        '/api/v1/settings/desktop-control/apps/${Uri.encodeComponent(appId)}',
      );

  Future<Uint8List?> downloadBotAvatar(String botId) async {
    try {
      return await _requestBinaryDownload(
        '/api/v1/bots/$botId/avatar',
        maxBytes: 2 * 1024 * 1024,
      );
    } catch (_) {
      return null;
    }
  }

  Future<Map<String, dynamic>> desktopStatus() =>
      _requestJson('GET', '/api/v1/desktop/status');

  Future<Map<String, dynamic>> controlDesktop(String action) =>
      _requestJson('POST', '/api/v1/desktop/$action');

  void close({bool force = false}) {
    _httpClient.close(force: force);
    _sseClient.close(force: force);
  }

  Uri _requireOrigin() {
    final target = _origin;
    if (target == null) {
      throw const GatewayException(
        state: GatewayAccountState.disconnected,
        code: 'disconnected',
      );
    }
    return target;
  }

  Future<Map<String, dynamic>> readModelProviders() =>
      _requestJson('GET', '/api/v1/settings/providers');

  Future<List<String>> listProviderModels(
    String id,
    String address,
    String apiKey,
  ) async {
    final result = await _requestJson(
      'POST',
      '/api/v1/settings/providers/$id/models',
      body: {'baseURL': address, 'apiKey': apiKey},
    );
    return (result['models'] as List<dynamic>).cast<String>();
  }

  Future<void> saveProviderModel(
    String id,
    String address,
    String apiKey,
    String model,
  ) async {
    final result = await _requestJson(
      'PUT',
      '/api/v1/settings/providers/$id',
      body: {
        'baseURL': address,
        'apiKey': apiKey,
        'model': model,
        'activate': true,
      },
    );
    if (result['activeProviderId'] != id || result['activeModel'] != model) {
      throw StateError(tr('模型配置尚未生效'));
    }
  }

  Future<Map<String, dynamic>> _requestJson(
    String method,
    String path, {
    bool auth = true,
    bool retryOnUnauthorized = true,
    Map<String, String>? query,
    Map<String, String>? headers,
    Map<String, dynamic>? body,
  }) async {
    final target = _requireOrigin();
    if (_identityBlocked) {
      throw const GatewayException(
        state: GatewayAccountState.identityChanged,
        code: 'identity_changed',
      );
    }
    if (auth && (_session == null || _session!.accessToken.isEmpty)) {
      throw const GatewayException(
        state: GatewayAccountState.loginRequired,
        code: 'login_required',
      );
    }

    final uri = target.replace(
      path: path,
      queryParameters: (query != null && query.isNotEmpty) ? query : null,
    );

    try {
      final req = await _httpClient
          .openUrl(method, uri)
          .timeout(requestTimeout);
      req.followRedirects = false;
      if (auth) {
        req.headers.set(
          HttpHeaders.authorizationHeader,
          'Bearer ${_session!.accessToken}',
        );
      }
      headers?.forEach(req.headers.set);
      if (body != null) {
        req.headers.contentType = ContentType.json;
        req.write(jsonEncode(body));
      }

      final res = await req.close().timeout(requestTimeout);
      final requestId = res.headers.value('x-request-id');
      final rawText = await res
          .transform(utf8.decoder)
          .join()
          .timeout(requestTimeout);

      if (res.statusCode == HttpStatus.unauthorized &&
          auth &&
          retryOnUnauthorized &&
          _session?.refreshToken.isNotEmpty == true) {
        final refreshed = await refreshAccessToken();
        if (refreshed) {
          return await _requestJson(
            method,
            path,
            auth: auth,
            retryOnUnauthorized: false,
            query: query,
            headers: headers,
            body: body,
          );
        }
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        String? apiCode;
        try {
          final errJson = jsonDecode(rawText);
          if (errJson is Map<String, dynamic>) {
            apiCode =
                (errJson['error'] as Map<String, dynamic>?)?['code'] as String?;
          }
        } catch (_) {}
        throw _mapHttpError(res.statusCode, apiCode, requestId);
      }

      if (rawText.trim().isEmpty) return <String, dynamic>{};
      final decoded = jsonDecode(rawText);
      if (decoded is! Map<String, dynamic>) {
        throw GatewayException(
          state: GatewayAccountState.connectionError,
          code: 'invalid_response',
          httpStatus: res.statusCode,
          requestId: requestId,
        );
      }
      return decoded;
    } on GatewayException {
      rethrow;
    } on TimeoutException {
      throw const GatewayException(
        state: GatewayAccountState.offline,
        code: 'timeout',
      );
    } on HandshakeException {
      throw const GatewayException(
        state: GatewayAccountState.connectionError,
        code: 'tls_error',
      );
    } on SocketException {
      throw const GatewayException(
        state: GatewayAccountState.offline,
        code: 'network_error',
      );
    }
  }

  Future<Map<String, dynamic>> _requestBinaryUpload(
    String path, {
    required Uint8List bytes,
    required Map<String, String> headers,
    bool retryOnUnauthorized = true,
  }) async {
    final target = _requireOrigin();
    if (_session == null || _session!.accessToken.isEmpty) {
      throw const GatewayException(
        state: GatewayAccountState.loginRequired,
        code: 'login_required',
      );
    }
    final req = await _httpClient
        .postUrl(target.replace(path: path))
        .timeout(requestTimeout);
    req.followRedirects = false;
    req.headers.set(
      HttpHeaders.authorizationHeader,
      'Bearer ${_session!.accessToken}',
    );
    headers.forEach(req.headers.set);
    req.add(bytes);
    final res = await req.close().timeout(requestTimeout);
    final requestId = res.headers.value('x-request-id');
    final rawText = await res
        .transform(utf8.decoder)
        .join()
        .timeout(requestTimeout);

    if (res.statusCode == HttpStatus.unauthorized &&
        retryOnUnauthorized &&
        await refreshAccessToken()) {
      return _requestBinaryUpload(
        path,
        bytes: bytes,
        headers: headers,
        retryOnUnauthorized: false,
      );
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw _mapHttpError(res.statusCode, null, requestId);
    }
    final decoded = jsonDecode(rawText);
    if (decoded is! Map<String, dynamic>) {
      throw GatewayException(
        state: GatewayAccountState.connectionError,
        code: 'invalid_response',
        httpStatus: res.statusCode,
        requestId: requestId,
      );
    }
    return decoded;
  }

  Future<Uint8List> _requestBinaryDownload(
    String path, {
    required int? maxBytes,
    File? destination,
    bool retryOnUnauthorized = true,
  }) async {
    final target = _requireOrigin();
    if (_session == null || _session!.accessToken.isEmpty) {
      throw const GatewayException(
        state: GatewayAccountState.loginRequired,
        code: 'login_required',
      );
    }
    final req = await _httpClient
        .getUrl(target.resolve(path))
        .timeout(requestTimeout);
    req.followRedirects = false;
    req.headers.set(
      HttpHeaders.authorizationHeader,
      'Bearer ${_session!.accessToken}',
    );
    final res = await req.close().timeout(requestTimeout);
    final requestId = res.headers.value('x-request-id');
    if (res.statusCode == HttpStatus.unauthorized &&
        retryOnUnauthorized &&
        await refreshAccessToken()) {
      await res.drain<void>();
      return _requestBinaryDownload(
        path,
        maxBytes: maxBytes,
        destination: destination,
        retryOnUnauthorized: false,
      );
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      await res.drain<void>();
      throw _mapHttpError(res.statusCode, null, requestId);
    }
    if (destination != null) {
      try {
        await res
            .timeout(const Duration(seconds: 60))
            .pipe(destination.openWrite());
        return Uint8List(0);
      } catch (_) {
        if (await destination.exists()) await destination.delete();
        rethrow;
      }
    }
    final builder = BytesBuilder(copy: false);
    await for (final chunk in res) {
      if (maxBytes != null && builder.length + chunk.length > maxBytes) {
        throw const GatewayException(
          state: GatewayAccountState.connectionError,
          code: 'attachment_too_large',
        );
      }
      builder.add(chunk);
    }
    return builder.takeBytes();
  }

  GatewayException _mapHttpError(
    int status,
    String? apiCode,
    String? requestId,
  ) {
    final code = apiCode ?? 'http_error';
    if (status == 401) {
      _session = null;
      return GatewayException(
        state: GatewayAccountState.loginRequired,
        code: code,
        httpStatus: status,
        requestId: requestId,
      );
    }
    if (status == 503) {
      return GatewayException(
        state: GatewayAccountState.notReady,
        code: code,
        httpStatus: status,
        requestId: requestId,
      );
    }
    if (status == 502 || status == 504) {
      return GatewayException(
        state: GatewayAccountState.offline,
        code: code,
        httpStatus: status,
        requestId: requestId,
      );
    }
    if (status == 429) {
      return GatewayException(
        state: GatewayAccountState.rateLimited,
        code: code,
        httpStatus: status,
        requestId: requestId,
      );
    }
    return GatewayException(
      state: GatewayAccountState.connectionError,
      code: code,
      httpStatus: status,
      requestId: requestId,
    );
  }
}

bool _secureEndpoint(Uri uri) =>
    uri.scheme == 'https' ||
    (uri.scheme == 'http' &&
        const {'localhost', '127.0.0.1', '::1'}.contains(uri.host));
