import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/settings/settings_gateway_controllers.dart';

void main() {
  test('ProactiveSettingsController loads and saves updates', () async {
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
    final ctrl = ProactiveSettingsController(
      readFn: () async => stored,
      saveFn: (next) async {
        stored = next;
        return stored;
      },
    );
    await ctrl.load();
    expect(ctrl.config?.enabled, isTrue);
    expect(ctrl.config?.maxDailyProactive, 5);

    final ok = await ctrl.update(
      ctrl.config!.copyWith(enabled: false, maxDailyProactive: 12),
    );
    expect(ok, isTrue);
    expect(ctrl.config?.enabled, isFalse);
    expect(ctrl.config?.maxDailyProactive, 12);
  });

  test('ApprovalsSettingsController loads, filters, and resolves', () async {
    final rows = <Map<String, dynamic>>[
      {
        'id': 'app-1',
        'tool_name': 'bash',
        'summary': 'rm -rf /tmp/test',
        'status': 'pending',
      },
      {
        'id': 'app-2',
        'tool_name': 'device_sms_list',
        'summary': 'read sms',
        'status': 'approved',
      },
    ];
    final ctrl = ApprovalsSettingsController(
      readFn: ({String status = 'all'}) async => {'items': rows},
      decideFn: (id, {required String decision, String? note}) async {
        for (final row in rows) {
          if (row['id'] == id) row['status'] = decision;
        }
        return {'id': id, 'status': decision};
      },
    );

    await ctrl.load();
    expect(ctrl.pendingCount, 1);
    ctrl.setFilter('pending');
    expect(ctrl.filteredItems.length, 1);

    final ok = await ctrl.resolve(ctrl.filteredItems.first, approve: true);
    expect(ok, isTrue);
    expect(ctrl.pendingCount, 0);
  });

  test(
    'DesktopControlController toggles browser mode and revokes app',
    () async {
      var state = <String, dynamic>{
        'computerUseEnabled': false,
        'computerUseSupported': false,
        'browserUseEnabled': true,
        'browserMode': 'headless',
        'browserMaxTabs': 8,
        'browserCdpUrl': 'http://127.0.0.1:9222',
        'allowAnyApp': false,
        'authorizedApps': [
          {'id': 'safari', 'name': 'Safari', 'bundleId': 'com.apple.Safari'},
        ],
      };
      final ctrl = DesktopControlController(
        readFn: () async => state,
        saveFn: (patch) async {
          state = {...state, ...patch};
          return state;
        },
        revokeAppFn: (id) async {
          state = {...state, 'authorizedApps': <Map<String, dynamic>>[]};
          return state;
        },
      );

      await ctrl.load();
      expect(ctrl.config?.browserMode, 'headless');
      await ctrl.update(ctrl.config!.copyWith(browserMode: 'cdp'));
      expect(ctrl.config?.browserMode, 'cdp');
      await ctrl.revokeApp('safari');
      expect(ctrl.config?.authorizedApps, isEmpty);
    },
  );

  test('DeviceSessionsController lists and revokes sessions', () async {
    final sessions = <Map<String, dynamic>>[
      {
        'device_id': 'dev-1',
        'label': 'Honor Phone',
        'kind': 'gateway',
        'current': true,
      },
      {
        'device_id': 'dev-2',
        'label': 'Mac Chrome',
        'kind': 'gateway-password',
        'current': false,
      },
    ];
    final ctrl = DeviceSessionsController(
      readFn: () async => {'items': List<Map<String, dynamic>>.from(sessions)},
      revokeFn: (id) async {
        sessions.removeWhere((e) => e['device_id'] == id);
      },
    );

    await ctrl.load();
    expect(ctrl.items.length, 2);
    await ctrl.revoke('dev-2');
    expect(ctrl.items.length, 1);
  });
}
