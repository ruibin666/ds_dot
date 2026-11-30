import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:typed_data';

enum GatewayServiceType {
  local('本地引擎'),
  remote('远程服务'),
  unknown('未知错误');

  const GatewayServiceType(this._label);
  final String _label;
  String get label => tr(_label);
}

enum GatewayServiceStatus {
  online('在线'),
  offline('离线'),
  unknown('未知错误');

  const GatewayServiceStatus(this._label);
  final String _label;
  String get label => tr(_label);
}

class GatewayAuthSession {
  const GatewayAuthSession({
    required this.accessToken,
    required this.refreshToken,
    required this.tokenType,
    required this.expiresIn,
    required this.refreshExpiresIn,
    required this.deviceId,
  });

  final String accessToken;
  final String refreshToken;
  final String tokenType;
  final int expiresIn;
  final int refreshExpiresIn;
  final String deviceId;

  factory GatewayAuthSession.fromJson(Map<String, dynamic> json) {
    final accessToken = json['access_token'];
    final refreshToken = json['refresh_token'];
    final deviceId = json['device_id'];
    if (accessToken is! String ||
        accessToken.isEmpty ||
        refreshToken is! String ||
        refreshToken.isEmpty ||
        deviceId is! String ||
        deviceId.isEmpty) {
      throw const FormatException('Invalid auth session payload');
    }
    return GatewayAuthSession(
      accessToken: accessToken,
      refreshToken: refreshToken,
      tokenType: (json['token_type'] as String?) ?? 'Bearer',
      expiresIn: (json['expires_in'] as num?)?.toInt() ?? 7200,
      refreshExpiresIn:
          (json['refresh_expires_in'] as num?)?.toInt() ?? 2592000,
      deviceId: deviceId,
    );
  }
}

class GatewayBot {
  const GatewayBot({
    required this.id,
    required this.displayName,
    this.avatarUrl,
  });

  final String id;
  final String displayName;
  final String? avatarUrl;

  factory GatewayBot.fromJson(Map<String, dynamic> json) {
    final id = json['id'];
    final displayName = json['display_name'];
    if (id is! String || id.isEmpty || displayName is! String) {
      throw const FormatException('Invalid bot payload');
    }
    return GatewayBot(
      id: id,
      displayName: displayName,
      avatarUrl: json['avatar_url'] as String?,
    );
  }
}

class GatewayIdentity {
  const GatewayIdentity({
    required this.instanceId,
    required this.accountId,
    required this.username,
    required this.displayName,
    required this.bot,
    this.avatarUrl,
  });

  final String instanceId;
  final String accountId;
  final String username;
  final String displayName;
  final String? avatarUrl;
  final GatewayBot bot;

  String scopeKey(Uri origin) =>
      '${origin.origin}|$instanceId|$accountId|${bot.id}';

  bool matchesExpected(GatewayIdentity other) =>
      instanceId == other.instanceId &&
      accountId == other.accountId &&
      bot.id == other.bot.id;

  factory GatewayIdentity.fromJson(Map<String, dynamic> json) {
    final instanceId = json['instance_id'];
    final accountId = json['account_id'];
    final username = json['username'];
    final botJson = json['bot'];
    if (instanceId is! String ||
        instanceId.isEmpty ||
        accountId is! String ||
        accountId.isEmpty ||
        username is! String ||
        username.isEmpty ||
        botJson is! Map<String, dynamic>) {
      throw const FormatException('Invalid /api/v1/me payload');
    }
    return GatewayIdentity(
      instanceId: instanceId,
      accountId: accountId,
      username: username,
      displayName: (json['display_name'] as String?) ?? username,
      avatarUrl: json['avatar_url'] as String?,
      bot: GatewayBot.fromJson(botJson),
    );
  }
}

class GatewayAttachment {
  const GatewayAttachment({
    required this.attachmentId,
    required this.name,
    required this.mediaType,
    required this.size,
    required this.sha256,
  });

  final String attachmentId;
  final String name;
  final String mediaType;
  final int size;
  final String sha256;

  factory GatewayAttachment.fromJson(Map<String, dynamic> json) {
    return GatewayAttachment(
      attachmentId: json['attachment_id'] as String,
      name: json['name'] as String,
      mediaType: json['media_type'] as String,
      size: (json['size'] as num).toInt(),
      sha256: json['sha256'] as String,
    );
  }

  Map<String, dynamic> toJson() => {
    'attachment_id': attachmentId,
    'name': name,
    'media_type': mediaType,
    'size': size,
    'sha256': sha256,
  };
}

class GatewayUploadFile {
  const GatewayUploadFile({
    required this.name,
    required this.mediaType,
    required this.bytes,
  });

  final String name;
  final String mediaType;
  final Uint8List bytes;
}

class GatewayChatMessage {
  const GatewayChatMessage({
    required this.messageId,
    required this.role,
    required this.text,
    this.createdAt,
    this.clientMessageId,
    this.runId,
    this.groupId,
    this.quote,
    this.reactions = const [],
    this.attachments = const [],
  });

  final String messageId;
  final String role;
  final String text;
  final String? createdAt;
  final String? clientMessageId;
  final String? runId;
  final String? groupId;
  final Map<String, dynamic>? quote;
  final List<Map<String, dynamic>> reactions;
  final List<GatewayAttachment> attachments;

