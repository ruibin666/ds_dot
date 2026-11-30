import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:flutter/services.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';

/// GFM Markdown renderer matching Electron `MessageMarkdown.tsx` & `styles.css`:
/// bold, italic, strikethrough, inline code, fenced code blocks with copy,
/// headings, bullet/ordered lists, blockquotes, horizontal rules, and tables.
class MessageMarkdownView extends StatefulWidget {
  const MessageMarkdownView({
    super.key,
    required this.text,
    required this.textColor,
    this.readingMode = false,
    this.collapseLongText = false,
  });

  final String text;
  final Color textColor;
  final bool readingMode;
  final bool collapseLongText;

  @override
  State<MessageMarkdownView> createState() => _MessageMarkdownViewState();
}

class _MessageMarkdownViewState extends State<MessageMarkdownView> {
  String get text => widget.text;
  Color get textColor => widget.textColor;
  bool get readingMode => widget.readingMode;
  late List<md.Node> _nodes;
  bool _expanded = false;

  @override
  void initState() {
    super.initState();
    _parse();
  }

  @override
  void didUpdateWidget(MessageMarkdownView old) {
    super.didUpdateWidget(old);
    if (old.text != text) {
      _expanded = false;
      _parse();
    }
  }

  void _parse() {
    _nodes = md.Document(
      extensionSet: md.ExtensionSet.gitHubFlavored,
      encodeHtml: false,
    ).parseLines(text.replaceAll('\r\n', '\n').split('\n'));
  }

