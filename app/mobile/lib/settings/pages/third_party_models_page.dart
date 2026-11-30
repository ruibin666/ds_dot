import 'package:material_ui/material_ui.dart';

import '../../gateway/gateway_client.dart';
import '../../l10n/l10n.dart';
import '../../onboarding/provider_setup_page.dart';
import '../ui/settings_list.dart';

const modelProviderNames = <String, String>{
  'deepseek': 'DeepSeek',
  'openai': 'OpenAI',
  'anthropic': 'Anthropic',
  'gemini': 'Gemini',
  'openrouter': 'OpenRouter',
  'siliconflow': '硅基流动',
  'custom': '自定义',
};

class ThirdPartyModelsPage extends StatefulWidget {
  const ThirdPartyModelsPage({super.key, required this.client});
  final GatewayClient client;
  @override
  State<ThirdPartyModelsPage> createState() => _ThirdPartyModelsPageState();
}

class _ThirdPartyModelsPageState extends State<ThirdPartyModelsPage> {
  List<Map<String, dynamic>> _items = [];
  bool _loading = true;
  bool _failed = false;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _failed = false;
    });
    try {
      final snapshot = await widget.client.readModelProviders();
      if (mounted) {
        setState(
          () =>
              _items = (snapshot['items'] as List).cast<Map<String, dynamic>>(),
        );
      }
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _edit(Map<String, dynamic> item) async {
    final id = item['id'] as String;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (pageContext) => ProviderSetupPage(
          fixedProvider: true,
          maskedKey: item['maskedKey'] as String?,
          saveLabel: tr('保存并启用'),
          initialDraft: {
            'provider': modelProviderNames[id]!,
            'address': item['baseURL'],
            'model': item['model'],
          },
          onLoadModels: (_, address, key) =>
              widget.client.listProviderModels(id, address, key),
          onSave: (_, address, key, model) async {
            await widget.client.saveProviderModel(id, address, key, model);
            if (pageContext.mounted) Navigator.of(pageContext).pop();
          },
        ),
      ),
    );
    if (mounted) await _load();
  }

  @override
  Widget build(BuildContext context) => SettingsSubpage(
    title: tr('第三方模型'),
    children: [
      if (_loading)
        SettingsRow(
          icon: 'arrow-clockwise',
          label: tr('加载中…'),
          enabled: false,
          progress: -1,
        ),
      if (_failed)
        SettingsRow(
          icon: 'arrow-clockwise',
          label: tr('加载失败，点击重试'),
          onTap: _load,
        ),
      SettingsGroup(
        children: [
          for (final item in _items)
            SettingsRow(
              icon: 'globe',
              label: tr(modelProviderNames[item['id']] ?? item['id']),
              value: item['active'] == true
                  ? tr('使用中')
                  : item['configured'] == true
                  ? tr('已配置')
                  : null,
              enabled: !_loading,
              onTap: () => _edit(item),
            ),
        ],
      ),
    ],
  );
}
