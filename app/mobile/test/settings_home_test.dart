import 'package:personal_agent_mobile/gateway/gateway.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/device_bridge/device_bridge_controller.dart';
import 'package:personal_agent_mobile/settings/deepseek_account_controller.dart';
import 'package:personal_agent_mobile/settings/pages/account_page.dart';
import 'package:personal_agent_mobile/settings/pages/model_permission_page.dart';
import 'package:personal_agent_mobile/settings/pages/model_service_page.dart';
import 'package:personal_agent_mobile/settings/pages/notifications_page.dart';
import 'package:personal_agent_mobile/settings/pages/runtime_environment_page.dart';
import 'package:personal_agent_mobile/settings/pages/system_permissions_page.dart';
import 'package:personal_agent_mobile/settings/runtime_environment_controller.dart';
import 'package:personal_agent_mobile/settings/settings_gateway_controllers.dart';
import 'package:personal_agent_mobile/settings/settings_page.dart';

class _ModelClient extends GatewayClient {
  @override
  Future<Map<String,dynamic>> readModelProviders() async => {'activeProviderId':'deepseek-account','activeModel':'deepseek-flash'};
}

class _FakeDeepSeekController extends DeepSeekAccountController {
  _FakeDeepSeekController(this._fake);
  final DeepSeekAccountState _fake;

  @override
  DeepSeekAccountState get state => _fake;

  @override
  Future<void> refresh() async {}
}

class _FakeRuntimeEnvController extends RuntimeEnvironmentController {
  _FakeRuntimeEnvController({this.ready = false});
  final bool ready;

  @override
  bool get baseReady => ready;

  @override
  bool get desktopInstalled => false;

  @override
  Future<void> refresh() async {
    loading = false;
  }
}

