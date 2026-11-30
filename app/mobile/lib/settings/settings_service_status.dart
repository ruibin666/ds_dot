import 'dart:async';
import 'dart:io';

import '../gateway/gateway_client.dart';
import '../gateway/gateway_exception.dart';
import '../gateway/gateway_models.dart';

/// Reachability of the selected service, independent of cached account data.
Future<GatewayServiceStatus> readServiceStatus(GatewayClient? client) async {
  if (client?.origin == null) return GatewayServiceStatus.offline;
  try {
    return await client!.probeLive()
        ? GatewayServiceStatus.online
        : GatewayServiceStatus.unknown;
  } on GatewayException catch (error) {
    return switch (error.state) {
      GatewayAccountState.offline ||
      GatewayAccountState.disconnected => GatewayServiceStatus.offline,
      _ => GatewayServiceStatus.unknown,
    };
  } on SocketException {
    return GatewayServiceStatus.offline;
  } on TimeoutException {
    return GatewayServiceStatus.offline;
  } catch (_) {
    return GatewayServiceStatus.unknown;
  }
}
