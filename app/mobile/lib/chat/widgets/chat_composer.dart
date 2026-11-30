import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';

import 'package:file_picker/file_picker.dart';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mime/mime.dart';

import '../../notices/chat_notice.dart';
import '../../notices/chat_toast.dart';
import '../../gateway/gateway.dart';
import '../chat_theme.dart';
import '../chat_motion.dart';
import 'phosphor_icon.dart';
import 'message_attachment.dart';
import 'attachment_type_icon.dart';

class ChatComposer extends StatefulWidget {
  const ChatComposer({
    super.key,
    required this.connected,
    required this.client,
    required this.onSend,
    required this.onExtrasChanged,
    this.quote,
    required this.onClearQuote,
    this.botName = '',
    this.focusNode,
    this.onJumpQuote,
    this.onOpenPlugins,
  });
  // 50 px input row + 2 px border + 10 px bottom spacing.
  static const double baseHeight = 62;

  final FocusNode? focusNode;
  final ValueChanged<String>? onJumpQuote;
  final VoidCallback? onOpenPlugins;
  final bool connected;
  final GatewayClient client;
  final Future<bool> Function(
    String,
    List<GatewayAttachment>,
    Map<String, dynamic>?,
  )
  onSend;
  final ValueChanged<double> onExtrasChanged;
  final Map<String, dynamic>? quote;
  final VoidCallback onClearQuote;
  final String botName;
  @override
  State<ChatComposer> createState() => _ChatComposerState();
}

class _ChatComposerState extends State<ChatComposer> {
  final _text = TextEditingController();
  final _picker = ImagePicker();
  final _extensionLink = LayerLink();
  final _files = <GatewayAttachment>[];
  bool _submitting = false;
  bool _uploading = false;
  bool get _canSend =>
      widget.connected &&
      !_submitting &&
      !_uploading &&
      (_text.text.trim().isNotEmpty || _files.isNotEmpty);

  @override
  void initState() {
    super.initState();
    unawaited(_recoverPicker());
  }

