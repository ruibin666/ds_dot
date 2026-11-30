import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/gateway/gateway_client.dart';
import 'package:personal_agent_mobile/gateway/gateway_exception.dart';
import 'package:personal_agent_mobile/gateway/gateway_models.dart';
import 'package:personal_agent_mobile/settings/settings_service_status.dart';

class ProbeClient extends GatewayClient {
  bool live = true;
  Object? error;
  @override
  Future<bool> probeLive() async {
    if (error != null) throw error!;
    return live;
  }
}

void main() {
  test('registered fields match service and status labels', () {
    expect(GatewayServiceType.values.map((e) => e.label), [
      '本地引擎',
      '远程服务',
      '未知错误',
    ]);
    expect(GatewayServiceStatus.values.map((e) => e.label), [
      '在线',
      '离线',
      '未知错误',
    ]);
  });

  test('service type follows explicit selected connection, not hostname', () {
    final client = ProbeClient();
    addTearDown(() => client.close(force: true));
    expect(client.serviceType, GatewayServiceType.unknown);
    client.selectServer(Uri.parse('http://localhost:3091'));
    expect(client.serviceType, GatewayServiceType.remote);
    client.selectServer(
      Uri.parse('http://localhost:3091'),
      serviceType: GatewayServiceType.local,
    );
    expect(client.serviceType, GatewayServiceType.local);
  });

  test('probe distinguishes online, offline and unexpected errors', () async {
    final client = ProbeClient();
    addTearDown(() => client.close(force: true));
    expect(await readServiceStatus(null), GatewayServiceStatus.offline);
    expect(await readServiceStatus(client), GatewayServiceStatus.offline);
    client.selectServer(Uri.parse('http://localhost'));
    expect(await readServiceStatus(client), GatewayServiceStatus.online);
    client.live = false;
    expect(await readServiceStatus(client), GatewayServiceStatus.unknown);
    for (final error in <Object>[
      const SocketException('network'),
      TimeoutException('timeout'),
      const GatewayException(
        state: GatewayAccountState.offline,
        code: 'timeout',
      ),
    ]) {
      client.error = error;
      expect(await readServiceStatus(client), GatewayServiceStatus.offline);
    }
    for (final error in <Object>[
      const FormatException('invalid response'),
      const GatewayException(
        state: GatewayAccountState.connectionError,
        code: 'invalid_response',
      ),
      const GatewayException(
        state: GatewayAccountState.notReady,
        code: 'not_ready',
      ),
    ]) {
      client.error = error;
      expect(await readServiceStatus(client), GatewayServiceStatus.unknown);
    }
  });
}