  // The offline view reuses the Gateway message DTO, not a second chat schema.
  Map<String, dynamic> toJson() => {
    'message_id': messageId,
    'role': role,
    'text': text,
    'created_at': createdAt,
    'client_message_id': clientMessageId,
    'run_id': runId,
    'group_id': groupId,
    'quote': quote,
    'reactions': reactions,
    'attachments': attachments.map((a) => a.toJson()).toList(),
  };

  factory GatewayChatMessage.fromJson(Map<String, dynamic> value) =>
      GatewayChatMessage(
        messageId: value['message_id'] as String,
        role: value['role'] as String,
        text: value['text'] as String,
        createdAt: value['created_at'] as String?,
        clientMessageId: value['client_message_id'] as String?,
        runId: value['run_id'] as String?,
        groupId: value['group_id'] as String?,
        quote: value['quote'] as Map<String, dynamic>?,
        reactions: (value['reactions'] as List? ?? [])
            .cast<Map<String, dynamic>>(),
        attachments: (value['attachments'] as List? ?? [])
            .map((a) => GatewayAttachment.fromJson(a as Map<String, dynamic>))
            .toList(),
      );

  GatewayChatMessage withReactions(List<Map<String, dynamic>> value) =>
      GatewayChatMessage(
        messageId: messageId,
        role: role,
        text: text,
        createdAt: createdAt,
        clientMessageId: clientMessageId,
        runId: runId,
        groupId: groupId,
        quote: quote,
        reactions: value,
        attachments: attachments,
      );
}

class GatewayMessagePage {
  const GatewayMessagePage({
    required this.sessionId,
    required this.messages,
    required this.olderCursor,
    required this.resumeCursor,
    required this.hasMoreAfter,
  });

  final String? sessionId;
  final List<GatewayChatMessage> messages;
  final String? olderCursor;
  final String? resumeCursor;
  final bool hasMoreAfter;
}

class GatewaySubmissionReceipt {
  const GatewaySubmissionReceipt({
    required this.clientMessageId,
    required this.state,
    this.sequence,
    this.sessionId,
    this.userMessageId,
    this.assistantMessageId,
    this.errorCode,
    this.runId,
    this.groupId,
  });

  final String clientMessageId;
  final String state;
  final int? sequence;
  final String? sessionId;
  final String? userMessageId;
  final String? assistantMessageId;
  final String? errorCode;
  final String? runId;
  final String? groupId;

  factory GatewaySubmissionReceipt.fromJson(Map<String, dynamic> json) {
    return GatewaySubmissionReceipt(
      clientMessageId: json['client_message_id'] as String,
      state: (json['state'] as String?) ?? 'queued',
      sequence: (json['sequence'] as num?)?.toInt(),
      sessionId: json['session_id'] as String?,
      userMessageId: json['user_message_id'] as String?,
      assistantMessageId: json['assistant_message_id'] as String?,
      errorCode: json['error_code'] as String?,
      runId: json['run_id'] as String?,
      groupId: json['group_id'] as String?,
    );
  }
}

class GatewayPendingMessage {
  const GatewayPendingMessage({
    required this.clientMessageId,
    required this.text,
    required this.createdAtMs,
    required this.state,
    this.attachments = const [],
    this.sequence,
    this.errorCode,
    this.beforeMessageId,
    this.quote,
    this.hidden = false,
  });

  final String clientMessageId;
  final String text;
  final int createdAtMs;
  final String state;
  final bool hidden;
  final List<GatewayAttachment> attachments;
  final int? sequence;
  final String? errorCode;
  final String? beforeMessageId;
  final Map<String, dynamic>? quote;

  GatewayPendingMessage copyWith({
    String? state,
    bool? hidden,
    int? sequence,
    String? errorCode,
    String? beforeMessageId,
  }) {
    return GatewayPendingMessage(
      clientMessageId: clientMessageId,
      text: text,
      createdAtMs: createdAtMs,
      state: state ?? this.state,
      hidden: hidden ?? this.hidden,
      attachments: attachments,
      sequence: sequence ?? this.sequence,
      errorCode: errorCode ?? this.errorCode,
      beforeMessageId: beforeMessageId ?? this.beforeMessageId,
      quote: quote,
    );
  }

  factory GatewayPendingMessage.fromJson(Map<String, dynamic> json) {
    final rawAtt = (json['attachments'] as List<dynamic>?) ?? const [];
    return GatewayPendingMessage(
      clientMessageId: json['client_message_id'] as String,
      text: json['text'] as String,
      createdAtMs: (json['created_at'] as num).toInt(),
      state: json['state'] as String,
      hidden: json['hidden'] == true,
      attachments: rawAtt
          .whereType<Map<String, dynamic>>()
          .map(GatewayAttachment.fromJson)
          .toList(),
      sequence: (json['sequence'] as num?)?.toInt(),
      errorCode: json['error_code'] as String?,
      beforeMessageId: json['before_message_id'] as String?,
      quote: json['quote'] is Map<String, dynamic>
          ? json['quote'] as Map<String, dynamic>
          : null,
    );
  }

  Map<String, dynamic> toJson() => {
    'client_message_id': clientMessageId,
    'text': text,
    'created_at': createdAtMs,
    'state': state,
    'hidden': hidden,
    'attachments': attachments.map((a) => a.toJson()).toList(),
    'sequence': sequence,
    'error_code': errorCode,
    'before_message_id': beforeMessageId,
    'quote': quote,
  };
}

class GatewayStreamEvent {
  const GatewayStreamEvent({
    required this.type,
    required this.payload,
    this.id,
  });

  final String type;
  final Map<String, dynamic> payload;
  final String? id;
}
