enum GatewayAccountState {
  disconnected,
  connecting,
  connected,
  offline,
  notReady,
  loginRequired,
  rateLimited,
  connectionError,
  identityChanged,
}

class GatewayException implements Exception {
  const GatewayException({
    required this.state,
    required this.code,
    this.httpStatus,
    this.requestId,
    this.message,
  });

  final GatewayAccountState state;
  final String code;
  final int? httpStatus;
  final String? requestId;
  final String? message;

  @override
  String toString() =>
      'GatewayException(state: $state, code: $code, httpStatus: $httpStatus, requestId: $requestId, message: $message)';
}
