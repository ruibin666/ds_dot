import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:open_filex/open_filex.dart';
import 'package:pdfrx/pdfrx.dart';

import '../chat/widgets/message_markdown.dart';

import 'package:path_provider/path_provider.dart';

import '../gateway/gateway_client.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../chat/widgets/attachment_type_icon.dart';
import '../chat/widgets/chat_edge_fade.dart';
import '../chat/chat_theme.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';
import 'library_controller.dart';

class LibraryPage extends StatefulWidget {
  const LibraryPage({super.key, required this.client, this.controller});
  final GatewayClient client;
  final LibraryController? controller;
  @override
  State<LibraryPage> createState() => _LibraryPageState();
}

class _LibraryPageState extends State<LibraryPage> {
  late final LibraryController _controller =
      widget.controller ?? LibraryController(widget.client);
  @override
  void initState() {
    super.initState();
    if (widget.controller == null) unawaited(_controller.load());
  }

  @override
  void dispose() {
    if (widget.controller == null) _controller.dispose();
    super.dispose();
  }

  void _preview(LibraryFile file) {
    FocusScope.of(context).unfocus();
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => LibraryPreviewPage(file: file, client: widget.client),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final colors = ChatPalette.of(context);
    return Material(
      color: s.canvas,
      child: SafeArea(
        bottom: false,
        child: ListenableBuilder(
          listenable: _controller,
          builder: (context, _) {
            final files = _controller.visible;
            Widget contents;
            if (_controller.error != null) {
              contents = Center(
                child: TextButton(
                  onPressed: () => unawaited(_controller.load()),
                  child: Text(tr("{arg0}，点击重试", [_controller.error])),
                ),
              );
            } else if (files.isEmpty && !_controller.loading) {
              contents = Center(
                child: Text(
                  _controller.query.isEmpty && _controller.category == 'all'
                      ? tr('暂无文件')
                      : tr('没有匹配的文件'),
                  style: s.caption,
                ),
              );
            } else {
              contents = _controller.grid
                  ? GridView.builder(
                      key: const PageStorageKey('library-grid'),
                      padding: const EdgeInsets.fromLTRB(20, 112, 20, 88),
                      keyboardDismissBehavior:
                          ScrollViewKeyboardDismissBehavior.onDrag,
                      physics: const AlwaysScrollableScrollPhysics(),
                      gridDelegate:
                          const SliverGridDelegateWithFixedCrossAxisCount(
                            crossAxisCount: 2,
                            mainAxisSpacing: 16,
                            crossAxisSpacing: 16,
                            childAspectRatio: 1.18,
                          ),
                      itemCount: files.length,
                      itemBuilder: (context, index) {
                        final file = files[index];
                        return Container(
                          decoration: BoxDecoration(
                            color: s.canvas,
                            borderRadius: BorderRadius.circular(20),
                            border: Border.all(color: s.divider),
                            boxShadow: [
                              BoxShadow(
                                color: colors.shadow.withValues(alpha: .045),
                                blurRadius: 18,
                                offset: const Offset(0, 6),
                              ),
                            ],
                          ),
                          child: Material(
                            color: Colors.transparent,
                            child: InkWell(
                              borderRadius: BorderRadius.circular(20),
                              onTap: () => _preview(file),
                              child: Padding(
                                padding: const EdgeInsets.all(14),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      file.name,
                                      maxLines: 2,
                                      overflow: TextOverflow.ellipsis,
                                      style: s.rowLabel.copyWith(
                                        fontSize: 16,
                                        height: 1.25,
                                        fontWeight: FontWeight.w500,
                                      ),
                                    ),
                                    const Spacer(),
                                    AttachmentTypeIcon(
                                      name: file.name,
                                      mime: file.mediaType,
                                      size: 28,
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        );
                      },
                    )
                  : ListView.builder(
                      key: const PageStorageKey('library-list'),
                      padding: const EdgeInsets.only(top: 108, bottom: 88),
                      keyboardDismissBehavior:
                          ScrollViewKeyboardDismissBehavior.onDrag,
                      physics: const AlwaysScrollableScrollPhysics(),
                      itemCount: files.length,
                      itemBuilder: (context, index) {
                        final file = files[index];
                        return SettingsGroup(
                          children: [
                            SettingsRow(
                              icon: file.icon,
                              leading: AttachmentTypeIcon(
                                name: file.name,
                                mime: file.mediaType,
                                size: 34,
                              ),
                              rowHeight: 76,
                              labelStyle: s.rowLabel.copyWith(fontSize: 18),
                              label: file.name,
                              showChevron: false,
                              onTap: () => _preview(file),
                            ),
                          ],
                        );
                      },
                    );
            }
            return Stack(
              fit: StackFit.expand,
              children: [
                contents,
                const Positioned(
                  top: 0,
                  left: 0,
                  right: 0,
                  child: ChatEdgeFade(isTop: true, height: 132),
                ),
                const Positioned(
                  bottom: 0,
                  left: 0,
                  right: 0,
                  child: ChatEdgeFade(isTop: false, height: 100),
                ),
                Positioned(
                  top: 0,
                  left: 0,
                  right: 0,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Padding(
                        padding: const EdgeInsets.fromLTRB(20, 0, 12, 0),
                        child: Row(
                          children: [
                            Expanded(
                              child: Text(tr('资料库'), style: s.pageTitle),
                            ),
                            PhosphorButton(
                              icon: _controller.grid ? 'list' : 'squares-four',
                              label: _controller.grid
                                  ? tr('切换为列表')
                                  : tr('切换为卡片'),
                              color: s.icon,
                              onPressed: _controller.toggleLayout,
                            ),
                          ],
                        ),
                      ),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
                        child: SingleChildScrollView(
                          scrollDirection: Axis.horizontal,
                          child: Row(
                            children: [
                              for (final entry in {
                                'all': tr('全部'),
                                'document': tr('文档'),
                                'image': tr('图片'),
                                'other': tr('其他'),
                              }.entries)
                                Padding(
                                  padding: const EdgeInsets.only(right: 8),
                                  child: Semantics(
                                    selected: _controller.category == entry.key,
                                    child: TextButton(
                                      onPressed: () =>
                                          _controller.filter(entry.key),
                                      style: TextButton.styleFrom(
                                        foregroundColor:
                                            _controller.category == entry.key
                                            ? s.ink
                                            : s.secondary,
                                        backgroundColor:
                                            _controller.category == entry.key
                                            ? s.avatarBg
                                            : Colors.transparent,
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 16,
                                        ),
                                        minimumSize: const Size(0, 36),
                                        shape: const StadiumBorder(),
                                      ),
                                      child: Text(entry.value),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                      if (_controller.loading)
                        LinearProgressIndicator(
                          minHeight: 1,
                          color: s.ink,
                          backgroundColor: s.divider,
                        ),
                    ],
                  ),
                ),
                // Overlay the same fade and input geometry as the composer.
                Positioned(
                  left: 0,
                  right: 0,
                  bottom: 0,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      decoration: BoxDecoration(
                        color: colors.input,
                        border: Border.all(color: colors.rule),
                        borderRadius: BorderRadius.circular(26),
                      ),
                      child: SizedBox(
                        height: 50,
                        child: Row(
                          children: [
                            SizedBox(
                              width: 44,
                              height: 44,
                              child: Center(
                                child: PhosphorIcon(
                                  'magnifying-glass',
                                  color: colors.muted,
                                ),
                              ),
                            ),
                            Expanded(
                              child: TextField(
                                onChanged: _controller.search,
                                minLines: 1,
                                maxLines: 1,
                                textInputAction: TextInputAction.search,
                                onSubmitted: (_) =>
                                    FocusScope.of(context).unfocus(),
                                style: TextStyle(
                                  fontSize: 15,
                                  height: 1.5,
                                  color: colors.ink,
                                ),
                                decoration: InputDecoration(
                                  hintText: tr('搜索文件名'),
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
                            const SizedBox(width: 16),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}

class LibraryPreviewPage extends StatefulWidget {
  const LibraryPreviewPage({
    super.key,
    required this.file,
    required this.client,
  });
  final LibraryFile file;
  final GatewayClient client;
  @override
  State<LibraryPreviewPage> createState() => _LibraryPreviewPageState();
}

class _LibraryPreviewPageState extends State<LibraryPreviewPage> {
  File? _file;
  Directory? _folder;
  String? _text, _error;
  StreamIterator<String>? _lines;
  final _paragraphs = <String>[];
  final _pdf = PdfViewerController();
  final _imageTransform = TransformationController();
  bool _opening = false, _more = false, _reading = false, _shared = false;
  int _page = 1, _pageCount = 0;

  String get _extension => widget.file.name.split('.').last.toLowerCase();
  bool get _word => const ['doc', 'docx'].contains(_extension);
  bool get _markdown => const ['md', 'markdown', 'mdx'].contains(_extension);
  bool get _isPdf =>
      _extension == 'pdf' || widget.file.mediaType == 'application/pdf';

  @override
  void initState() {
    super.initState();
    unawaited(_load());
    unawaited(_cleanLegacyAttachments());
  }

  Future<void> _cleanLegacyAttachments() async {
    // Older chat previews wrote disposable copies here instead of the cache.
    // Keep recent copies available to external readers for one day.
    try {
      final documents = await getApplicationDocumentsDirectory();
      final root = Directory('${documents.path}/attachments');
      if (await root.exists()) await _cleanExpired(root);
    } on FileSystemException {
      // Retry cleanup when another preview opens.
    }
  }

  // External apps may still be reading a shared file after this page closes.
  // Keep those for one day; ordinary preview files are deleted on page disposal.
  Future<void> _cleanExpired(Directory root) async {
    await for (final entry in root.list()) {
      final stat = await entry.stat();
      if (DateTime.now().difference(stat.modified) > const Duration(days: 1)) {
        try {
          await entry.delete(recursive: true);
        } on FileSystemException {
          /* Cache already removed. */
        }
      }
    }
  }

  Future<void> _load() async {
    setState(() => _error = null);
    try {
      await _disposeFiles();
      _file = null;
      _text = null;
      _shared = false;
      if (_word) {
        final text = await widget.client.readLibraryDocumentText(
          source: widget.file.source,
          relativePath: widget.file.path,
          attachmentId: widget.file.attachmentId,
        );
        if (!mounted) return;
        _paragraphs.clear();
        _paragraphs.addAll(text.split(RegExp(r'\r?\n')));
        setState(() => _text = text);
        return;
      }
      final temp = await getTemporaryDirectory();
      final root = await Directory('${temp.path}/library-preview')
          .create(recursive: true);
      await _cleanExpired(root);
      final folder = await root.createTemp('preview-');
      _folder = folder;
      final name = widget.file.name.split(RegExp(r'[/\\]')).last;
      final file = File('${folder.path}/$name');
      await widget.client.downloadLibraryFileTo(
        source: widget.file.source,
        relativePath: widget.file.path,
        attachmentId: widget.file.attachmentId,
        destination: file,
      );
      if (!mounted) {
        if (await folder.exists()) await folder.delete(recursive: true);
        return;
      }
      _file = file;
      if (widget.file.isText) {
        await _lines?.cancel();
        _paragraphs.clear();
        _lines = StreamIterator(
          file
              .openRead()
              .transform(utf8.decoder)
              .transform(const LineSplitter()),
        );
        await _readMore();
      }
      if (mounted) setState(() {});
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = _word ? tr('文档无法读取，可使用其他应用打开') : tr('文件加载失败，请重试'),
        );
      }
    }
  }

  Future<void> _readMore() async {
    if (_reading) return;
    _reading = true;
    try {
      var hasNext = true;
      for (var i = 0; i < 300; i++) {
        hasNext = await _lines!.moveNext();
        if (!hasNext) break;
        _paragraphs.add(_lines!.current);
      }
      if (mounted) {
        setState(() {
          _more = hasNext;
          _text = _paragraphs.join('\n');
        });
      }
    } catch (_) {
      if (mounted) setState(() => _error = tr('文本无法解码，请使用其他应用打开'));
    } finally {
      _reading = false;
    }
  }

  Future<void> _open() async {
    if (_opening) return;
    setState(() => _opening = true);
    try {
      if (_file == null) {
        final temp = await getTemporaryDirectory();
        final root = await Directory('${temp.path}/library-preview')
            .create(recursive: true);
        await _cleanExpired(root);
        _folder = await root.createTemp('external-');
        final file = File(
          '${_folder!.path}/${widget.file.name.split(RegExp(r'[/\\]')).last}',
        );
        await widget.client.downloadLibraryFileTo(
          source: widget.file.source,
          destination: file,
          relativePath: widget.file.path,
          attachmentId: widget.file.attachmentId,
        );
        _file = file;
      }
      if (!mounted) {
        await _disposeFiles();
        return;
      }
      final result = await OpenFilex.open(
        _file!.path,
        type: widget.file.mediaType,
      );
      if (result.type != ResultType.done) throw StateError('open failed');
      _shared = true;
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(tr('无法打开，请确认手机已安装相应应用'))));
      }
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  Future<void> _disposeFiles() async {
    await _lines?.cancel();
    final folder = _folder;
    if (!_shared && folder != null && await folder.exists()) {
      try {
        await folder.delete(recursive: true);
      } on FileSystemException {
        /* Download may be finishing. */
      }
    }
  }

  @override
  void dispose() {
    _imageTransform.dispose();
    unawaited(_disposeFiles());
    super.dispose();
  }

  Widget _externalButton() => TextButton(
    onPressed: _opening ? null : _open,
    child: Text(tr('使用其他应用打开')),
  );

  @override
  Widget build(BuildContext context) {
    final f = widget.file, s = SettingsStyle.of(context);
    Widget body;
    if (_error != null) {
      body = Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(_error!, style: s.caption),
            TextButton(onPressed: _load, child: Text(tr('重试'))),
            _externalButton(),
          ],
        ),
      );
    } else if (_file == null && _text == null) {
      body = Center(child: CircularProgressIndicator(color: s.ink));
    } else if (_isPdf) {
      body = Column(
        children: [
          Expanded(
            child: PdfViewer.file(
              _file!.path,
              controller: _pdf,
              params: PdfViewerParams(
                backgroundColor: s.avatarBg,
                maxImageBytesCachedOnMemory: 32 * 1024 * 1024,
                errorBannerBuilder: (context, error, stack, document) => Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(tr('PDF 无法读取'), style: s.caption),
                      _externalButton(),
                    ],
                  ),
                ),
                onViewerReady: (document, controller) {
                  if (mounted) {
                    setState(() => _pageCount = document.pages.length);
                  }
                },
                onPageChanged: (page) {
                  if (mounted) setState(() => _page = page ?? 1);
                },
              ),
            ),
          ),
          SafeArea(
            top: false,
            child: SizedBox(
              height: 48,
              child: Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  PhosphorButton(
                    icon: 'caret-left',
                    label: tr('上一页'),
                    color: s.ink,
                    onPressed: () {
                      if (_page > 1) _pdf.goToPage(pageNumber: _page - 1);
                    },
                  ),
                  Text(
                    _pageCount == 0 ? tr('加载中') : '$_page / $_pageCount',
                    style: s.caption,
                  ),
                  PhosphorButton(
                    icon: 'caret-right',
                    label: tr('下一页'),
                    color: s.ink,
                    onPressed: () {
                      if (_page < _pageCount) {
                        _pdf.goToPage(pageNumber: _page + 1);
                      }
                    },
                  ),
                ],
              ),
            ),
          ),
        ],
      );
    } else if (f.kind == 'image') {
      body = LayoutBuilder(
        builder: (context, constraints) => GestureDetector(
          onDoubleTap: () => _imageTransform.value = Matrix4.identity(),
          child: InteractiveViewer(
            transformationController: _imageTransform,
            minScale: .5,
            maxScale: 5,
            child: SizedBox(
              width: constraints.maxWidth,
              height: constraints.maxHeight,
              child: f.mediaType == 'image/svg+xml'
                  ? SvgPicture.file(
                      _file!,
                      fit: BoxFit.contain,
                      errorBuilder: (_, _, _) =>
                          Center(child: _externalButton()),
                    )
                  : Image.file(
                      _file!,
                      fit: BoxFit.contain,
                      cacheWidth:
                          (constraints.maxWidth *
                                  MediaQuery.devicePixelRatioOf(context) *
                                  2)
                              .round(),
                      errorBuilder: (_, _, _) => Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(tr('图片无法解码'), style: s.caption),
                            _externalButton(),
                          ],
                        ),
                      ),
                    ),
            ),
          ),
        ),
      );
    } else if (_text != null) {
      body = SelectionArea(
        child: _markdown
            ? ListView(
                padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
                children: [
                  MessageMarkdownView(
                    text: _text!,
                    textColor: s.ink,
                    readingMode: true,
                  ),
                  if (_more)
                    TextButton(onPressed: _readMore, child: Text(tr('继续加载'))),
                ],
              )
            : ListView.builder(
                padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
                itemCount: _paragraphs.length + (_more ? 1 : 0),
                itemBuilder: (context, index) {
                  if (index == _paragraphs.length) {
                    return TextButton(
                      onPressed: _readMore,
                      child: Text(tr('继续加载')),
                    );
                  }
                  return Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Text(
                      _paragraphs[index],
                      style: s.rowLabel.copyWith(height: 1.65),
                    ),
                  );
                },
              ),
      );
    } else {
      body = Center(child: _externalButton());
    }
    return SettingsSubpage(
      title: f.name,
      actions: [
        PhosphorButton(
          icon: 'arrow-square-out',
          label: tr('使用其他应用打开'),
          color: s.icon,
          onPressed: _opening ? null : _open,
        ),
      ],
      body: SafeArea(top: false, child: body),
    );
  }
}
