import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../chat/chat_theme.dart';
import '../gateway/gateway_exception.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';

/// Editable provider form; the setup flow supplies real connection/save behavior.
class ProviderSetupPage extends StatefulWidget {
  const ProviderSetupPage({
    super.key,
    this.onSave,
    this.initialDraft = const {},
    this.onDraftChanged,
    this.onLoadModels,
    this.preparationHeader,
    this.fixedProvider = false,
    this.maskedKey,
    this.saveLabel,
  });
  final bool fixedProvider;
  final String? maskedKey;
  final String? saveLabel;
  final Map<String, dynamic> initialDraft;
  final Future<void> Function(Map<String, dynamic>)? onDraftChanged;
  final Widget? preparationHeader;
  final Future<void> Function(
    String provider,
    String address,
    String apiKey,
    String model,
  )?
  onSave;

  final Future<List<String>> Function(
    String provider,
    String address,
    String apiKey,
  )?
  onLoadModels;

  @override
  State<ProviderSetupPage> createState() => _ProviderSetupPageState();
}

class _ProviderSetupPageState extends State<ProviderSetupPage> {
  // Match the providers currently offered by the Gateway catalog.
  static Map<String, String> get _presets => {
    'DeepSeek': 'https://api.deepseek.com/v1',
    'OpenAI': 'https://api.openai.com/v1',
    'Anthropic': 'https://api.anthropic.com',
    'Gemini': 'https://generativelanguage.googleapis.com/v1beta/openai',
    'OpenRouter': 'https://openrouter.ai/api/v1',
    '硅基流动': 'https://api.siliconflow.cn/v1',
    '自定义': '',
  };
  String _provider = 'DeepSeek';
  final _address = TextEditingController(text: _presets['DeepSeek']);
  final _key = TextEditingController();
  List<String> _models = [];
  String? _model;
  bool _loading = false;
  bool _saving = false;
  String _search = "";
  String? _listMessage;

  Timer? _draftTimer;

  @override
  void initState() {
    super.initState();
    final draft = widget.initialDraft;
    _provider = draft['provider'] as String? ?? 'DeepSeek';
    _address.text = draft['address'] as String? ?? _presets[_provider]!;
    _key.text = draft['apiKey'] as String? ?? '';
    _models = (draft['models'] as List<dynamic>? ?? []).cast<String>();
    _model = draft['model'] as String?;
  }

  Future<void> _persistDraft() async {
    _draftTimer?.cancel();
    await widget.onDraftChanged?.call({
      'provider': _provider,
      'address': _address.text.trim(),
      'apiKey': _key.text.trim(),
      'models': _models,
      'model': _model,
    });
  }

  void _cacheDraft() {
    _draftTimer?.cancel();
    _draftTimer = Timer(const Duration(milliseconds: 350), () async {
      try {
        await _persistDraft();
      } catch (_) {
        if (mounted) setState(() => _listMessage = tr('草稿保存失败，请重试'));
      }
    });
  }

  void _resetModels() {
    _models = [];
    _model = null;
    _listMessage = null;
    _search = "";
    _cacheDraft();
  }

