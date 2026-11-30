import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../chat/widgets/attachment_type_icon.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../gateway/gateway_client.dart';
import '../gateway/gateway_exception.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';
import 'search_models.dart';
import 'unified_search_controller.dart';

Future<SearchTarget?> showSearchDialog(
  BuildContext context,
  GatewayClient client,
) {
  FocusScope.of(context).unfocus();
  return showAppCardDialog<SearchTarget>(
    context,
    elevation: 18,
    alignment: Alignment.topCenter,
    barrierColor: Colors.black.withValues(alpha: .28),
    insetPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 20),
    builder: (_) => _SearchDialog(client: client),
  );
}

class _SearchDialog extends StatefulWidget {
  const _SearchDialog({required this.client});
  final GatewayClient client;
  @override
  State<_SearchDialog> createState() => _SearchDialogState();
}

class _SearchDialogState extends State<_SearchDialog> {
  late final _search = UnifiedSearchController(widget.client);
  final _input = TextEditingController();

  @override
  void dispose() {
    _search.dispose();
    _input.dispose();
    super.dispose();
  }

  void _query(String value) => _search.search(value, scope: _search.scope);

  String get _errorMessage {
    final error = _search.error;
    if (error is GatewayException) {
      if (error.code == 'search_cursor_expired') return tr('内容已更新，请重新搜索');
      if (error.httpStatus == 404) return tr('搜索服务需要更新');
      if (error.state == GatewayAccountState.loginRequired) {
        return tr('请连接服务后重试');
      }
    }
    return tr('搜索暂时不可用，请重试');
  }

  Widget _results(SettingsStyle style) {
    final items = _search.items;
    if (_search.query.isEmpty) {
      return const SizedBox.shrink();
    }
    if (items.isEmpty) {
      if (_search.loading) {
        return Center(child: CircularProgressIndicator(color: style.ink));
      }
      if (_search.error != null) {
        return Center(
          child: TextButton(
            onPressed: () => unawaited(_search.refresh()),
            child: Text(_errorMessage, textAlign: TextAlign.center),
          ),
        );
      }
      return Center(child: Text(tr('没有找到相关内容'), style: style.caption));
    }
    final footer = _search.loading || _search.hasMore || _search.error != null;
    return ListView.builder(
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      padding: EdgeInsets.zero,
      itemExtent: 76,
      itemCount: items.length + (footer ? 1 : 0),
      itemBuilder: (context, index) {
        if (index == items.length) {
          if (_search.loading) {
            return Padding(
              padding: const EdgeInsets.all(16),
              child: Center(
                child: SizedBox(
                  width: 20,
                  height: 20,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: style.ink,
                  ),
                ),
              ),
            );
          }
          return TextButton(
            onPressed: () => unawaited(_search.loadMore()),
            child: Text(_search.error != null ? tr('加载失败，点击重试') : tr('加载更多')),
          );
        }
        final hit = items[index];
        final target = hit.target;
        final icon = switch (hit.kind) {
          SearchScope.message => 'chat-circle',
          SearchScope.file => 'file',
          _ => 'sliders-horizontal',
        };
        return SettingsRow(
          icon: icon,
          leading: target is FileSearchTarget
              ? AttachmentTypeIcon(
                  name: target.file.name,
                  mime: target.file.mediaType,
                  size: 28,
                )
              : PhosphorIcon(icon, size: 24, color: style.icon),
          label: hit.kind == SearchScope.file ? hit.title : tr(hit.title),
          subtitle: hit.snippet.isEmpty
              ? tr('资料库')
              : hit.kind == SearchScope.setting
              ? hit.snippet.split(' / ').map(tr).join(' / ')
              : hit.snippet,
          rowHeight: 76,
          showChevron: false,
          onTap: () {
            FocusScope.of(context).unfocus();
            Navigator.of(context).pop(target);
          },
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final style = SettingsStyle.of(context);
    return ListenableBuilder(
      listenable: _search,
      builder: (context, _) {
        // Two header rows, then at most four result rows. The top anchor
        // stays fixed when results arrive or the keyboard opens/closes.
        final footer =
            _search.loading || _search.hasMore || _search.error != null;
        final rows = _search.query.isEmpty
            ? 0
            : _search.items.isEmpty
            ? 1
            : (_search.items.length + (footer ? 1 : 0)).clamp(1, 4);
        return SizedBox(
          width: 380,
          height: 104 + rows * 76.0,
          child: Column(
            children: [
              SizedBox(
                height: 60,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 4, 0),
                  child: Row(
                    children: [
                      PhosphorIcon(
                        'magnifying-glass',
                        size: 22,
                        color: style.secondary,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: TextField(
                          controller: _input,
                          autofocus: true,
                          maxLength: 200,
                          style: style.rowLabel,
                          textInputAction: TextInputAction.search,
                          onChanged: _query,
                          onSubmitted: (_) {
                            FocusScope.of(context).unfocus();
                            unawaited(_search.refresh());
                          },
                          decoration: InputDecoration(
                            hintText: tr('搜索对话、文件、设置'),
                            counterText: '',
                            border: InputBorder.none,
                          ),
                        ),
                      ),
                      if (_search.query.isNotEmpty)
                        PhosphorButton(
                          icon: 'x',
                          label: tr('清空搜索'),
                          color: style.secondary,
                          onPressed: () {
                            _input.clear();
                            _query('');
                          },
                        ),
                      TextButton(
                        onPressed: () => Navigator.of(context).pop(),
                        child: Text(tr('取消'), style: style.caption),
                      ),
                    ],
                  ),
                ),
              ),
              SizedBox(
                height: 44,
                child: Row(
                  children: [
                    for (final entry in {
                      SearchScope.all: tr('全部'),
                      SearchScope.message: tr('对话'),
                      SearchScope.file: tr('文件'),
                      SearchScope.setting: tr('设置'),
                    }.entries)
                      Expanded(
                        child: Semantics(
                          selected: _search.scope == entry.key,
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 4),
                            child: TextButton(
                              style: TextButton.styleFrom(
                                foregroundColor: _search.scope == entry.key
                                    ? style.ink
                                    : style.secondary,
                                backgroundColor: _search.scope == entry.key
                                    ? style.avatarBg
                                    : Colors.transparent,
                                shape: const StadiumBorder(),
                              ),
                              onPressed: () =>
                                  _search.search(_input.text, scope: entry.key),
                              child: Text(entry.value),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              if (rows > 0) Expanded(child: _results(style)),
            ],
          ),
        );
      },
    );
  }
}