  @override
  Widget build(BuildContext context) {
    if (widget.collapseLongText) {
      final preview = _nodes.map(_previewText).join('\n').trim();
      return LayoutBuilder(
        builder: (context, constraints) {
          final painter = TextPainter(
            text: TextSpan(text: preview, style: _baseStyle),
            maxLines: 8,
            textDirection: Directionality.of(context),
            textScaler: MediaQuery.textScalerOf(context),
          )..layout(maxWidth: constraints.maxWidth);
          final isLong = painter.didExceedMaxLines;
          painter.dispose();
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (isLong && !_expanded)
                Text(
                  preview,
                  style: _baseStyle,
                  maxLines: 8,
                  overflow: TextOverflow.ellipsis,
                )
              else
                _buildMarkdown(context),
              if (isLong)
                TextButton(
                  style: TextButton.styleFrom(
                    foregroundColor: ChatPalette.of(context).accent,
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    minimumSize: const Size(48, 40),
                    alignment: Alignment.centerLeft,
                  ),
                  onPressed: () => setState(() => _expanded = !_expanded),
                  child: Text(_expanded ? tr('收起') : tr('查看更多')),
                ),
            ],
          );
        },
      );
    }
    return _buildMarkdown(context);
  }

  String _previewText(md.Node node) {
    if (node is! md.Element) return node.textContent;
    if (node.tag == 'br') return '\n';
    final content = (node.children ?? const <md.Node>[])
        .map(_previewText)
        .join();
    return const {
          'p',
          'li',
          'tr',
          'pre',
          'blockquote',
          'h1',
          'h2',
          'h3',
          'h4',
          'h5',
          'h6',
        }.contains(node.tag)
        ? '$content\n'
        : content;
  }

  Widget _buildMarkdown(BuildContext context) {
    final nodes = _nodes;
    if (nodes.isEmpty) {
      return Text(
        text.trim(),
        style: TextStyle(fontSize: 14, height: 1.5, color: textColor),
      );
    }

    final blocks = <Widget>[];
    for (var i = 0; i < nodes.length; i++) {
      final node = nodes[i];
      final widget = _buildBlock(context, node);
      if (widget == null) continue;
      final isHeading =
          node is md.Element &&
          const {'h1', 'h2', 'h3', 'h4', 'h5', 'h6'}.contains(node.tag);
      final prevHeading =
          i > 0 &&
          nodes[i - 1] is md.Element &&
          const {
            'h1',
            'h2',
            'h3',
            'h4',
            'h5',
            'h6',
          }.contains((nodes[i - 1] as md.Element).tag);
      final topGap = blocks.isEmpty
          ? 0.0
          : isHeading
          ? (readingMode ? 30.0 : 12.0)
          : prevHeading
          ? (readingMode ? 10.0 : 4.0)
          : (readingMode ? 16.0 : 8.0);
      blocks.add(
        Padding(
          padding: EdgeInsets.only(top: topGap),
          child: widget,
        ),
      );
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: blocks,
    );
  }

  TextStyle get _baseStyle => TextStyle(
    fontSize: readingMode ? 17 : 14,
    height: readingMode ? 1.85 : 1.52,
    color: textColor,
  );

  Widget? _buildBlock(BuildContext context, md.Node node) {
    if (node is md.Text) {
      final t = node.text.trim();
      if (t.isEmpty) return null;
      return Text(t, style: _baseStyle);
    }
    if (node is! md.Element) return null;

    final isDark = Theme.of(context).brightness == Brightness.dark;
    final codeBg = isDark ? const Color(0x14FFFFFF) : const Color(0x0A000000);

    switch (node.tag) {
      case 'p':
        return Text.rich(
          TextSpan(
            style: _baseStyle,
            children: _buildInlines(node.children ?? const [], codeBg),
          ),
        );
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        final large = node.tag == 'h1' || node.tag == 'h2';
        return Text.rich(
          TextSpan(
            style: _baseStyle.copyWith(
              fontSize: readingMode ? (large ? 23 : 20) : (large ? 15 : 14),
              fontWeight: readingMode ? FontWeight.w700 : FontWeight.w600,
            ),
            children: _buildInlines(node.children ?? const [], codeBg),
          ),
        );
      case 'blockquote':
        return Container(
          padding: const EdgeInsets.only(left: 11),
          decoration: BoxDecoration(
            border: Border(
              left: BorderSide(
                color: textColor.withValues(alpha: 0.45),
                width: 2,
              ),
            ),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              for (final child in node.children ?? const <md.Node>[])
                ?_buildBlock(context, child),
            ],
          ),
        );
      case 'ul':
      case 'ol':
        final ordered = node.tag == 'ol';
        final items = (node.children ?? const <md.Node>[])
            .whereType<md.Element>()
            .where((e) => e.tag == 'li')
            .toList();
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (var i = 0; i < items.length; i++)
              Padding(
                padding: EdgeInsets.only(top: i == 0 ? 0 : 5),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    SizedBox(
                      width: ordered ? 20 : 14,
                      child: Text(
                        ordered ? '${i + 1}.' : '•',
                        style: _baseStyle.copyWith(fontWeight: FontWeight.w600),
                      ),
                    ),
                    Expanded(
                      child: _buildListItemContent(
                        context,
                        items[i].children ?? const [],
                        codeBg,
                      ),
                    ),
                  ],
                ),
              ),
          ],
        );
      case 'pre':
        final codeEl = (node.children ?? const <md.Node>[])
            .whereType<md.Element>()
            .firstOrNull;
        final rawCode = (codeEl?.textContent ?? node.textContent).replaceFirst(
          RegExp(r'\n$'),
          '',
        );
        final cls = codeEl?.attributes['class'] ?? '';
        final lang = cls.startsWith('language-') ? cls.substring(9) : 'code';
        return _CodeBlockView(
          language: lang.isEmpty ? 'code' : lang,
          code: rawCode,
          background: codeBg,
          textColor: textColor,
        );
      case 'hr':
        return Divider(
          height: 12,
          thickness: 1,
          color: textColor.withValues(alpha: 0.2),
        );
      case 'table':
        return _buildTable(context, node, codeBg);
      default:
        return Text.rich(
          TextSpan(
            style: _baseStyle,
            children: _buildInlines(node.children ?? const [], codeBg),
          ),
        );
    }
  }

  Widget _buildListItemContent(
    BuildContext context,
    List<md.Node> children,
    Color codeBg,
  ) {
    final hasBlockChild = children.any(
      (c) =>
          c is md.Element &&
          const {'p', 'ul', 'ol', 'pre', 'blockquote'}.contains(c.tag),
    );
    if (!hasBlockChild) {
      return Text.rich(
        TextSpan(style: _baseStyle, children: _buildInlines(children, codeBg)),
      );
    }
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [for (final child in children) ?_buildBlock(context, child)],
    );
  }

  Widget _buildTable(BuildContext context, md.Element table, Color codeBg) {
    final colors = ChatPalette.of(context);
    final rows = <TableRow>[];
    for (final section
        in (table.children ?? const <md.Node>[]).whereType<md.Element>()) {
      final isHead = section.tag == 'thead';
      for (final tr
          in (section.children ?? const <md.Node>[]).whereType<md.Element>()) {
        final cells = (tr.children ?? const <md.Node>[])
            .whereType<md.Element>()
            .map(
              (cell) => Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                child: Text.rich(
                  TextSpan(
                    style: _baseStyle.copyWith(
                      fontSize: 13,
                      fontWeight: isHead ? FontWeight.w600 : FontWeight.w400,
                    ),
                    children: _buildInlines(cell.children ?? const [], codeBg),
                  ),
                ),
              ),
            )
            .toList();
        if (cells.isNotEmpty) rows.add(TableRow(children: cells));
      }
    }
    if (rows.isEmpty) return const SizedBox.shrink();
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Table(
        defaultColumnWidth: const IntrinsicColumnWidth(),
        border: TableBorder.all(color: colors.rule),
        children: rows,
      ),
    );
  }

  List<InlineSpan> _buildInlines(List<md.Node> nodes, Color codeBg) {
    final spans = <InlineSpan>[];
    for (final node in nodes) {
      if (node is md.Text) {
        spans.add(TextSpan(text: node.text));
      } else if (node is md.Element) {
        switch (node.tag) {
          case 'strong':
            spans.add(
              TextSpan(
                style: const TextStyle(fontWeight: FontWeight.w600),
                children: _buildInlines(node.children ?? const [], codeBg),
              ),
            );
          case 'em':
            spans.add(
              TextSpan(
                style: const TextStyle(fontStyle: FontStyle.italic),
                children: _buildInlines(node.children ?? const [], codeBg),
              ),
            );
          case 'del':
            spans.add(
              TextSpan(
                style: const TextStyle(decoration: TextDecoration.lineThrough),
                children: _buildInlines(node.children ?? const [], codeBg),
              ),
            );
          case 'code':
            spans.add(
              WidgetSpan(
                alignment: PlaceholderAlignment.baseline,
                baseline: TextBaseline.alphabetic,
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 4,
                    vertical: 1,
                  ),
                  decoration: BoxDecoration(
                    color: codeBg,
                    borderRadius: BorderRadius.circular(4),
                  ),
                  child: Text(
                    node.textContent,
                    style: TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 12.5,
                      color: textColor,
                    ),
                  ),
                ),
              ),
            );
          case 'a':
            spans.add(
              TextSpan(
                style: const TextStyle(
                  decoration: TextDecoration.underline,
                  decorationThickness: 1,
                ),
                children: _buildInlines(node.children ?? const [], codeBg),
              ),
            );
          case 'br':
            spans.add(const TextSpan(text: '\n'));
          default:
            spans.addAll(_buildInlines(node.children ?? const [], codeBg));
        }
      }
    }
    return spans;
  }
}