  Future<void> _recoverPicker() async {
    try {
      final lost = await _picker.retrieveLostData();
      if (!mounted || lost.isEmpty) return;
      for (final file in lost.files ?? <XFile>[]) {
        await _upload(file.path, file.name);
      }
    } catch (_) {
      /* No interrupted camera selection on this platform. */
    }
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  void _extras() => widget.onExtrasChanged(
    _files.isEmpty
        ? 0
        : _files.any((f) => isRasterAttachment(f.name))
        ? 124
        : 76,
  );

  Future<void> _upload(String path, String name) async {
    if (!mounted) return;
    if (_files.length >= 8) {
      if (mounted) showChatToast(context, ChatLocalNotice.attachmentCount);
      return;
    }
    setState(() => _uploading = true);
    try {
      final file = File(path);
      if (await file.length() > GatewayClient.maxAttachmentBytes) {
        if (mounted) showChatToast(context, ChatLocalNotice.attachmentSize);
        return;
      }
      final bytes = await file.readAsBytes();
      final attachment = await widget.client.uploadAttachment(
        GatewayUploadFile(
          name: name,
          mediaType:
              lookupMimeType(name, headerBytes: bytes) ??
              'application/octet-stream',
          bytes: bytes,
        ),
      );
      if (!mounted) return;
      setState(() => _files.add(attachment));
      _extras();
    } catch (_) {
      if (mounted) showChatToast(context, ChatLocalNotice.uploadFailed);
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _pick(String source) async {
    try {
      if (source == 'album') {
        final files = await _picker.pickMultiImage();
        for (final f in files) {
          await _upload(f.path, f.name);
        }
      } else if (source == 'camera') {
        final f = await _picker.pickImage(source: ImageSource.camera);
        if (f != null) await _upload(f.path, f.name);
      } else {
        final files = await FilePicker.pickFiles();
        for (final f in files) {
          if (f.path != null) await _upload(f.path!, f.name);
        }
      }
    } catch (_) {
      if (mounted) showChatToast(context, ChatLocalNotice.pickerUnavailable);
    }
  }

  Future<void> _extensions() async {
    final media = MediaQuery.of(context);
    final colors = ChatPalette.of(context);
    final width = (media.size.width - 32).clamp(200.0, 232.0);
    final selected = await showGeneralDialog<String>(
      context: context,
      barrierDismissible: true,
      requestFocus: false,
      barrierLabel: tr('关闭扩展菜单'),
      barrierColor: Colors.black.withValues(alpha: .08),
      transitionDuration: const Duration(milliseconds: 320),
      pageBuilder: (card, _, _) => Stack(
        children: [
          CompositedTransformFollower(
            link: _extensionLink,
            showWhenUnlinked: false,
            targetAnchor: Alignment.topLeft,
            followerAnchor: Alignment.bottomLeft,
            offset: const Offset(-4, -8),
            child: SizedBox(
              key: const ValueKey('extension-menu'),
              width: width,
              child: Material(
                color: colors.input,
                elevation: 8,
                shadowColor: colors.shadow,
                borderRadius: BorderRadius.circular(18),
                child: Padding(
                  padding: const EdgeInsets.all(6),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      for (final item in [
                        ('album', 'images', tr('相册')),
                        ('camera', 'camera', tr('拍照')),
                        ('files', 'file', tr('文件')),
                        if (widget.onOpenPlugins != null)
                          ('plugins', 'puzzle-piece', tr('插件')),
                      ])
                        InkWell(
                          borderRadius: BorderRadius.circular(12),
                          onTap:
                              item.$1 == 'plugins' ||
                                  (widget.connected && !_uploading)
                              ? () => Navigator.pop(card, item.$1)
                              : null,
                          child: SizedBox(
                            height: 48,
                            child: Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 12,
                              ),
                              child: Row(
                                children: [
                                  PhosphorIcon(
                                    item.$2,
                                    size: 22,
                                    color: colors.ink,
                                  ),
                                  const SizedBox(width: 14),
                                  Text(
                                    item.$3,
                                    style: TextStyle(
                                      fontSize: 15,
                                      color: colors.ink,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
      transitionBuilder: (_, animation, _, child) => FadeTransition(
        opacity: animation,
        child: SlideTransition(
          position: Tween(
            begin: const Offset(0, .025),
            end: Offset.zero,
          ).animate(CurvedAnimation(parent: animation, curve: chatSpringCurve)),
          child: child,
        ),
      ),
    );
    if (!mounted || selected == null) return;
    if (selected == 'plugins') {
      widget.onOpenPlugins?.call();
    } else {
      await _pick(selected);
    }
  }

  Future<void> _submit() async {
    if (!_canSend) return;
    final draft = _text.text;
    final files = List<GatewayAttachment>.of(_files);
    final quote = widget.quote;
    HapticFeedback.selectionClick();
    setState(() => _submitting = true);
    final accepted = await widget.onSend(draft, files, quote);
    if (!mounted) return;
    if (accepted) {
      if (_text.text == draft) _text.clear();
      _files.removeWhere(
        (f) => files.any((a) => a.attachmentId == f.attachmentId),
      );
      widget.onClearQuote();
      _extras();
    }
    setState(() => _submitting = false);
  }

  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 4),
        decoration: BoxDecoration(
          color: colors.input,
          border: Border.all(color: colors.rule),
          borderRadius: BorderRadius.circular(26),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (widget.quote != null)
              SizedBox(
                height: 38,
                child: Padding(
                  padding: const EdgeInsets.only(left: 12, top: 4),
                  child: Row(
                    children: [
                      PhosphorIcon(
                        'quote-open',
                        size: 18,
                        color: colors.accent,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: InkWell(
                          onTap: () => widget.onJumpQuote?.call(
                            widget.quote!['message_id'] as String? ?? '',
                          ),
                          child: Text(
                            widget.quote!['text'] as String? ?? '',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(color: colors.muted, fontSize: 12),
                          ),
                        ),
                      ),
                      SizedBox(
                        width: 36,
                        child: IconButton(
                          tooltip: tr('取消引用'),
                          onPressed: widget.onClearQuote,
                          icon: const PhosphorIcon('x', size: 16),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            if (_files.isNotEmpty)
              SizedBox(
                height: _files.any((f) => isRasterAttachment(f.name))
                    ? 124
                    : 76,
                child: ListView.separated(
                  padding: const EdgeInsets.fromLTRB(10, 8, 10, 4),
                  scrollDirection: Axis.horizontal,
                  itemCount: _files.length,
                  separatorBuilder: (_, _) => const SizedBox(width: 8),
                  itemBuilder: (context, i) => Align(
                    alignment: Alignment.topLeft,
                    child: MessageAttachment(
                      key: ValueKey(_files[i].attachmentId),
                      file: _files[i],
                      client: widget.client,
                      staged: true,
                      onRemove: () {
                        setState(() => _files.removeAt(i));
                        _extras();
                      },
                    ),
                  ),
                ),
              ),
            SizedBox(
              height: 50,
              child: Row(
                children: [
                  // A transparent hit target: no IconButton surface or white square.
                  Semantics(
                    button: true,
                    label: tr('扩展'),
                    child: CompositedTransformTarget(
                      link: _extensionLink,
                      child: InkResponse(
                        key: const ValueKey('extension-button'),
                        onTap: _extensions,
                        radius: 22,
                        child: SizedBox(
                          width: 44,
                          height: 44,
                          child: Center(
                            child: PhosphorIcon('plus', color: colors.muted),
                          ),
                        ),
                      ),
                    ),
                  ),
                  Expanded(
                    child: TextField(
                      controller: _text,
                      focusNode: widget.focusNode,
                      minLines: 1,
                      maxLines: 1,
                      textInputAction: TextInputAction.send,
                      onSubmitted: (_) => unawaited(_submit()),
                      onChanged: (_) => setState(() {}),
                      style: TextStyle(
                        fontSize: 15,
                        color: colors.ink,
                        height: 1.5,
                      ),
                      decoration: InputDecoration(
                        hintText: widget.botName.isEmpty
                            ? tr('发送消息')
                            : tr("问问{arg0}", [widget.botName]),
                        hintStyle: TextStyle(
                          color: colors.muted,
                          fontWeight: FontWeight.w400,
                        ),
                        border: InputBorder.none,
                        isDense: true,
                        contentPadding: const EdgeInsets.symmetric(
                          vertical: 12,
                        ),
                      ),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.all(4),
                    child: SizedBox(
                      width: 36,
                      height: 36,
                      child: _uploading
                          ? const Padding(
                              padding: EdgeInsets.all(8),
                              child: ChatSkeleton(width: 28, height: 28),
                            )
                          : ChatSpring(
                              press: _canSend,
                              child: IconButton(
                                tooltip: widget.connected
                                    ? tr('发送')
                                    : tr('正在连接'),
                                onPressed: _canSend
                                    ? () => unawaited(_submit())
                                    : null,
                                style: IconButton.styleFrom(
                                  padding: EdgeInsets.zero,
                                  backgroundColor: colors.accent,
                                  disabledBackgroundColor: colors.active,
                                ),
                                icon: PhosphorIcon(
                                  'arrow-up',
                                  size: 22,
                                  color: _canSend
                                      ? colors.onAccent
                                      : colors.muted,
                                ),
                              ),
                            ),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
