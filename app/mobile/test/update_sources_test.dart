import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/runtime/update_sources.dart';

void main() {
  test('manifestCandidates orders custom → usb-dev → self-hosted → github → accelerators', () {
    const sources = UpdateSources(
      repo: 'org/repo',
      includeUsbDev: true,
      accelerators: publicGithubAccelerators,
      selfHostedMirror: 'https://dl.example.com',
    );
    final candidates = sources.manifestCandidates(
      customMirrorBase: 'http://10.0.0.2:8787',
    );
    expect(candidates.map((c) => c.id).toList(), [
      'custom',
      'usb-dev',
      'self-hosted',
      'github',
      'manifest:ghfast',
      'manifest:gh-proxy',
    ]);
    expect(candidates[0].url.toString(), 'http://10.0.0.2:8787/manifest.json');
    expect(candidates[1].connectTimeout.inMilliseconds, lessThanOrEqualTo(2000));
    expect(candidates[2].url.toString(), 'https://dl.example.com/manifest.json');
    expect(
      candidates[4].url.toString(),
      'https://ghfast.top/https://github.com/org/repo/releases/latest/download/manifest.json',
    );
  });

  test('expandDownloadUrls keeps non-GitHub URLs verbatim and expands GitHub URLs with preferred mirror first', () {
    const sources = UpdateSources(repo: 'org/repo', accelerators: publicGithubAccelerators);
    final expanded = sources.expandDownloadUrls(
      [
        Uri.parse('http://127.0.0.1:8787/dsh-kernel.tar.gz'),
        Uri.parse('https://github.com/org/repo/releases/download/v1.0.0/dsh-kernel.tar.gz'),
      ],
      preferredMirrorId: 'gh-proxy',
    );
    expect(expanded.map((e) => e.url.toString()).toList(), [
      'http://127.0.0.1:8787/dsh-kernel.tar.gz',
      'https://github.com/org/repo/releases/download/v1.0.0/dsh-kernel.tar.gz',
      'https://gh-proxy.com/https://github.com/org/repo/releases/download/v1.0.0/dsh-kernel.tar.gz',
      'https://ghfast.top/https://github.com/org/repo/releases/download/v1.0.0/dsh-kernel.tar.gz',
    ]);
  });
}