class _CodeBlockView extends StatefulWidget {
  const _CodeBlockView({
    required this.language,
    required this.code,
    required this.background,
    required this.textColor,
  });

  final String language;
  final String code;
  final Color background;
  final Color textColor;

  @override
  State<_CodeBlockView> createState() => _CodeBlockViewState();
}

class _CodeBlockViewState extends State<_CodeBlockView> {
  bool _copied = false;

  void _copy() {
    Clipboard.setData(ClipboardData(text: widget.code));
    setState(() => _copied = true);
    Future<void>.delayed(const Duration(milliseconds: 1400), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: widget.background,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(10, 6, 6, 2),
            child: Row(
              children: [
                Text(
                  widget.language,
                  style: TextStyle(
                    fontSize: 11.5,
                    color: widget.textColor.withValues(alpha: 0.65),
                  ),
                ),
                const Spacer(),
                GestureDetector(
                  onTap: _copy,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 6,
                      vertical: 2,
                    ),
                    child: Text(
                      _copied ? tr('已复制') : tr('复制'),
                      style: TextStyle(
                        fontSize: 11.5,
                        color: widget.textColor.withValues(alpha: 0.72),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(10, 2, 10, 10),
            child: Text(
              widget.code,
              style: TextStyle(
                fontFamily: 'monospace',
                fontSize: 12.5,
                height: 1.5,
                color: widget.textColor,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
