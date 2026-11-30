import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'gateway_models.dart';
import 'gateway_exception.dart';

/// Streaming SSE subscriber aligned with `gatewayConnection.mjs` `subscribeEvents`.
/// Supports `Last-Event-ID` resume and 500ms -> 5000ms exponential backoff.
class GatewaySseClient {
  GatewaySseClient({HttpClient? httpClient})
    : _httpClient = httpClient ?? HttpClient();

  final HttpClient _httpClient;

  Stream<GatewayStreamEvent> subscribe({
    required Uri origin,
    required String? Function() readAccessToken,
    Future<bool> Function()? onUnauthorized,
    String? initialLastEventId,
  }) {
    late StreamController<GatewayStreamEvent> controller;
    var cancelled = false;
    HttpClientRequest? activeRequest;
    StreamIterator<String>? lines;

    Future<void> pump() async {
      var lastEventId = initialLastEventId ?? '';
      var backoffMs = 500;

      while (!cancelled) {
        final token = readAccessToken();
        if (token == null || token.isEmpty) {
          await Future<void>.delayed(const Duration(milliseconds: 500));
          continue;
        }
        try {
          final uri = origin.resolve('/api/v1/events/stream');
          final req = await _httpClient
              .getUrl(uri)
              .timeout(const Duration(seconds: 10));
          activeRequest = req;
          if (cancelled) {
            req.abort();
            return;
          }
          req.followRedirects = false;
          req.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
          req.headers.set(HttpHeaders.acceptHeader, 'text/event-stream');
          if (lastEventId.isNotEmpty) {
            req.headers.set('Last-Event-ID', lastEventId);
          }

          final res = await req.close().timeout(const Duration(seconds: 10));
          if (res.statusCode == HttpStatus.unauthorized &&
              onUnauthorized != null) {
            await res.drain<void>();
            final refreshed = await onUnauthorized();
            if (refreshed) {
              backoffMs = 500;
              continue;
            }
            if (!cancelled) {
              controller.addError(
                const GatewayException(
                  state: GatewayAccountState.loginRequired,
                  code: 'login_required',
                ),
              );
            }
            return;
          }
          if (res.statusCode != HttpStatus.ok) {
            await res.drain<void>();
            await Future<void>.delayed(Duration(milliseconds: backoffMs));
            backoffMs = (backoffMs * 2).clamp(500, 5000);
            continue;
          }

          backoffMs = 500;
          var eventName = 'message';
          final dataLines = <String>[];

          lines = StreamIterator(
            res
                .transform(utf8.decoder)
                .transform(const LineSplitter())
                .timeout(const Duration(seconds: 45)),
          );
          while (await lines!.moveNext()) {
            final line = lines!.current;
            if (cancelled) break;
            if (line.isEmpty) {
              if (dataLines.isNotEmpty) {
                try {
                  final decoded = jsonDecode(dataLines.join('\n'));
                  if (decoded is Map<String, dynamic>) {
                    if (!cancelled) {
                      controller.add(
                        GatewayStreamEvent(
                          type: eventName,
                          payload: decoded,
                          id: lastEventId.isEmpty ? null : lastEventId,
                        ),
                      );
                    }
                  }
                } catch (_) {
                  // Ignore malformed SSE payload
                }
              }
              eventName = 'message';
              dataLines.clear();
            } else if (line.startsWith(':')) {
              continue;
            } else if (line.startsWith('event:')) {
              eventName = line.substring(6).trim();
            } else if (line.startsWith('id:')) {
              lastEventId = line.substring(3).trim();
            } else if (line.startsWith('data:')) {
              final value = line.substring(5);
              dataLines.add(value.startsWith(' ') ? value.substring(1) : value);
            }
          }
          if (!cancelled) {
            controller.addError(
              const GatewayException(
                state: GatewayAccountState.offline,
                code: 'stream_closed',
              ),
            );
            await Future<void>.delayed(Duration(milliseconds: backoffMs));
            backoffMs = (backoffMs * 2).clamp(500, 5000);
          }
        } catch (error) {
          if (cancelled) return;
          controller.addError(error);
          await Future<void>.delayed(Duration(milliseconds: backoffMs));
          backoffMs = (backoffMs * 2).clamp(500, 5000);
        } finally {
          await lines?.cancel();
          lines = null;
          activeRequest = null;
        }
      }
    }

    controller = StreamController<GatewayStreamEvent>(
      onListen: () {
        unawaited(pump());
      },
      onCancel: () {
        cancelled = true;
        activeRequest?.abort();
        unawaited(lines?.cancel());
      },
    );

    return controller.stream;
  }

  void close({bool force = false}) {
    _httpClient.close(force: force);
  }
}