  Future<void> _loadModels() async {
    FocusScope.of(context).unfocus();
    setState(() {
      _loading = true;
      _listMessage = null;
    });
    try {
      await _persistDraft();
      final models = await widget.onLoadModels!(
        _provider,
        _address.text.trim(),
        _key.text.trim(),
      );
      if (!mounted) return;
      setState(() {
        _models = models.toSet().toList();
        _model = null;
        if (_models.isEmpty) _listMessage = tr('未获取到模型，请检查配置后重试');
      });
      await _persistDraft();
    } catch (error) {
      if (mounted) setState(() => _listMessage = _errorText(error));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  String _errorText(Object error) => switch (error) {
    GatewayException(code: 'provider_auth_failed') => tr(
      'API Key 无效或无权访问，请检查后重试',
    ),
    GatewayException(code: 'invalid_provider_url') => tr('请输入有效的服务地址'),
    GatewayException(code: 'provider_unavailable') => tr('无法连接供应商，请检查地址与网络'),
    _ => tr('操作失败，请检查配置后重试'),
  };

  Future<void> _save() async {
    setState(() {
      _saving = true;
      _listMessage = null;
    });
    try {
      await _persistDraft();
      await widget.onSave!(
        _provider,
        _address.text.trim(),
        _key.text.trim(),
        _model!,
      );
    } catch (error) {
      if (mounted) setState(() => _listMessage = _errorText(error));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  bool _showKey = false;

  @override
  void dispose() {
    _draftTimer?.cancel();
    unawaited(_persistDraft().catchError((Object _) {}));
    _address.dispose();
    _key.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final c = ChatPalette.of(context);
    final busy = _loading || _saving;
    final ready =
        (_key.text.trim().isNotEmpty ||
            (widget.maskedKey != null &&
                _address.text.trim() == widget.initialDraft['address'])) &&
        _address.text.trim().isNotEmpty;
    Widget field(
      String label,
      TextEditingController controller,
      String hint, {
      bool secret = false,
    }) => SettingsGroup(
      label: label,
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20),
          child: TextField(
            controller: controller,
            enabled: !busy,
            style: s.rowLabel,
            obscureText: secret && !_showKey,
            autocorrect: false,
            enableSuggestions: false,
            onChanged: (_) => setState(_resetModels),
            decoration: s
                .inputDecoration(hint: hint)
                .copyWith(
                  suffixIcon: secret
                      ? PhosphorButton(
                          icon: _showKey ? 'eye-slash' : 'eye',
                          label: _showKey ? tr('隐藏密钥') : tr('显示密钥'),
                          color: s.secondary,
                          onPressed: () => setState(() => _showKey = !_showKey),
                        )
                      : null,
                ),
          ),
        ),
      ],
    );
    return SettingsSubpage(
      title: tr('第三方供应商'),
      body: SafeArea(
        top: false,
        child: Column(
          children: [
            if (widget.preparationHeader != null) widget.preparationHeader!,
            Expanded(
              child: ListView(
                padding: const EdgeInsets.only(top: 20, bottom: 24),
                children: [
                  if (widget.fixedProvider)
                    SettingsGroup(
                      children: [
                        SettingsRow(
                          icon: 'globe',
                          label: tr('供应商'),
                          value: tr(_provider),
                          showChevron: false,
                        ),
                      ],
                    )
                  else
                    SettingsGroup(
                      label: tr('选择供应商'),
                      children: [
                        Padding(
                          padding: const EdgeInsets.fromLTRB(20, 10, 20, 0),
                          child: Wrap(
                            spacing: 8,
                            runSpacing: 8,
                            children: [
                              for (final name in _presets.keys)
                                ChoiceChip(
                                  label: Text(tr(name)),
                                  selected: name == _provider,
                                  showCheckmark: false,
                                  selectedColor: s.ink,
                                  backgroundColor: s.canvas,
                                  surfaceTintColor: s.canvas,
                                  side: BorderSide(
                                    color: name == _provider
                                        ? s.ink
                                        : s.divider,
                                  ),
                                  shape: const StadiumBorder(),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 10,
                                    vertical: 6,
                                  ),
                                  labelStyle: s.rowLabel.copyWith(
                                    fontSize: 14,
                                    color: name == _provider ? s.canvas : s.ink,
                                  ),
                                  onSelected: busy
                                      ? null
                                      : (_) => setState(() {
                                          _provider = name;
                                          _address.text = _presets[name]!;
                                          _key.clear();
                                          _resetModels();
                                        }),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  const SizedBox(height: 24),
                  field(
                    'API Key',
                    _key,
                    widget.maskedKey ?? tr('输入 API Key'),
                    secret: true,
                  ),
                  const SizedBox(height: 22),
                  field(tr('服务地址'), _address, 'https://'),
                  const SizedBox(height: 22),
                  if (_loading)
                    const Padding(
                      padding: EdgeInsets.symmetric(horizontal: 20),
                      child: LinearProgressIndicator(minHeight: 2),
                    ),
                  if (_listMessage != null)
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 20),
                      child: Text(
                        _listMessage!,
                        style: s.caption.copyWith(color: s.danger),
                      ),
                    ),
                  if (_models.isNotEmpty)
                    SettingsGroup(
                      label: tr('选择模型'),
                      children: [
                        if (_models.length > 8)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 20),
                            child: TextField(
                              onChanged: (value) =>
                                  setState(() => _search = value),
                              decoration: InputDecoration(
                                hintText: tr('搜索模型'),
                                hintStyle: s.rowValue,
                                border: InputBorder.none,
                              ),
                            ),
                          ),
                        for (final model in _models.where(
                          (model) => model.toLowerCase().contains(
                            _search.toLowerCase(),
                          ),
                        ))
                          SettingsRow(
                            icon: 'circle',
                            label: model,
                            leading: PhosphorIcon(
                              _model == model ? 'check-circle' : 'circle',
                              size: 22,
                              color: _model == model
                                  ? (widget.fixedProvider ? s.ink : c.accent)
                                  : s.tertiary,
                            ),
                            showChevron: false,
                            onTap: busy
                                ? null
                                : () => setState(() {
                                    _model = model;
                                    _cacheDraft();
                                  }),
                          ),
                      ],
                    ),
                ],
              ),
            ),
            if (widget.fixedProvider)
              Padding(
                padding: const EdgeInsets.only(bottom: 20),
                child: SettingsRow(
                  icon: _models.isEmpty ? 'arrow-clockwise' : 'check',
                  label: _saving
                      ? tr('正在保存…')
                      : _loading
                      ? tr('正在获取模型…')
                      : _models.isEmpty
                      ? tr('获取模型列表')
                      : tr('保存并启用'),
                  showChevron: false,
                  progress: busy ? -1 : null,
                  enabled:
                      !busy &&
                      ready &&
                      (_models.isEmpty
                          ? widget.onLoadModels != null
                          : _model != null && widget.onSave != null),
                  onTap: _models.isEmpty ? _loadModels : _save,
                ),
              )
            else
              Padding(
                padding: const EdgeInsets.fromLTRB(28, 16, 28, 36),
                child: SizedBox(
                  width: double.infinity,
                  height: 54,
                  child: FilledButton(
                    onPressed: busy || !ready
                        ? null
                        : _models.isEmpty
                        ? (widget.onLoadModels == null ? null : _loadModels)
                        : (_model == null || widget.onSave == null
                              ? null
                              : _save),
                    style: FilledButton.styleFrom(
                      backgroundColor: c.accent,
                      foregroundColor: c.onAccent,
                      disabledBackgroundColor: c.active,
                      disabledForegroundColor: s.secondary,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(27),
                      ),
                      textStyle: TextStyle(
                        fontFamily: Theme.of(context)
                            .textTheme
                            .bodyLarge
                            ?.fontFamily,
                        fontSize: 17,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    child: Text(
                      _saving
                          ? tr('正在保存…')
                          : _loading
                          ? tr('正在获取模型…')
                          : _models.isEmpty
                          ? tr('获取模型列表')
                          : widget.saveLabel ?? tr('保存并继续'),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
