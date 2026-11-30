import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:personal_agent_mobile/device_bridge/device_bridge_controller.dart';
import 'package:personal_agent_mobile/settings/pages/system_permissions_page.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('DeviceBridgeSnapshot parses cross-platform capabilities and counts granted entries', () {
    final snap = DeviceBridgeSnapshot.fromJson({
      'platform': 'ios',
      'device': {
        'model': 'iPhone 16',
        'os_version': 'iOS 18',
        'battery_percent': 88,
        'network': 'wifi',
      },
      'share_inbox_count': 2,
      'capabilities': {
        'share_inbox': {
          'supported': true,
          'permission': 'granted',
          'requires_foreground': false,
        },
        'clipboard': {
          'supported': true,
          'permission': 'granted',
          'requires_foreground': true,
        },
        'calendar': {
          'supported': true,
          'permission': 'denied',
          'requires_foreground': false,
        },
      },
    });

    expect(snap.platform, 'ios');
    expect(snap.grantedCount, 2);
    expect(snap.totalSupportedCount, 3);
    expect(snap.summaryLabel, '2/3 已授权');
  });

  testWidgets(
    'SystemPermissionsPage renders capabilities and share inbox from MethodChannel',
    (tester) async {
      const channel = MethodChannel('dev.personalagent/device_bridge_test');
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            final args = call.arguments as Map<Object?, Object?>? ?? const {};
            if (call.method == 'invoke' && args['action'] == 'capabilities') {
              return jsonEncode({
                'ok': true,
                'platform': 'android',
                'device': {
                  'model': '23127PN0CC',
                  'os_version': 'Android 14',
                  'battery_percent': 72,
                  'network': 'wifi',
                },
                'share_inbox_count': 1,
                'capabilities': {
                  'share_inbox': {
                    'supported': true,
                    'permission': 'granted',
                    'requires_foreground': false,
                  },
                  'clipboard': {
                    'supported': true,
                    'permission': 'granted',
                    'requires_foreground': true,
                  },
                  'calendar': {
                    'supported': true,
                    'permission': 'denied',
                    'requires_foreground': false,
                  },
                  'recent_media': {
                    'supported': true,
                    'permission': 'denied',
                    'requires_foreground': false,
                  },
                  'contacts': {
                    'supported': true,
                    'permission': 'denied',
                    'requires_foreground': false,
                  },
                },
              });
            }
            if (call.method == 'invoke' &&
                args['action'] == 'share_inbox_list') {
              return jsonEncode({
                'ok': true,
                'count': 1,
                'items': [
                  {
                    'id': 's1',
                    'received_at_ms': 1700000000000,
                    'mime_type': 'text/plain',
                    'subject': 'Article',
                    'text': 'https://example.com/post',
                    'files': [],
                  },
                ],
              });
            }
            return null;
          });

      final controller = DeviceBridgeController(channel: channel);
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData.light(),
          home: SystemPermissionsPage(controller: controller),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('权限与后台'), findsOneWidget);
      await tester.drag(find.byType(ListView), const Offset(0, -900));
      await tester.pumpAndSettle();
      expect(controller.snapshot.shareInboxCount, 1);
      expect(find.text('系统分享收件箱（1）'), findsNothing);
      expect(find.text('应用系统设置'), findsOneWidget);

      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
      controller.dispose();
    },
  );
}
