import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/phone_desktop/phone_desktop_controller.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const channel = MethodChannel('test/phone-desktop');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));

  test(
    'rejected gestures and disconnected controls surface errors and recover',
    () async {
      var response = <String, Object>{'ok': false, 'error': 'input_rejected'};
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'key') throw PlatformException(code: 'disconnected');
        return response;
      });
      final controller = PhoneDesktopController(methodChannel: channel);
      addTearDown(controller.dispose);
      await controller.tap(10, 20);
      expect(controller.errorText, contains('系统未接受'));
      await controller.sendKey('back');
      expect(controller.errorText, contains('连接已中断'));
      response = {'ok': true};
      await controller.swipe(10, 20, 30, 40);
      expect(controller.errorText, isNull);
    },
  );

  test(
    'status requests coalesce and may finish after leaving the page',
    () async {
      final reply = Completer<Map<String, Object>>();
      var calls = 0;
      messenger.setMockMethodCallHandler(channel, (call) {
        if (call.method == 'getPolicies') return Future.value(<String, Object>{});
        expect(call.method, 'getStatus');
        calls++;
        return reply.future;
      });
      final controller = PhoneDesktopController(methodChannel: channel);
      final first = controller.refresh();
      final second = controller.refresh();
      controller.dispose();
      reply.complete({'android_ok': true});
      await Future.wait([first, second]);
      expect(calls, 1);
    },
  );

  test(
    'PhoneDesktopStatus parses Self-ADB status map and computes summaryLabel',
    () {
      final active = PhoneDesktopStatus.fromMap({
        'android_ok': true,
        'sdk_int': 35,
        'wireless_debugging': true,
        'paired': true,
        'connected': true,
        'display_active': true,
        'display_id': 5,
        'width': 720,
        'height': 1560,
        'bridge_port': 41234,
      });
      expect(active.displayActive, isTrue);
      expect(active.summaryLabel, '运行中 · #5');

      final unpaired = PhoneDesktopStatus.fromMap({
        'android_ok': true,
        'paired': false,
      });
      expect(unpaired.summaryLabel, '未配对无线调试');
    },
  );

  test('mapTouchToDisplay scales and clamps coordinates accurately', () {
    final pt = PhoneDesktopController.mapTouchToDisplay(
      localX: 150,
      localY: 325,
      boxWidth: 300,
      boxHeight: 650,
      displayWidth: 720,
      displayHeight: 1560,
    );
    expect(pt.x, closeTo(360, 0.01));
    expect(pt.y, closeTo(780, 0.01));
  });
}
