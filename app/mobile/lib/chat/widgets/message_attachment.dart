import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../../gateway/gateway.dart';
import '../../library/library_controller.dart';
import '../../library/library_page.dart';
import '../chat_theme.dart';
import '../chat_motion.dart';
import 'phosphor_icon.dart';
import 'attachment_type_icon.dart';

class MessageAttachment extends StatefulWidget {
  const MessageAttachment({
    super.key,
    required this.file,
    required this.client,
    this.staged = false,
    this.onRemove,
  });
  final GatewayAttachment file;
  final GatewayClient client;
  final bool staged;
  final VoidCallback? onRemove;
  @override
  State<MessageAttachment> createState() => _MessageAttachmentState();
}

class _MessageAttachmentState extends State<MessageAttachment> {
  Uint8List? _bytes;
  bool _busy = false;
  bool get _isImage => isRasterAttachment(widget.file.name);
  @override
  void initState() {
    super.initState();
    if (_isImage) _load();
  }

  Future<void> _load() async {
    if (_busy) return;
    _busy = true;
    try {
      final bytes = await widget.client.downloadAttachment(widget.file);
      if (mounted) setState(() => _bytes = bytes);
    } catch (_) {
      /* Keep the file tile available for an explicit retry. */
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _open() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => LibraryPreviewPage(
          file: LibraryFile.fromAttachment(
            widget.file,
            kind: attachmentKind(widget.file.name, widget.file.mediaType),
          ),
          client: widget.client,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    return Semantics(
      label: tr("附件 {arg0}", [widget.file.name]),
      button: true,
      child: Container(
        width: _isImage ? 112 : 238,
        height: _isImage ? 112 : null,
        constraints: const BoxConstraints(minHeight: 64),
        decoration: BoxDecoration(
          color: colors.assistant,
          borderRadius: BorderRadius.circular(widget.staged ? 12 : 16),
          border: widget.staged ? Border.all(color: colors.rule) : null,
          boxShadow: widget.staged
              ? null
              : [
                  BoxShadow(
                    color: colors.shadow,
                    blurRadius: 8,
                    offset: const Offset(0, 2),
                  ),
                ],
        ),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          children: [
            SizedBox(
              width: double.infinity,
              height: _isImage ? 112 : null,
              child: GestureDetector(
                onTap: _open,
                child: _isImage
                    ? _bytes == null
                          ? Center(
                              child: AttachmentTypeIcon(
                                name: widget.file.name,
                                mime: widget.file.mediaType,
                              ),
                            )
                          : Image.memory(
                              _bytes!,
                              fit: BoxFit.cover,
                              alignment: Alignment.center,
                              gaplessPlayback: true,
                              // Decode proportionally before cropping the square preview.
                              cacheWidth:
                                  (112 * MediaQuery.devicePixelRatioOf(context))
                                      .round(),
                              errorBuilder: (_, _, _) => Center(
                                child: AttachmentTypeIcon(
                                  name: widget.file.name,
                                  mime: widget.file.mediaType,
                                ),
                              ),
                            )
                    : Padding(
                        padding: EdgeInsets.fromLTRB(
                          12,
                          10,
                          widget.staged ? 36 : 38,
                          10,
                        ),
                        child: Row(
                          children: [
                            AttachmentTypeIcon(
                              name: widget.file.name,
                              mime: widget.file.mediaType,
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Column(
                                mainAxisSize: MainAxisSize.min,
                                mainAxisAlignment: MainAxisAlignment.center,
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    widget.file.name,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 14,
                                      fontWeight: FontWeight.w500,
                                      color: colors.ink,
                                    ),
                                  ),
                                  const SizedBox(height: 4),
                                  Text(
                                    formatAttachmentSize(widget.file.size),
                                    style: TextStyle(
                                      fontSize: 11,
                                      color: colors.muted,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
              ),
            ),
            if (widget.onRemove != null)
              Positioned(
                top: 2,
                right: 2,
                child: SizedBox(
                  width: 28,
                  height: 28,
                  child: IconButton(
                    tooltip: tr("移除附件 {arg0}", [widget.file.name]),
                    padding: EdgeInsets.zero,
                    style: IconButton.styleFrom(
                      backgroundColor: colors.input.withValues(alpha: .94),
                    ),
                    onPressed: widget.onRemove,
                    icon: const PhosphorIcon('x', size: 14),
                  ),
                ),
              ),
            if (!widget.staged && !_isImage)
              Positioned(
                top: 16,
                right: 4,
                child: SizedBox(
                  width: 30,
                  height: 30,
                  child: IconButton(
                    tooltip: tr("打开 {arg0}", [widget.file.name]),
                    padding: EdgeInsets.zero,
                    onPressed: _open,
                    icon: PhosphorIcon(
                      'arrow-square-out',
                      size: 17,
                      color: colors.muted,
                    ),
                  ),
                ),
              ),
            if (_busy)
              const Positioned(
                bottom: 6,
                right: 6,
                child: ChatSkeleton(width: 32, height: 12),
              ),
          ],
        ),
      ),
    );
  }
}
