import 'package:material_ui/material_ui.dart';

import 'phosphor_icon.dart';

// Shared with Electron AttachmentTypeIcon.tsx and styles.css color roles.
const _types = <String, (String, List<String>, List<String>, int, int)>{
  'word': (
    'file-doc',
    ['doc', 'docx', 'odt'],
    [
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
    0xFF2563C5,
    0xFF75AAFF,
  ),
  'pdf': ('file-pdf', ['pdf'], ['application/pdf'], 0xFFD3333D, 0xFFFF7C84),
  'sheet': (
    'file-xls',
    ['xls', 'xlsx', 'csv', 'ods'],
    [
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
    0xFF18804B,
    0xFF61CE94,
  ),
  'slides': (
    'file-ppt',
    ['ppt', 'pptx', 'odp'],
    [
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
    0xFFC75924,
    0xFFFFAD7D,
  ),
  'markdown': (
    'file-md',
    ['md', 'mdx', 'markdown'],
    ['text/markdown'],
    0xFF6655BD,
    0xFFB3A3FF,
  ),
  'image': (
    'file-image',
    ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic', 'avif'],
    ['image/'],
    0xFF197E91,
    0xFF6AC9DA,
  ),
  'archive': (
    'file-zip',
    ['zip', 'rar', '7z', 'tar', 'gz'],
    ['application/zip'],
    0xFF9A701B,
    0xFFE4BF67,
  ),
  'code': (
    'file-code',
    [
      'js',
      'ts',
      'jsx',
      'tsx',
      'py',
      'json',
      'html',
      'css',
      'sh',
      'sql',
      'rs',
      'go',
      'java',
      'c',
      'cpp',
    ],
    ['application/json'],
    0xFF6655BD,
    0xFFB3A3FF,
  ),
  'audio': (
    'file-audio',
    ['mp3', 'wav', 'm4a', 'ogg', 'flac'],
    ['audio/'],
    0xFFA64485,
    0xFFED95D0,
  ),
  'video': (
    'file-video',
    ['mp4', 'mov', 'webm', 'mkv'],
    ['video/'],
    0xFFA64485,
    0xFFED95D0,
  ),
  'text': (
    'file-text',
    ['txt', 'rtf', 'log'],
    ['text/plain'],
    0xFF505A68,
    0xFFA9ADB5,
  ),
};
String attachmentKind(String name, String mime) {
  final extension = name.split('.').last.toLowerCase();
  for (final e in _types.entries) {
    if (e.value.$2.contains(extension)) return e.key;
  }
  for (final e in _types.entries) {
    if (e.value.$3.any(
      (m) => m.endsWith('/') ? mime.startsWith(m) : mime == m,
    )) {
      return e.key;
    }
  }
  return 'text';
}

bool isRasterAttachment(String name) =>
    RegExp(r'\.(png|jpe?g|gif|webp)$', caseSensitive: false).hasMatch(name);
String formatAttachmentSize(int size) => size < 1024
    ? '$size B'
    : size < 1024 * 1024
    ? '${(size / 1024).toStringAsFixed(1)} KB'
    : '${(size / (1024 * 1024)).toStringAsFixed(1)} MB';

class AttachmentTypeIcon extends StatelessWidget {
  const AttachmentTypeIcon({
    super.key,
    required this.name,
    required this.mime,
    this.size = 36,
  });
  final String name;
  final String mime;
  final double size;
  @override
  Widget build(BuildContext context) {
    final spec = _types[attachmentKind(name, mime)]!;
    final dark = Theme.of(context).brightness == Brightness.dark;
    return PhosphorIcon(
      spec.$1,
      size: size,
      color: Color(dark ? spec.$5 : spec.$4),
    );
  }
}
