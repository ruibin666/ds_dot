import '../library/library_controller.dart';

enum SearchScope { all, message, file, setting }

sealed class SearchTarget {
  const SearchTarget();
  factory SearchTarget.fromJson(Map<String, dynamic> json) =>
      switch (json['type']) {
        'message' => MessageSearchTarget(
          botId: json['bot_id'] as String,
          messageId: json['message_id'] as String,
          groupId: json['group_id'] as String?,
          sessionId: json['session_id'] as String?,
        ),
        'file' => FileSearchTarget(
          botId: json['bot_id'] as String,
          file: LibraryFile.fromJson(json['file'] as Map<String, dynamic>),
        ),
        'setting' => SettingSearchTarget(json['setting_id'] as String),
        _ => throw const FormatException('Unknown search target'),
      };
}

class MessageSearchTarget extends SearchTarget {
  const MessageSearchTarget({
    required this.botId,
    required this.messageId,
    this.groupId,
    this.sessionId,
  });
  final String botId, messageId;
  final String? groupId, sessionId;
}

class FileSearchTarget extends SearchTarget {
  const FileSearchTarget({required this.botId, required this.file});
  final String botId;
  final LibraryFile file;
}

class SettingSearchTarget extends SearchTarget {
  const SettingSearchTarget(this.settingId);
  final String settingId;
}

class SearchHit {
  SearchHit.fromJson(Map<String, dynamic> json)
    : id = json['id'] as String,
      kind = SearchScope.values.byName(json['kind'] as String),
      title = json['title'] as String,
      snippet = json['snippet'] as String,
      updatedAt = DateTime.tryParse(json['updated_at'] as String),
      target = SearchTarget.fromJson(json['target'] as Map<String, dynamic>);
  final String id, title, snippet;
  final SearchScope kind;
  final DateTime? updatedAt;
  final SearchTarget target;
}

class SearchPage {
  SearchPage.fromJson(Map<String, dynamic> json)
    : query = json['query'] as String,
      items = (json['items'] as List)
          .map((item) => SearchHit.fromJson(item as Map<String, dynamic>))
          .toList(),
      total = json['total'] as int,
      nextCursor = json['next_cursor'] as String?;
  final String query;
  final List<SearchHit> items;
  final int total;
  final String? nextCursor;
}