void main() {
  testWidgets('settings home shows top-level categories only', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: SettingsPage())),
    );
    await tester.pump();
    expect(find.text('设置'), findsOneWidget);
    expect(find.text('个人资料'), findsOneWidget);
    for (final label in const [
      '模型服务',
      '运行环境',
      '操作权限',
      '通知与提醒',
      '权限与后台',
      '外观',
      '系统',
    ]) {
      await tester.scrollUntilVisible(
        find.text(label),
        100,
        scrollable: find.byType(Scrollable).first,
      );
      expect(find.text(label), findsOneWidget);
    }
  });

  testWidgets('appearance opens a second-level page and goes back', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: SettingsPage())),
    );
    await tester.pump();
    await tester.scrollUntilVisible(
      find.text('系统'),
      100,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.tap(find.text('外观'));
    await tester.pumpAndSettle();
    expect(find.text('主题'), findsOneWidget);
    expect(find.text('跟随系统'), findsOneWidget);
    await tester.tap(find.byTooltip('返回'));
    await tester.pumpAndSettle();
    expect(find.text('设置'), findsOneWidget);
  });

  testWidgets(
    'model service shows only DSH authentication and official models',
    (tester) async {
      final ds = _FakeDeepSeekController(
        const DeepSeekAccountState(
          phase: DeepSeekAccountPhase.signedIn,
          active: true,
          activeModel: 'deepseek-flash',
          engineConnected: true,
          profile: DeepSeekProfile(name: 'Huang'),
          balance: DeepSeekBalance(
            recharge: [DeepSeekWallet(currency: 'CNY', balance: '25.50')],
            bonus: [DeepSeekWallet(currency: 'CNY', balance: '3.00')],
          ),
          topUpUrl: 'https://platform.deepseek.com/top_up',
        ),
      );
      addTearDown(() {
        ds.dispose();
      });

      await tester.pumpWidget(
        MaterialApp(home: ModelServicePage(deepseekController: ds, client: _ModelClient())),
      );
      await tester.pumpAndSettle();

      expect(find.text('模型服务'), findsOneWidget);
      expect(find.text('¥28.50'), findsOneWidget);
      expect(find.text('deepseek-flash'), findsOneWidget);
      expect(find.text('自定义'), findsNothing);
    },
  );

  testWidgets('runtime environment shows本体, gated 扩展, and muted 云端协同', (
    tester,
  ) async {
    final env = _FakeRuntimeEnvController(ready: false);
    addTearDown(env.dispose);

    await tester.pumpWidget(
      MaterialApp(home: RuntimeEnvironmentPage(controller: env)),
    );
    await tester.pumpAndSettle();

    expect(find.text('运行环境'), findsOneWidget);
    expect(find.text('本地引擎'), findsOneWidget);
    expect(find.text('未就绪'), findsNWidgets(2));
    expect(find.text('电脑桌面（XFCE）'), findsOneWidget);
    expect(find.text('引擎更新'), findsOneWidget);
    expect(find.text('桌面更新'), findsOneWidget);
    expect(find.text('云端协同'), findsNothing);
  });

  testWidgets('notifications page defaults to 适中 and progressively discloses', (
    tester,
  ) async {
    var stored = <String, dynamic>{
      'enabled': true,
      'maxDailyProactive': 5,
      'quietHours': {
        'enabled': true,
        'start': '23:00',
        'end': '07:00',
        'timeZone': 'Asia/Shanghai',
      },
    };
    final proactive = ProactiveSettingsController(
      readFn: () async => stored,
      saveFn: (next) async {
        stored = next;
        return stored;
      },
    );
    final bridge = _FakeBridgeController();
    addTearDown(() {
      proactive.dispose();
      bridge.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        home: NotificationsPage(
          proactiveController: proactive,
          bridgeController: bridge,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('通知与提醒'), findsOneWidget);
    expect(find.text('系统通知'), findsOneWidget);
    expect(find.text('主动程度'), findsOneWidget);
    expect(find.text('适中'), findsOneWidget);
    expect(find.text('23:00'), findsOneWidget);
    expect(find.text('07:00'), findsOneWidget);

    // Selecting 高 updates maxDailyProactive to 10 via centered card dialog.
    await tester.tap(find.text('主动程度'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('高'));
    await tester.pumpAndSettle();
    expect(stored['maxDailyProactive'], 10);
    expect(find.text('高'), findsOneWidget);

    // Toggling 主动提醒 off hides child rows immediately.
    await tester.tap(find.text('主动提醒'));
    await tester.pumpAndSettle();
    expect(find.text('主动程度'), findsNothing);
    expect(find.text('免打扰'), findsNothing);
  });

  testWidgets('model permission page switches between 4 DSH built-in modes', (
    tester,
  ) async {
    var savedMode = 'workspace-write';
    final ctrl = PermissionModeController(
      readFn: () async => {'mode': savedMode},
      saveFn: (next) async {
        savedMode = next;
        return {'mode': savedMode};
      },
    );
    addTearDown(ctrl.dispose);

    await tester.pumpWidget(
      MaterialApp(home: ModelPermissionPage(controller: ctrl)),
    );
    await tester.pumpAndSettle();

    expect(find.text('只读'), findsOneWidget);
    expect(find.text('默认'), findsOneWidget);
    expect(find.text('自动'), findsOneWidget);
    expect(find.text('完全权限'), findsOneWidget);

    await tester.tap(find.text('自动'));
    await tester.pumpAndSettle();
    expect(savedMode, 'auto');

    await tester.tap(find.text('完全权限'));
    await tester.pumpAndSettle();
    expect(savedMode, 'danger-full-access');
  });

  testWidgets('system permissions page splits regular and deep permissions', (
    tester,
  ) async {
    final bridge = _FakeBridgeController();
    addTearDown(bridge.dispose);
    await tester.pumpWidget(
      MaterialApp(home: SystemPermissionsPage(controller: bridge)),
    );
    await tester.pumpAndSettle();

    expect(find.text('日历'), findsOneWidget);
    expect(find.text('相册'), findsOneWidget);
    expect(find.text('位置'), findsOneWidget);
    expect(find.text('通讯录'), findsOneWidget);
    expect(find.text('读取应用通知'), findsOneWidget);
    expect(find.text('短信'), findsOneWidget);
    expect(find.text('应用使用情况'), findsOneWidget);
  });

  testWidgets('account page keeps avatar and user memory', (tester) async {
    var profileState = <String, dynamic>{
      'username': 'admin',
      'displayName': 'Huang',
      'avatarUrl': null,
      'userMemoryCount': 1,
    };
    var memories = <Map<String, dynamic>>[
      {'id': 'entry-1', 'title': '偏好纯平极简设计', 'text': '拒绝多余说明文字与底部弹窗'},
    ];
    final ctrl = AccountProfileController(
      readProfileFn: () async => profileState,
      saveProfileFn: (patch) async {
        profileState = {...profileState, ...patch};
        return profileState;
      },
      readMemoryFn: () async => {'items': memories},
      addMemoryFn: (text) async {
        memories = [
          ...memories,
          {'id': 'entry-2', 'title': text, 'text': text},
        ];
        return {'items': memories};
      },
      deleteMemoryFn: (id) async {
        memories = memories.where((m) => m['id'] != id).toList();
        return {'items': memories};
      },
    );
    addTearDown(ctrl.dispose);

    await tester.pumpWidget(MaterialApp(home: AccountPage(controller: ctrl)));
    await tester.pumpAndSettle();

    expect(find.text('头像'), findsOneWidget);
    expect(find.text('回复风格'), findsNothing);
    expect(find.text('称呼'), findsNothing);
    expect(find.text('1 条'), findsOneWidget);

    await tester.tap(find.text('长期记忆'));
    await tester.pumpAndSettle();
    expect(find.text('偏好纯平极简设计'), findsOneWidget);
  });
}

class _FakeBridgeController extends DeviceBridgeController {
  @override
  Future<void> refresh() async {
    snapshot = const DeviceBridgeSnapshot(
      capabilities: {
        'notifications': DeviceCapabilityState(
          id: 'notifications',
          supported: true,
          permission: 'granted',
          requiresForeground: false,
        ),
      },
    );
  }
}
