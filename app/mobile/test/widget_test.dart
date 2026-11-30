import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/chat/chat_page.dart';
import 'package:personal_agent_mobile/gateway/gateway_models.dart';
import 'package:personal_agent_mobile/runtime/runtime_models.dart';

void main() {
  test('RuntimeManifest resolves custom mirror first, then GitHub and CN mirrors', () {
    final manifest = RuntimeManifest.fromJson({
      'schema_version': 1,
      'mirrors': [
        {'id': 'github', 'base_url': 'https://github.com/org/repo/releases/download/'},
        {'id': 'cn-mirror', 'base_url': 'https://mirror.example.cn/releases/download'},
      ],
      'artifacts': {
        'kernel': {
          'version': '0.2.2-rc.4',
          'path': '/kernel-v0.2.2-rc.4/dsh-kernel.tar.gz',
          'sha256': 'ABCDEF',
          'size_bytes': 1234,
        },
      },
    });

    final kernel = manifest.artifacts['kernel']!;
    expect(kernel.sha256, 'abcdef');
    final urls = manifest.candidateUrlsFor(kernel, customMirrorBase: 'https://custom.local/dl/');
    expect(urls.map((u) => u.toString()).toList(), [
      'https://custom.local/dl/kernel-v0.2.2-rc.4/dsh-kernel.tar.gz',
      'https://github.com/org/repo/releases/download/kernel-v0.2.2-rc.4/dsh-kernel.tar.gz',
      'https://mirror.example.cn/releases/download/kernel-v0.2.2-rc.4/dsh-kernel.tar.gz',
    ]);
  });

  test('GatewayCapabilities parses desktop and concurrency blocks', () {
    final caps = GatewayCapabilities.fromJson({
      'runtime': 'android-proot',
      'profile': 'xfce-desktop',
      'shell': 'full',
      'browser': 'chromium',
      'desktop': {'enabled': true, 'vnc_ws_path': '/api/v1/desktop/vnc'},
      'concurrency': {'mode': 'process', 'max_background_runs': 3},
      'kernel_version': '0.2.2-rc.4',
    });

    expect(caps.runtime, 'android-proot');
    expect(caps.desktopEnabled, true);
    expect(caps.vncWsPath, '/api/v1/desktop/vnc');
    expect(caps.maxBackgroundRuns, 3);
  });

  test('failed pending messages are ordered before newer replies instead of sticking at bottom', () {
    final failedAt = DateTime.utc(2026, 11, 27, 1, 41).millisecondsSinceEpoch;
    final rows = ChatPage.mergeMessagesWithPending(
      [
        const GatewayChatMessage(
          messageId: 'm1',
          role: 'user',
          text: '早上好',
          createdAt: '2026-11-27T01:50:03.000Z',
        ),
        const GatewayChatMessage(
          messageId: 'm2',
          role: 'assistant',
          text: '早上好 boss',
        ),
      ],
      [
        GatewayPendingMessage(
          clientMessageId: 'old-failed',
          text: '旧失败消息',
          createdAtMs: failedAt,
          state: 'failed',
        ),
      ],
    );

    expect(rows.map((r) => r.messageId).toList(), [
      'pending-old-failed',
      'm1',
      'm2',
    ]);
  });
}
