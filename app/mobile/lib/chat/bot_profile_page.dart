import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'widgets/default_avatar.dart';

import 'dart:typed_data';

import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mime/mime.dart';

import '../gateway/gateway.dart';
import 'chat_theme.dart';
import 'widgets/phosphor_icon.dart';
import 'widgets/message_markdown.dart';

/// Mobile presentation of Electron's BotProfilePane, sharing Gateway data.
class BotProfilePage extends StatefulWidget {
  const BotProfilePage({
    super.key,
    required this.client,
    required this.name,
    this.avatar,
    required this.onChanged,
  });
  final GatewayClient client;
  final String name;
  final Uint8List? avatar;
  final void Function(String name, Uint8List? avatar) onChanged;
  @override
  State<BotProfilePage> createState() => _BotProfilePageState();
}

class _BotProfilePageState extends State<BotProfilePage> {
  late String _name = widget.name;
  late Uint8List? _avatar = widget.avatar;
  String _description = '', _instructions = '';
  Map<String, dynamic>? _memory;
  bool _loading = true, _uploading = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final profile = await widget.client.readProfile();
      if (!mounted) return;
      _apply(profile);
      final memory = await widget.client.readMemory();
      if (mounted) setState(() => _memory = memory);
    } catch (_) {
      if (mounted) setState(() => _error = tr('资料读取失败，请重试'));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _apply(Map<String, dynamic> p) {
    setState(() {
      _name = p['name'] as String? ?? _name;
      _description = p['description'] as String? ?? '';
      _instructions = p['customInstructions'] as String? ?? '';
    });
    widget.onChanged(_name, _avatar);
  }

  Future<void> _edit(
    String field,
    String title,
    String value,
    int limit,
  ) async {
    final updated = await editBotText(
      context,
      title: title,
      value: value,
      limit: limit,
      requiredValue: field == 'name',
      save: (text) async {
        final profile = await widget.client.saveProfile({field: text});
        if (mounted) _apply(profile);
      },
    );
    if (updated == true && mounted) setState(() {});
  }

  Future<void> _avatarPicker() async {
    if (_uploading) return;
    try {
      final file = await ImagePicker().pickImage(source: ImageSource.gallery);
      if (file == null || !mounted) return;
      setState(() => _uploading = true);
      final bytes = await file.readAsBytes();
      final type = lookupMimeType(file.path, headerBytes: bytes) ?? '';
      final profile = await widget.client.uploadBotAvatar(bytes, type);
      final botId = widget.client.pinnedIdentity?.bot.id;
      final avatar = botId == null
          ? null
          : await widget.client.downloadBotAvatar(botId);
      if (!mounted) return;
      setState(() => _avatar = avatar);
      _apply(profile);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              e is ArgumentError ? '${e.message}' : tr('头像修改失败，请重试'),
            ),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Widget _card(Widget child, {VoidCallback? onTap}) {
    final c = ChatPalette.of(context);
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(18),
        boxShadow: [
          BoxShadow(
            color: c.shadow.withValues(alpha: c.dark ? .4 : .13),
            blurRadius: 18,
            offset: const Offset(0, 5),
          ),
          BoxShadow(
            color: c.shadow.withValues(alpha: c.dark ? .2 : .05),
            blurRadius: 4,
            offset: const Offset(0, 1),
          ),
        ],
      ),
      child: Material(
        color: c.input,
        borderRadius: BorderRadius.circular(18),
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(18),
          child: Padding(padding: const EdgeInsets.all(14), child: child),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = ChatPalette.of(context);
    return Scaffold(
      backgroundColor: c.page,
      appBar: AppBar(
        backgroundColor: c.page,
        surfaceTintColor: Colors.transparent,
        leading: PhosphorButton(
          icon: 'arrow-left',
          label: tr('返回对话'),
          onPressed: () => Navigator.pop(context),
        ),
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 24),
          children: [
            Center(
              child: SizedBox(
                width: 88,
                height: 88,
                child: Stack(
                  children: [
                    Positioned.fill(
                      child: Material(
                        color: c.input,
                        elevation: 4,
                        shadowColor: c.shadow,
                        shape: const CircleBorder(),
                        clipBehavior: Clip.antiAlias,
                        child: _avatar == null
                            ? const DefaultAvatar(size: 88)
                            : Image.memory(_avatar!, fit: BoxFit.cover),
                      ),
                    ),
                    Positioned(
                      right: 0,
                      bottom: 0,
                      child: Semantics(
                        button: true,
                        label: tr('修改头像'),
                        child: GestureDetector(
                          onTap: _loading || _uploading ? null : _avatarPicker,
                          behavior: HitTestBehavior.opaque,
                          child: SizedBox(
                            width: 36,
                            height: 36,
                            child: Center(
                              child: Container(
                                width: 28,
                                height: 28,
                                decoration: BoxDecoration(
                                  color: c.input,
                                  shape: BoxShape.circle,
                                  boxShadow: [
                                    BoxShadow(
                                      color: c.shadow,
                                      blurRadius: 8,
                                      offset: const Offset(0, 2),
                                    ),
                                  ],
                                ),
                                child: const Center(
                                  child: PhosphorIcon(
                                    'pencil-simple',
                                    size: 14,
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 6),
            Center(
              child: InkWell(
                onTap: _loading
                    ? null
                    : () => _edit('name', tr('名称'), _name, 24),
                child: Padding(
                  padding: const EdgeInsets.all(8),
                  child: Text(
                    _name,
                    style: TextStyle(
                      fontSize: 20,
                      fontWeight: FontWeight.w600,
                      color: c.ink,
                    ),
                  ),
                ),
              ),
            ),
            if (_loading || _uploading)
              const LinearProgressIndicator(minHeight: 2),
            if (_error != null)
              TextButton(onPressed: _load, child: Text(_error!)),
            const SizedBox(height: 18),
            for (final field in [
              ('description', tr('描述'), _description, 500, 66.0),
              ('customInstructions', tr('自定义指令'), _instructions, 4000, 108.0),
            ]) ...[
              Padding(
                padding: const EdgeInsets.only(left: 4, bottom: 8),
                child: Text(
                  field.$2,
                  style: TextStyle(
                    fontSize: 14,
                    color: c.muted,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              _card(
                ConstrainedBox(
                  constraints: BoxConstraints(minHeight: field.$5),
                  child: Align(
                    alignment: Alignment.topLeft,
                    child: Text(
                      field.$3.isEmpty
                          ? tr("点击添加{arg0}", [field.$2])
                          : field.$3,
                      maxLines: field.$1 == 'description' ? 3 : 6,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 14,
                        height: 1.45,
                        color: field.$3.isEmpty ? c.muted : c.ink,
                      ),
                    ),
                  ),
                ),
                onTap: _loading || _error != null
                    ? null
                    : () => _edit(field.$1, field.$2, field.$3, field.$4),
              ),
              const SizedBox(height: 18),
            ],
            _card(
              Row(
                children: [
                  const PhosphorIcon('brain', size: 22),
                  const SizedBox(width: 10),
                  Text(
                    tr('记忆'),
                    style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
                  ),
                  const Spacer(),
                  Text(
                    _memory == null
                        ? '—'
                        : tr("{arg0} 条", [
                            (_memory!['entries'] as List? ?? []).length,
                          ]),
                    style: TextStyle(fontSize: 14, color: c.muted),
                  ),
                  const SizedBox(width: 8),
                  PhosphorIcon('caret-right', size: 17, color: c.muted),
                ],
              ),
              onTap: _memory == null
                  ? null
                  : () async {
                      await Navigator.of(context).push<void>(
                        MaterialPageRoute(
                          builder: (_) => BotMemoryPage(
                            client: widget.client,
                            memory: _memory!,
                          ),
                        ),
                      );
                      if (mounted) await _load();
                    },
            ),
          ],
        ),
      ),
    );
  }
}

/// Keyboard-aware mobile editor; server errors retain the complete draft.
Future<bool?> editBotText(
  BuildContext context, {
  required String title,
  required String value,
  required int limit,
  bool requiredValue = false,
  required Future<void> Function(String) save,
}) => showDialog<bool>(
  context: context,
  barrierDismissible: false,
  builder: (_) => _BotTextEditor(
    title: title,
    value: value,
    limit: limit,
    requiredValue: requiredValue,
    save: save,
  ),
);

class _BotTextEditor extends StatefulWidget {
  const _BotTextEditor({
    required this.title,
    required this.value,
    required this.limit,
    required this.requiredValue,
    required this.save,
  });
  final String title, value;
  final int limit;
  final bool requiredValue;
  final Future<void> Function(String) save;
  @override
  State<_BotTextEditor> createState() => _BotTextEditorState();
}

class _BotTextEditorState extends State<_BotTextEditor> {
  late final _text = TextEditingController(text: widget.value);
  bool _saving = false;
  String? _error;
  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final value = _text.text.trim();
    if (widget.requiredValue && value.isEmpty ||
        value.runes.length > widget.limit) {
      setState(
        () => _error = value.isEmpty
            ? tr('名称不能为空')
            : tr("不能超过 {arg0} 个字符", [widget.limit]),
      );
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.save(value);
      if (mounted) Navigator.pop(context, true);
    } catch (_) {
      if (mounted) {
        setState(() {
          _saving = false;
          _error = tr('保存失败，请重试');
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = ChatPalette.of(context);
    final media = MediaQuery.of(context);
    final single = widget.title == tr('名称');
    final height =
        (media.size.height -
                media.viewInsets.bottom -
                media.padding.vertical -
                72)
            .clamp(280.0, single ? 300.0 : 500.0);
    return PopScope(
      canPop: !_saving,
      child: Dialog(
        backgroundColor: c.input,
        surfaceTintColor: Colors.transparent,
        insetPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 20),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
        child: SizedBox(
          width: 520,
          height: height,
          child: Padding(
            padding: const EdgeInsets.all(20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        widget.title.startsWith(tr('新增'))
                            ? widget.title
                            : tr("修改{arg0}", [widget.title]),
                        style: TextStyle(
                          fontSize: 18,
                          fontWeight: FontWeight.w600,
                          color: c.ink,
                        ),
                      ),
                    ),
                    PhosphorButton(
                      icon: 'x',
                      label: tr('取消'),
                      onPressed: _saving
                          ? null
                          : () => Navigator.pop(context, false),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Expanded(
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: c.page,
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: c.rule),
                    ),
                    child: TextField(
                      controller: _text,
                      autofocus: true,
                      readOnly: _saving,
                      expands: !single,
                      minLines: single ? 1 : null,
                      maxLines: single ? 1 : null,
                      textAlignVertical: TextAlignVertical.top,
                      style: TextStyle(fontSize: 15, height: 1.6, color: c.ink),
                      onChanged: (_) => setState(() => _error = null),
                      decoration: const InputDecoration(
                        border: InputBorder.none,
                        enabledBorder: InputBorder.none,
                        focusedBorder: InputBorder.none,
                        contentPadding: EdgeInsets.all(14),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 10),
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        _error ?? tr('保留段落与换行'),
                        style: TextStyle(
                          fontSize: 11,
                          color: _error == null
                              ? c.muted
                              : const Color(0xFFD3333D),
                        ),
                      ),
                    ),
                    Text(
                      '${_text.text.trim().runes.length} / ${widget.limit}',
                      style: TextStyle(fontSize: 11, color: c.muted),
                    ),
                  ],
                ),
                const SizedBox(height: 14),
                FilledButton(
                  onPressed: _saving ? null : _save,
                  style: FilledButton.styleFrom(
                    backgroundColor: c.accent,
                    minimumSize: const Size.fromHeight(44),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(14),
                    ),
                  ),
                  child: Text(_saving ? tr('保存中…') : tr('保存')),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class BotMemoryPage extends StatefulWidget {
  const BotMemoryPage({super.key, required this.client, required this.memory});
  final GatewayClient client;
  final Map<String, dynamic> memory;
  @override
  State<BotMemoryPage> createState() => _BotMemoryPageState();
}

class _BotMemoryPageState extends State<BotMemoryPage> {
  late Map<String, dynamic> _memory = widget.memory;
  Future<void> _reload() async {
    final result = await widget.client.readMemory();
    if (mounted) setState(() => _memory = result);
  }

  Future<void> _entry([Map<String, dynamic>? entry]) async {
    await editBotText(
      context,
      title: entry == null ? tr('新增记忆') : tr('编辑记忆'),
      value: entry?['text'] as String? ?? '',
      limit: (_memory['entriesLimit'] as num?)?.toInt() ?? 8000,
      save: (text) async {
        if (entry == null) {
          await widget.client.addMemoryEntry(text: text);
        } else {
          await widget.client.updateMemoryEntry(
            entry['id'] as String,
            text: text,
          );
        }
        await _reload();
      },
    );
  }

  bool _entriesMode = false;
  Future<void> _editSummary() => editBotText(
    context,
    title: tr('记忆摘要'),
    value: _memory['content'] as String? ?? '',
    limit: (_memory['limit'] as num?)?.toInt() ?? 2200,
    save: (text) async {
      await widget.client.saveMemory(text);
      await _reload();
    },
  ).then((_) {});

  String _query = '';
  Widget _entryList(BuildContext context, List entries) {
    final c = ChatPalette.of(context);
    final filtered = entries
        .where(
          (e) => (e['text'] as String? ?? '').toLowerCase().contains(
            _query.toLowerCase(),
          ),
        )
        .toList();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        TextField(
          onChanged: (text) => setState(() => _query = text),
          decoration: InputDecoration(
            hintText: tr('搜索'),
            isDense: true,
            prefixIcon: const Padding(
              padding: EdgeInsets.all(12),
              child: PhosphorIcon('magnifying-glass', size: 20),
            ),
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 18,
              vertical: 13,
            ),
            enabledBorder: OutlineInputBorder(
              borderRadius: BorderRadius.circular(30),
              borderSide: BorderSide(color: c.rule),
            ),
            focusedBorder: OutlineInputBorder(
              borderRadius: BorderRadius.circular(30),
              borderSide: BorderSide(color: c.muted),
            ),
          ),
        ),
        const SizedBox(height: 16),
        if (filtered.isEmpty)
          Padding(
            padding: const EdgeInsets.all(28),
            child: Text(
              entries.isEmpty ? tr('暂无记忆条例，点击右上角添加') : tr('没有匹配的记忆'),
              textAlign: TextAlign.center,
              style: TextStyle(color: c.muted),
            ),
          )
        else
          Material(
            color: c.input,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(22),
              side: BorderSide(color: c.rule),
            ),
            clipBehavior: Clip.antiAlias,
            child: Column(
              children: [
                for (var i = 0; i < filtered.length; i++) ...[
                  if (i > 0) Divider(height: 1, thickness: .7, color: c.rule),
                  InkWell(
                    onTap: () =>
                        _entry(Map<String, dynamic>.from(filtered[i] as Map)),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 18,
                        vertical: 15,
                      ),
                      child: Align(
                        alignment: Alignment.centerLeft,
                        child: Text(
                          filtered[i]['text'] as String? ?? '',
                          maxLines: 3,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 16,
                            height: 1.65,
                            color: c.ink,
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = ChatPalette.of(context);
    final entries = _memory['entries'] as List? ?? [];
    return Scaffold(
      backgroundColor: c.page,
      appBar: AppBar(
        title: Text(
          _entriesMode ? tr('保存的记忆') : tr('记忆摘要'),
          style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600),
        ),
        centerTitle: true,
        leading: PhosphorButton(
          icon: 'arrow-left',
          label: tr('返回资料'),
          background: c.input,
          onPressed: () => Navigator.pop(context),
        ),
        backgroundColor: c.page,
        surfaceTintColor: Colors.transparent,
        actions: [
          if (!_entriesMode)
            PhosphorButton(
              icon: 'pencil-simple',
              label: tr('编辑摘要'),
              onPressed: _editSummary,
            ),
          if (_entriesMode)
            PhosphorButton(
              icon: 'plus',
              label: tr('新增记忆'),
              onPressed: () => _entry(),
            ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
            child: Container(
              padding: const EdgeInsets.all(4),
              decoration: BoxDecoration(
                color: c.active,
                borderRadius: BorderRadius.circular(14),
              ),
              child: Row(
                children: [
                  for (final mode in [false, true])
                    Expanded(
                      child: Semantics(
                        selected: _entriesMode == mode,
                        button: true,
                        child: GestureDetector(
                          onTap: () => setState(() => _entriesMode = mode),
                          child: AnimatedContainer(
                            duration: const Duration(milliseconds: 160),
                            padding: const EdgeInsets.symmetric(vertical: 11),
                            decoration: BoxDecoration(
                              color: _entriesMode == mode
                                  ? c.input
                                  : Colors.transparent,
                              borderRadius: BorderRadius.circular(11),
                            ),
                            child: Text(
                              mode
                                  ? tr("条例 · {arg0}", [entries.length])
                                  : tr('摘要'),
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                                color: _entriesMode == mode ? c.ink : c.muted,
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: _reload,
              child: ListView(
                key: ValueKey(_entriesMode),
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(20, 0, 20, 28),
                children: [
                  if (!_entriesMode)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(2, 6, 2, 28),
                      child:
                          (_memory['content'] as String? ?? '').trim().isEmpty
                          ? Text(
                              tr('暂无摘要，点击右上角编辑'),
                              style: TextStyle(color: c.muted),
                            )
                          : MessageMarkdownView(
                              text: _memory['content'] as String? ?? '',
                              textColor: c.ink,
                              readingMode: true,
                            ),
                    )
                  else
                    _entryList(context, entries),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
