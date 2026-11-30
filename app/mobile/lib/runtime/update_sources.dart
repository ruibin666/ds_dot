/// Online mirror configuration and fallback ordering, modeled after DSHGo's
/// `update_config.dart`.
///
/// Build-time overrides (no code change needed):
/// - `--dart-define=PA_UPDATE_REPO=owner/repo`
/// - `--dart-define=PA_UPDATE_MIRROR=https://dl.example.com` (empty = disabled)
/// - `--dart-define=PA_UPDATE_FEED=https://dl.example.com/manifest.json`
/// - `--dart-define=PA_UPDATE_MIRRORS=https://ghfast.top/,https://gh-proxy.com/`
library;

import 'package:personal_agent_mobile/l10n/l10n.dart';

/// Online updates remain disabled until the distribution endpoint is chosen.
/// Bundled installation and existing source settings are retained.
const onlineUpdatesEnabled = false;

/// Default GitHub repository hosting mobile runtime releases.
const defaultUpdateRepo = String.fromEnvironment(
  'PA_UPDATE_REPO',
  defaultValue: 'ruibin666/ds_dot',
);

const _mirrorDefine = String.fromEnvironment('PA_UPDATE_MIRROR');
const _feedDefine = String.fromEnvironment('PA_UPDATE_FEED');
const _mirrorsDefine = String.fromEnvironment(
  'PA_UPDATE_MIRRORS',
  defaultValue: _unset,
);
const _unset = '\u0000';

/// Local USB reverse-proxy manifest used during development when plugged into a Mac.
final usbDevManifestUri = Uri.parse(
  'http://127.0.0.1:8787/manifest-local.json',
);

class UpdateMirror {
  const UpdateMirror({
    required this.id,
    required this.label,
    this.prefix,
    this.baseUrl,
  });

  final String id;
  final String label;

  /// Prefix accelerator for `github.com` URLs (`https://ghfast.top/https://github.com/...`).
  final String? prefix;

  /// Self-hosted mirror base URL serving `<baseUrl>/<artifactPath>`.
  final String? baseUrl;

  static const github = UpdateMirror(id: 'github', label: 'GitHub');

  Uri? rewriteGithub(Uri url) {
    if (url.host != 'github.com') return null;
    if (prefix == null) return url;
    return Uri.parse('$prefix$url');
  }
}

const publicGithubAccelerators = [
  UpdateMirror(
    id: 'ghfast',
    label: 'ghfast.top',
    prefix: 'https://ghfast.top/',
  ),
  UpdateMirror(
    id: 'gh-proxy',
    label: 'gh-proxy.com',
    prefix: 'https://gh-proxy.com/',
  ),
];

class ManifestCandidate {
  const ManifestCandidate({
    required this.id,
    required this.label,
    required this.url,
    required this.connectTimeout,
    this.mirrorId,
  });

  final String id;
  final String label;
  final Uri url;
  final Duration connectTimeout;
  final String? mirrorId;
}

class DownloadCandidate {
  const DownloadCandidate({
    required this.url,
    required this.label,
    this.mirrorId,
  });

  final Uri url;
  final String label;
  final String? mirrorId;
}

/// Ordered release manifest & download mirror resolver:
/// custom mirror → USB dev loopback (fast 1.5s fail-through when unplugged) →
/// self-hosted CN mirror → GitHub Releases → public GitHub accelerators.
class UpdateSources {
  const UpdateSources({
    required this.repo,
    this.selfHostedMirror,
    this.feedUrl,
    this.accelerators = const [],
    this.includeUsbDev = false,
  });

  final String repo;
  final String? selfHostedMirror;
  final Uri? feedUrl;
  final List<UpdateMirror> accelerators;
  final bool includeUsbDev;

  factory UpdateSources.defaults() {
    final mirror = _mirrorDefine.trim().replaceAll(RegExp(r'/+$'), '');
    final feed = _feedDefine.trim();
    final acc = _mirrorsDefine == _unset
        ? <UpdateMirror>[]
        : _mirrorsDefine
              .split(',')
              .map((s) => s.trim())
              .where((s) => s.isNotEmpty)
              .toList()
              .asMap()
              .entries
              .map(
                (e) => UpdateMirror(
                  id: 'custom${e.key}',
                  label: Uri.tryParse(e.value)?.host ?? e.value,
                  prefix: e.value.endsWith('/') ? e.value : '${e.value}/',
                ),
              )
              .toList();
    return UpdateSources(
      repo: defaultUpdateRepo,
      selfHostedMirror: mirror.isEmpty ? null : mirror,
      feedUrl: feed.isEmpty ? null : Uri.tryParse(feed),
      accelerators: acc,
    );
  }

