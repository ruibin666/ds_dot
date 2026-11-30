import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/chat/widgets/app_bottom_nav.dart';
import 'package:personal_agent_mobile/plugins/plugin_manager_controller.dart';
import 'package:personal_agent_mobile/plugins/plugins_page.dart';

class _FakePluginApi implements PluginApi {
  _FakePluginApi(this.store);

  final List<Map<String, dynamic>> store;
  final List<String> calls = [];

  @override
  Future<Map<String, dynamic>> readPlugins() async {
    calls.add('readPlugins');
    return {
      'items': store.map((e) => Map<String, dynamic>.from(e)).toList(),
    };
  }

  @override
  Future<Map<String, dynamic>> updatePlugin(
    String pluginId, {
    bool? installed,
    bool? enabled,
    Map<String, String>? config,
  }) async {
    calls.add('update:$pluginId:$installed:$enabled');
    final idx = store.indexWhere((e) => e['id'] == pluginId);
    if (idx < 0) throw StateError('not found');
    final next = Map<String, dynamic>.from(store[idx]);
    if (installed != null) next['installed'] = installed;
    if (enabled != null) next['enabled'] = enabled;
    if (config != null) {
      next['config'] = config;
      next['configured'] = config.values.every((v) => v.trim().isNotEmpty);
    }
    store[idx] = next;
    return {'item': next};
  }

  @override
  Future<Map<String, dynamic>> verifyPlugin(String pluginId) async {
    calls.add('verify:$pluginId');
    final idx = store.indexWhere((e) => e['id'] == pluginId);
    final next = Map<String, dynamic>.from(store[idx]);
    next['authorizedAccount'] = 'demo@qq.com';
    next['configured'] = true;
    store[idx] = next;
    return {'ok': true, 'message': 'QQ 邮箱校验通过', 'item': next};
  }

  @override
  Future<Map<String, dynamic>> startPluginOAuth(String pluginId) async {
    calls.add('oauth:$pluginId');
    return {'authorizationUrl': 'https://example.com/oauth/$pluginId'};
  }
}

List<Map<String, dynamic>> _samplePlugins() => [
  {
    'id': 'device-bridge',
    'name': '设备能力桥接',
    'summary': '安全访问剪贴板、日历与原生能力',
    'group': '内置能力',
    'iconKey': 'device-bridge',
    'authMode': 'none',
    'capabilities': ['读写剪贴板', '读取日历'],
    'configFields': [],
    'source': 'catalog',
    'installed': true,
    'enabled': true,
    'configured': true,
    'config': <String, String>{},
  },
  {
    'id': 'qq-mail',
    'name': 'QQ 邮箱',
    'summary': '查阅收件箱与邮件内容',
    'group': '常用工具',
    'iconKey': 'qq-mail',
    'authMode': 'key',
    'capabilities': ['搜索邮件'],
    'configFields': [
      {
        'key': 'email',
        'label': 'QQ 邮箱地址',
        'placeholder': 'example@qq.com',
      },
      {
        'key': 'authCode',
        'label': '授权码',
        'placeholder': '16位授权码',
        'secret': true,
      },
    ],
    'source': 'catalog',
    'installed': false,
    'enabled': false,
    'configured': false,
    'config': <String, String>{},
  },
];

void main() {
  test('AppTab contains only chat, library, and settings', () {
    expect(AppTab.values, [AppTab.chat, AppTab.library, AppTab.settings]);
  });

  test('PluginManagerController loads, filters, toggles, and verifies', () async {
    final api = _FakePluginApi(_samplePlugins());
    final controller = PluginManagerController(api: api);
    await controller.load();

    expect(controller.totalCount, 2);
    expect(controller.enabledCount, 1);
    expect(controller.groups, ['全部', '常用工具']);

    controller.selectGroup('常用工具');
    expect(controller.filteredItems.map((e) => e.id), ['qq-mail']);

    controller.selectGroup('全部');
    await controller.setEnabled(controller.items.first, false);
    expect(controller.enabledCount, 0);

    final mail = controller.items.last;
    await controller.setInstalled(mail, true);
    expect(controller.items.last.installed, isTrue);
    expect(controller.items.last.enabled, isTrue);

    final verified = await controller.verify(controller.items.last);
    expect(verified.ok, isTrue);
    expect(controller.items.last.authorizedAccount, 'demo@qq.com');
  });

  testWidgets('AppBottomNav renders three tabs and triggers selection', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();

    AppTab? selected;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          bottomNavigationBar: AppBottomNav(
            selected: AppTab.chat,
            onSelect: (tab) => selected = tab,
          ),
        ),
      ),
    );

    expect(find.text('插件'), findsNothing);
    expect(find.text('日程'), findsNothing);
    expect(find.text('对话'), findsNothing);
    expect(find.bySemanticsLabel('对话'), findsOneWidget);
    expect(find.text('资料库'), findsNothing);
    expect(find.bySemanticsLabel('资料库'), findsOneWidget);
    expect(find.text('设置'), findsNothing);
    expect(find.bySemanticsLabel('设置'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('资料库'));
    await tester.pump();
    expect(selected, AppTab.library);
    semantics.dispose();
  });

  testWidgets('PluginsPage displays items and toggles switch', (tester) async {
    final api = _FakePluginApi(_samplePlugins());
    final controller = PluginManagerController(api: api);

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: PluginsPage(controller: controller)),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('插件'), findsOneWidget);
    expect(find.text('设备能力桥接'), findsNothing);
    expect(find.text('QQ 邮箱'), findsOneWidget);
    expect(find.byTooltip('添加 QQ 邮箱'), findsOneWidget);

    expect(find.byType(Switch), findsNothing); // Built-ins no longer expose toggles.

    await tester.tap(find.byTooltip('添加 QQ 邮箱'));
    await tester.pumpAndSettle();
    expect(controller.items.last.installed, isTrue);
    await tester.tap(find.byType(Switch).first);
    await tester.pumpAndSettle();
    expect(controller.items.last.enabled, isFalse);
  });
}
