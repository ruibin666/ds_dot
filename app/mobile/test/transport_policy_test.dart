import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/gateway/gateway.dart';

void main() {
  test(
    'remote gateway requires TLS while embedded loopback remains available',
    () {
      final client = GatewayClient();
      for (final address in [
        'https://example.com',
        'http://127.0.0.1:3090',
        'http://localhost:3090',
        'http://[::1]:3090',
      ]) {
        expect(() => client.selectServer(Uri.parse(address)), returnsNormally);
      }
      for (final address in [
        'http://example.com',
        'http://192.168.1.2',
        'http://127.0.0.1.example.com',
      ]) {
        expect(
          () => client.selectServer(Uri.parse(address)),
          throwsArgumentError,
        );
      }
    },
  );
  test(
    'provider discovery refuses remote cleartext before sending a key',
    () async {
      await expectLater(
        GatewayClient().listProviderModelsDirect(
          'openai',
          'http://example.com',
          'synthetic-test-key',
        ),
        throwsA(isA<GatewayException>()),
      );
    },
  );
}