  Uri githubLatestAsset(String name) =>
      Uri.parse('https://github.com/$repo/releases/latest/download/$name');

  List<ManifestCandidate> manifestCandidates({
    String? customMirrorBase,
    String? preferredMirrorId,
  }) {
    final out = <ManifestCandidate>[];
    final seen = <Uri>{};
    void add(ManifestCandidate c) {
      if (seen.add(c.url)) out.add(c);
    }

    final custom =
        customMirrorBase?.trim().replaceAll(RegExp(r'/+$'), '') ?? '';
    if (custom.isNotEmpty) {
      final uri = custom.endsWith('.json')
          ? Uri.tryParse(custom)
          : Uri.tryParse('$custom/manifest.json');
      if (uri != null) {
        add(
          ManifestCandidate(
            id: 'custom',
            label: uri.host.isEmpty ? custom : uri.host,
            url: uri,
            connectTimeout: const Duration(seconds: 8),
            mirrorId: 'custom',
          ),
        );
      }
    }

    if (includeUsbDev) {
      add(
        ManifestCandidate(
          id: 'usb-dev',
          label: tr('USB 本地源'),
          url: usbDevManifestUri,
          connectTimeout: const Duration(milliseconds: 1500),
          mirrorId: 'usb-dev',
        ),
      );
    }

    if (feedUrl != null) {
      add(
        ManifestCandidate(
          id: 'feed',
          label: feedUrl!.host,
          url: feedUrl!,
          connectTimeout: const Duration(seconds: 8),
          mirrorId: 'self-hosted',
        ),
      );
    } else if (selfHostedMirror != null) {
      final uri = Uri.parse('$selfHostedMirror/manifest.json');
      add(
        ManifestCandidate(
          id: 'self-hosted',
          label: uri.host,
          url: uri,
          connectTimeout: const Duration(seconds: 8),
          mirrorId: 'self-hosted',
        ),
      );
    }

    final ghManifest = githubLatestAsset('manifest.json');
    add(
      ManifestCandidate(
        id: 'github',
        label: 'GitHub',
        url: ghManifest,
        connectTimeout: const Duration(seconds: 8),
        mirrorId: UpdateMirror.github.id,
      ),
    );

    final orderedAcc = _preferFirst(
      accelerators,
      (m) => m.id == preferredMirrorId,
    );
    for (final mirror in orderedAcc) {
      final rewritten = mirror.rewriteGithub(ghManifest);
      if (rewritten != null) {
        add(
          ManifestCandidate(
            id: 'manifest:${mirror.id}',
            label: mirror.label,
            url: rewritten,
            connectTimeout: const Duration(seconds: 10),
            mirrorId: mirror.id,
          ),
        );
      }
    }
    return out;
  }

  /// Expands raw URLs (from manifest mirrors) through GitHub accelerators when
  /// applicable, keeping [preferredMirrorId] first.
  List<DownloadCandidate> expandDownloadUrls(
    List<Uri> urls, {
    String? preferredMirrorId,
  }) {
    final out = <DownloadCandidate>[];
    final seen = <Uri>{};
    final orderedAcc = _preferFirst(
      accelerators,
      (m) => m.id == preferredMirrorId,
    );

    for (final url in urls) {
      if (url.host != 'github.com') {
        if (seen.add(url)) {
          final isLoopback = url.host == '127.0.0.1' || url.host == 'localhost';
          out.add(
            DownloadCandidate(
              url: url,
              label: isLoopback ? tr('USB 本地源') : url.host,
              mirrorId: isLoopback ? 'usb-dev' : url.host,
            ),
          );
        }
        continue;
      }
      if (seen.add(url)) {
        out.add(
          DownloadCandidate(
            url: url,
            label: 'GitHub',
            mirrorId: UpdateMirror.github.id,
          ),
        );
      }
      for (final acc in orderedAcc) {
        final rewritten = acc.rewriteGithub(url);
        if (rewritten != null && seen.add(rewritten)) {
          out.add(
            DownloadCandidate(
              url: rewritten,
              label: acc.label,
              mirrorId: acc.id,
            ),
          );
        }
      }
    }
    return out;
  }

  static List<T> _preferFirst<T>(List<T> list, bool Function(T) test) {
    final idx = list.indexWhere(test);
    if (idx <= 0) return List.of(list);
    return [list[idx], ...list.sublist(0, idx), ...list.sublist(idx + 1)];
  }
}
