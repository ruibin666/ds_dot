import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:flutter/foundation.dart';

import '../gateway/gateway_client.dart';
import '../gateway/gateway_models.dart';

class LibraryFile {
  LibraryFile.fromAttachment(GatewayAttachment attachment, {required this.kind})
    : id = attachment.attachmentId,
      name = attachment.name,
      source = 'attachment',
      mediaType = attachment.mediaType,
      size = attachment.size,
      updated = null,
      path = null,
      attachmentId = attachment.attachmentId;

  LibraryFile.fromJson(Map<String, dynamic> json)
    : id = json['id'] as String,
      name = json['name'] as String,
      source = json['source'] as String,
      kind = json['kind'] as String,
      mediaType = json['media_type'] as String,
      size = json['size'] as int,
      updated = DateTime.tryParse(json['updated_at'] as String),
      path = json['relative_path'] as String?,
      attachmentId = json['attachment_id'] as String?;
  final String id, name, source, kind, mediaType;
  final int size;
  final DateTime? updated;
  final String? path, attachmentId;
  String get icon => switch (kind) {
    'image' => 'file-image',
    'code' => 'file-code',
    'sheet' => 'file-xls',
    'slides' => 'file-ppt',
    'video' => 'file-video',
    'audio' => 'file-audio',
    'document' => mediaType == 'application/pdf' ? 'file-pdf' : 'file-text',
    _ => 'file',
  };
  String get sizeLabel => size < 1024
      ? '$size B'
      : size < 1024 * 1024
      ? '${(size / 1024).toStringAsFixed(0)} KB'
      : '${(size / (1024 * 1024)).toStringAsFixed(1)} MB';
  String get dateLabel {
    final d = updated?.toLocal();
    if (d == null) return tr('时间未知');
    return '${d.year}/${d.month.toString().padLeft(2, '0')}/${d.day.toString().padLeft(2, '0')}';
  }

  String get subtitle =>
      '${source == 'workspace' ? tr('工作区') : tr('对话附件')} · $sizeLabel · $dateLabel';
  bool get isText =>
      const [
        'txt',
        'log',
        'md',
        'markdown',
        'mdx',
      ].contains(name.split('.').last.toLowerCase()) ||
      mediaType.startsWith('text/') ||
      kind == 'code' ||
      mediaType == 'application/json';
}

class LibraryController extends ChangeNotifier {
  LibraryController(this.client);
  final GatewayClient client;
  List<LibraryFile> files = [];
  bool loading = false;
  String? error;
  String query = '', category = 'all';
  bool grid = true;
  void toggleLayout() {
    grid = !grid;
    notifyListeners();
  }

  bool _disposed = false;
  List<LibraryFile> get visible => files.where((f) {
    final matches =
        category == 'all' ||
        (category == 'document'
            ? ['document', 'sheet', 'slides', 'code'].contains(f.kind)
            : category == 'other'
            ? ['video', 'audio', 'other'].contains(f.kind)
            : f.kind == category);
    return matches && f.name.toLowerCase().contains(query.trim().toLowerCase());
  }).toList();
  void search(String value) {
    query = value;
    notifyListeners();
  }

  void filter(String value) {
    category = value;
    notifyListeners();
  }

  Future<void> load() async {
    if (loading) return;
    loading = true;
    error = null;
    notifyListeners();
    try {
      final result = await client.readLibraryFiles();
      if (_disposed) return;
      files = (result['items'] as List)
          .map((v) => LibraryFile.fromJson(v as Map<String, dynamic>))
          .toList();
    } catch (_) {
      if (!_disposed) error = tr('文件加载失败');
    } finally {
      loading = false;
      if (!_disposed) notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
