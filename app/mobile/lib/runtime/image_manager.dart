import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import 'package:crypto/crypto.dart';

import 'runtime_controller.dart';
import 'runtime_models.dart';
import 'update_sources.dart';

typedef DownloadProgressCallback = void Function(
  int receivedBytes,
  int totalBytes,
  String stage,
);

class ManifestFetchResult {
  const ManifestFetchResult({
    required this.manifest,
    required this.sourceLabel,
    this.mirrorId,
  });

  final RuntimeManifest manifest;
  final String sourceLabel;
  final String? mirrorId;
}

class KernelUpdateCheck {
  const KernelUpdateCheck({
    required this.manifest,
    required this.artifact,
    required this.sourceLabel,
    this.installedVersion,
    this.mirrorId,
  });

  final RuntimeManifest manifest;
  final ArtifactSpec artifact;
  final String sourceLabel;
  final String? installedVersion;
  final String? mirrorId;

  bool get hasUpdate =>
      installedVersion == null || installedVersion != artifact.version;
}

/// Downloads, HTTP-Range resumes, SHA-256 verifies (off UI isolate), and atomically
/// installs kernel/rootfs archives without touching `dsh-home` user data.
class ImageManager {
  ImageManager(this._controller, {UpdateSources? sources})
    : _sources = sources ?? UpdateSources.defaults();

  final RuntimeController _controller;
  final UpdateSources _sources;
  static bool _installing = false;
  static Future<void> _exclusive(Future<void> Function() action) async {
    if (_installing) throw StateError(tr('已有安装或更新正在进行'));
    _installing = true;
    try {
      await action();
    } finally {
      _installing = false;
    }
  }

  Future<Map<String, dynamic>> _settings() async {
    final settings = await _controller.updateSettings();
    if ((settings['repo'] as String).isEmpty) settings['repo'] = _sources.repo;
    return settings;
  }

  // Authorization is only attached to the configured GitHub repository API.
  // Redirects (including GitHub's signed asset URLs) never inherit credentials.
  Future<HttpClientResponse> _get(
    HttpClient client,
    Uri uri, {
    bool binary = false,
    int offset = 0,
  }) async {
    final settings = await _settings();
    final repo = settings['repo'] as String;
    for (var redirects = 0; redirects < 6; redirects++) {
      if (uri.scheme != 'https' || uri.userInfo.isNotEmpty) {
        throw StateError(tr('发布源需要 HTTPS'));
      }
      final request = await client
          .getUrl(uri)
          .timeout(const Duration(seconds: 15));
      request.followRedirects = false;
      request.headers.set(HttpHeaders.acceptEncodingHeader, 'identity');
      request.headers.set(
        HttpHeaders.acceptHeader,
        binary ? 'application/octet-stream' : 'application/vnd.github+json',
      );
      if (offset > 0) {
        request.headers.set(HttpHeaders.rangeHeader, 'bytes=$offset-');
      }
      if (redirects == 0 &&
          repo.isNotEmpty &&
          uri.host == 'api.github.com' &&
          uri.port == 443 &&
          uri.path.startsWith('/repos/$repo/')) {
        final token = await _controller.updateToken();
        if (token.isNotEmpty) {
          request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
        }
        request.headers.set('X-GitHub-Api-Version', '2022-11-28');
      }
      final response = await request.close().timeout(
        const Duration(seconds: 20),
      );
      if (![301, 302, 303, 307, 308].contains(response.statusCode)) {
        return response;
      }
      final location = response.headers.value(HttpHeaders.locationHeader);
      await response.drain<void>();
      if (location == null) throw StateError(tr('下载地址重定向无效'));
      uri = uri.resolve(location);
    }
    throw StateError(tr('下载地址重定向次数过多'));
  }

  Future<String> _readText(Uri uri, {bool binary = false}) async {
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 15);
    try {
      final response = await _get(client, uri, binary: binary);
      if (response.statusCode != 200) {
        await response.drain<void>();
        throw StateError(tr("发布源请求失败（HTTP {arg0}）", [response.statusCode]));
      }
      final bytes = <int>[];
      await for (final chunk in response.timeout(const Duration(seconds: 20))) {
        bytes.addAll(chunk);
        if (bytes.length > 1024 * 1024) throw StateError(tr('发布清单超过大小限制'));
      }
      return utf8.decode(bytes);
    } finally {
      client.close(force: true);
    }
  }

  Future<Uri> _githubAsset(String repo, String tag, String name) async {
    final release = jsonDecode(
      await _readText(
        Uri.https('api.github.com', '/repos/$repo/releases/tags/$tag'),
      ),
    ) as Map<String, dynamic>;
    final assets = (release['assets'] as List).cast<Map<String, dynamic>>();
    final asset = assets.where((a) => a['name'] == name).firstOrNull;
    if (asset == null) throw StateError(tr("发布中缺少 {arg0}", [name]));
    return Uri.https(
      'api.github.com',
      '/repos/$repo/releases/assets/${asset['id']}',
    );
  }

  Future<List<DownloadCandidate>> _artifactUrls(
    RuntimeManifest manifest,
    ArtifactSpec artifact,
    String? mirror,
  ) async {
    final settings = await _settings();
    final configuredMirror = mirror ?? settings['mirror'] as String;
    final urls = <DownloadCandidate>[];
    // Private GitHub stays the primary source; OSS receives no GitHub credentials.
    try {
      urls.add(
        DownloadCandidate(
          url: await _githubAsset(
            manifest.githubRepo,
            artifact.githubTag.isEmpty
                ? manifest.githubTag
                : artifact.githubTag,
            artifact.path.split('/').last,
          ),
          label: 'GitHub',
          mirrorId: 'github',
        ),
      );
    } catch (_) {
      if (configuredMirror.isEmpty && manifest.mirrors.isEmpty) rethrow;
    }
    for (final uri in manifest.candidateUrlsFor(
      artifact,
      customMirrorBase: configuredMirror,
    )) {
      if (uri.scheme != 'https' || uri.userInfo.isNotEmpty) {
        throw StateError(tr('镜像源需要 HTTPS'));
      }
      urls.add(
        DownloadCandidate(url: uri, label: tr('镜像源'), mirrorId: uri.host),
      );
    }
    return urls;
  }

  Future<void> _validateManifest(
    RuntimeManifest manifest, {
    bool compatibility = true,
    bool bundled = false,
  }) async {
    final settings = await _settings();
    final paths = await _controller.getPaths();
    if (manifest.schemaVersion != 2 ||
        manifest.releaseSequence <= 0 ||
        (!bundled &&
            (manifest.channel != settings['channel'] ||
                manifest.githubRepo != settings['repo']))) {
      throw StateError(tr('发布清单与当前下载源不匹配'));
    }
    if (paths.abi != 'arm64-v8a' ||
        (compatibility && manifest.minAppBuild > paths.appBuild)) {
      throw StateError(tr('该内核需要更新客户端或其他设备架构'));
    }
    if (manifest.dataEpoch != 1) throw StateError(tr('此更新涉及不兼容的数据迁移'));
    if (!manifest.artifacts.containsKey('kernel') ||
        !manifest.githubTag.startsWith('android-${manifest.channel}-')) {
      throw StateError(tr('发布清单缺少内核或版本标识无效'));
    }
    final pathsToCheck = [
      ...manifest.artifacts.values,
      if (manifest.appArtifact != null) manifest.appArtifact!,
    ];
    for (final artifact in pathsToCheck) {
      if ((artifact.platform != 'linux-arm64' &&
              !(artifact.id == 'apk' &&
                  artifact.platform == 'android-arm64')) ||
          (artifact.githubTag.isNotEmpty &&
              !RegExp(r'^[A-Za-z0-9._+-]+$').hasMatch(artifact.githubTag)) ||
          artifact.sizeBytes <= 0 ||
          !RegExp(r'^[a-f0-9]{64}$').hasMatch(artifact.sha256) ||
          !RegExp(r'^[A-Za-z0-9._-]+$').hasMatch(artifact.version) ||
          artifact.path
              .split('/')
              .any(
                (p) =>
                    p.isEmpty ||
                    p == '.' ||
                    p == '..' ||
                    !RegExp(r'^[A-Za-z0-9._-]+$').hasMatch(p),
              )) {
        throw StateError(tr('安装包清单无效'));
      }
    }
    if (!bundled) {
      final trusted = File('${paths.filesDir}/kernel/release-high-water.json');
      final old = trusted.existsSync()
          ? jsonDecode(trusted.readAsStringSync()) as Map<String, dynamic>
          : <String, dynamic>{};
      final sequence = (old['sequence'] as num?)?.toInt() ?? 0;
      final kernelHash = manifest.artifacts['kernel']?.sha256;
      if (manifest.releaseSequence < sequence ||
          (manifest.releaseSequence == sequence &&
              old['sha256'] != kernelHash)) {
        throw StateError(tr('发布源返回了旧版或冲突清单'));
      }
      trusted.parent.createSync(recursive: true);
      final temporary = File('${trusted.path}.tmp');
      temporary.writeAsStringSync(
        jsonEncode({
          'sequence': manifest.releaseSequence,
          'sha256': kernelHash,
        }),
        flush: true,
      );
      temporary.renameSync(trusted.path);
    }
    if (!compatibility) return;
    final installed = await _controller.inspectInstalled();
    final currentMeta = File('${paths.kernelDir}/kernel-meta.json');
    if (currentMeta.existsSync()) {
      final metadata =
          jsonDecode(currentMeta.readAsStringSync()) as Map<String, dynamic>;
      if ((metadata['data_epoch'] ?? 1) != manifest.dataEpoch) {
        throw StateError(tr('新旧内核的数据格式不兼容'));
      }
    }
    if (manifest.rootfsVersions.isEmpty ||
        (installed.rootfsInstalled &&
            !manifest.rootfsVersions.contains(installed.rootfsVersion))) {
      throw StateError(tr('此内核与本机 Linux 环境不兼容'));
    }
    if (!installed.rootfsInstalled &&
        !manifest.rootfsVersions.contains(
          manifest.artifacts['android-proot-base']?.version,
        )) {
      throw StateError(tr('安装清单缺少兼容的 Linux 基础包'));
    }
  }

  Future<RuntimeManifest> fetchManifest(
    Uri manifestUri, {
    Duration connectTimeout = const Duration(seconds: 15),
  }) async {
    final envelope = await _readText(
      manifestUri,
      binary: manifestUri.host == 'api.github.com',
    );
    final payload = jsonDecode(
      await _controller.verifyRelease(envelope),
    ) as Map<String, dynamic>;
    if (payload['product'] != 'personal-agent-android' ||
        DateTime.parse(payload['expires_at'] as String)
            .isBefore(DateTime.now()) ||
        DateTime.parse(payload['published_at'] as String)
            .isAfter(DateTime.now().add(const Duration(minutes: 10)))) {
      throw StateError(tr('发布清单已过期或时间无效'));
    }
    final manifest = RuntimeManifest.fromJson(payload);
    await _validateManifest(manifest, compatibility: false);
    return manifest;
  }

  Future<ManifestFetchResult> fetchManifestWithFallback({
    String? customMirrorBase,
  }) async {
    final settings = await _settings();
    final repo = settings['repo'] as String;
    final channel = settings['channel'] as String;
    final mirror = customMirrorBase ?? settings['mirror'] as String;
    Object? failure;
    try {
      if (!RegExp(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$').hasMatch(repo)) {
        throw StateError(tr('请设置发布仓库'));
      }
      final releases = (jsonDecode(
        await _readText(
          Uri.https('api.github.com', '/repos/$repo/releases', {
            'per_page': '100',
          }),
        ),
      ) as List).cast<Map<String, dynamic>>();
      // GitHub list order is not publication order when tags share a commit.
      releases.sort(
        (a, b) =>
            DateTime.parse(
              b['published_at'] as String? ?? b['created_at'] as String,
            ).compareTo(
              DateTime.parse(
                a['published_at'] as String? ?? a['created_at'] as String,
              ),
            ),
      );
      final release = releases
          .where(
            (r) =>
                r['draft'] != true &&
                (r['tag_name'] as String).startsWith('android-$channel-'),
          )
          .firstOrNull;
      if (release == null) throw StateError(tr('仓库中没有该通道的发布版本'));
      final url = await _githubAsset(
        repo,
        release['tag_name'] as String,
        'manifest.json',
      );
      return ManifestFetchResult(
        manifest: await fetchManifest(url),
        sourceLabel: 'GitHub',
        mirrorId: 'github',
      );
    } catch (e) {
      failure = e;
    }
    if (mirror.isNotEmpty) {
      try {
        final url = Uri.parse(
          '${mirror.replaceAll(RegExp(r'/+$'), '')}/channels/$channel.json',
        );
        return ManifestFetchResult(
          manifest: await fetchManifest(url),
          sourceLabel: tr('镜像源'),
          mirrorId: 'oss',
        );
      } catch (e) {
        failure = e;
      }
    }
    throw StateError(tr("无法取得有效发布清单：{arg0}", [failure]));
  }

  /// Copies the signed desktop layer from APK assets when this build includes it.
  Future<RuntimeManifest?> bundledDesktopManifest() async {
    final envelope = await _controller.copyBundledDesktop();
    if (envelope == null) return null;
    return RuntimeManifest.fromJson(
      jsonDecode(await _controller.verifyRelease(envelope))
          as Map<String, dynamic>,
    );
  }

  /// Checks for a newer kernel without touching rootfs.
  Future<KernelUpdateCheck> checkKernelUpdate({
    String? customMirrorBase,
  }) async {
    final fetched = await fetchManifestWithFallback(
      customMirrorBase: customMirrorBase,
    );
    final kernel = fetched.manifest.artifacts['kernel'];
    if (kernel == null) {
      throw StateError(tr('镜像清单中缺少 kernel 产物描述'));
    }
    final installed = await _controller.inspectInstalled();
    return KernelUpdateCheck(
      manifest: fetched.manifest,
      artifact: kernel,
      sourceLabel: fetched.sourceLabel,
      installedVersion: installed.kernelVersion,
      mirrorId: fetched.mirrorId,
    );
  }

  /// Incrementally updates ONLY the `kernel` slot (~42 MB), preserving `rootfs` (137 MB)
  /// and `dsh-home` user data. Restarts the local Gateway if it was running.
  Future<void> updateKernelOnly({
    required KernelUpdateCheck check,
    String? customMirrorBase,
    DownloadProgressCallback? onProgress,
  }) async {
    await installArtifact(
      manifest: check.manifest,
      artifact: check.artifact,
      slot: 'kernel',
      customMirrorBase: customMirrorBase,
      onProgress: onProgress,
    );
  }

  /// Downloads [artifact] with HTTP Range resume and automatic mirror fallback, verifies
  /// SHA-256 off the UI isolate, and atomically swaps `<filesDir>/<slot>/current`.
  Future<void> installArtifact({
    required RuntimeManifest manifest,
    required ArtifactSpec artifact,
    required String slot,
    bool bundled = false,
    String? customMirrorBase,
    DownloadProgressCallback? onProgress,
    void Function(double fraction)? onStageProgress,
  }) => _exclusive(
    () => _installArtifact(
      manifest: manifest,
      artifact: artifact,
      slot: slot,
      bundled: bundled,
      customMirrorBase: customMirrorBase,
      onProgress: onProgress,
      onStageProgress: onStageProgress,
    ),
  );

  Future<void> _installArtifact({
    required RuntimeManifest manifest,
    required ArtifactSpec artifact,
    required String slot,
    bool bundled = false,
    String? customMirrorBase,
    DownloadProgressCallback? onProgress,
    void Function(double fraction)? onStageProgress,
  }) async {
    if (!['kernel', 'rootfs'].contains(slot)) throw StateError(tr('未知安装目标'));
    final paths = await _controller.getPaths();
    final downloadDir = Directory('${paths.cacheDir}/downloads')
      ..createSync(recursive: true);
    final partFile = File(
      '${downloadDir.path}/${artifact.id}-${artifact.sha256}.tar.gz.part',
    );
    await _validateManifest(manifest, bundled: bundled);
    final candidates = bundled
        ? [
            DownloadCandidate(
              url: Uri.parse('https://bundled.invalid'),
              label: tr('内置环境'),
              mirrorId: 'bundled',
            ),
          ]
        : await _artifactUrls(manifest, artifact, customMirrorBase);
    if (candidates.isEmpty) {
      throw StateError('No mirror URLs available for ${artifact.id}');
    }

    Object? lastError;
    var verified = false;
    for (final candidate in candidates) {
      for (var attempt = 0; attempt < 2; attempt++) {
        try {
          await _downloadResumable(
            candidate,
            partFile,
            artifact.sizeBytes,
            onProgress,
          );
          onProgress?.call(
            artifact.sizeBytes,
            artifact.sizeBytes,
            tr("校验 SHA-256（经由 {arg0}）...", [candidate.label]),
          );
          final digest = await _sha256FileOffIsolate(partFile);
          if (digest != artifact.sha256) {
            if (partFile.existsSync()) partFile.deleteSync();
            lastError = StateError(
              tr("SHA-256 不匹配: got {arg0} expected {arg1}", [
                digest,
                artifact.sha256,
              ]),
            );
            break; // Corrupt on this mirror; move to next mirror.
          }
          verified = true;
          break;
        } catch (e) {
          lastError = e;
        }
      }
      if (verified) break;
    }
    if (!verified) {
      throw StateError(
        tr("所有镜像源下载失败 ({arg0}): {arg1}", [artifact.id, lastError]),
      );
    }

    onStageProgress?.call(.2);
    final slotRoot = Directory('${paths.filesDir}/$slot')
      ..createSync(recursive: true);
    final stagingDir = Directory(
      '${slotRoot.path}/staging-${artifact.version}',
    );
    if (stagingDir.existsSync()) stagingDir.deleteSync(recursive: true);
    stagingDir.createSync(recursive: true);

    onProgress?.call(
      artifact.sizeBytes,
      artifact.sizeBytes,
      tr("正在解压 {arg0} v{arg1}...", [artifact.id, artifact.version]),
    );
    await _controller.extractTarGz(partFile.path, stagingDir.path);
    onStageProgress?.call(.8);
    if (partFile.existsSync()) partFile.deleteSync();

    if (slot == 'kernel') {
      final metadata = jsonDecode(
        File('${stagingDir.path}/kernel-meta.json').readAsStringSync(),
      ) as Map<String, dynamic>;
      if (metadata['kernel_version'] != artifact.version ||
          metadata['data_epoch'] != manifest.dataEpoch ||
          metadata['platform'] != 'linux-arm64' ||
          !File('${stagingDir.path}/dsh-cli/bin/ds-dot').existsSync()) {
        throw StateError(tr('解压后的内核身份不匹配'));
      }
      final status = await _controller.getStatus();
      final profile = status.profile == RuntimeProfile.xfceDesktop.id
          ? RuntimeProfile.xfceDesktop
          : RuntimeProfile.linuxCli;
      await _controller.stopAndWait();
      var activated = false;
      try {
        await _controller.activateKernel(
          stagingDir.path,
          artifact,
          manifest,
          status.running,
          previousProfile: profile.id,
        );
        activated = true;
        onProgress?.call(
          artifact.sizeBytes,
          artifact.sizeBytes,
          tr('正在重启并验证新内核…'),
        );
        await _controller.startProfile(profile);
        await _controller.verifyRunningKernel(artifact.version);
        await _controller.confirmKernel(artifact.version);
      } catch (error) {
        await _controller.stopAndWait();
        if (activated) await _controller.rollbackKernel();
        if (status.running) await _controller.startProfile(profile);
        throw StateError(tr("更新验证失败，已执行恢复：{arg0}", [error]));
      }
      if (!status.running) await _controller.stopAndWait();
    } else {
      final currentDir = Directory('${slotRoot.path}/current');
      final previousDir = Directory('${slotRoot.path}/previous');
      if (previousDir.existsSync()) previousDir.deleteSync(recursive: true);
      if (currentDir.existsSync()) currentDir.renameSync(previousDir.path);
      try {
        stagingDir.renameSync(currentDir.path);
      } catch (_) {
        if (previousDir.existsSync()) previousDir.renameSync(currentDir.path);
        rethrow;
      }
      File('${slotRoot.path}/version.txt')
          .writeAsStringSync('${artifact.version}\n', flush: true);
    }
    onStageProgress?.call(1);
    onProgress?.call(
      artifact.sizeBytes,
      artifact.sizeBytes,
      tr("已安装 {arg0} v{arg1}", [artifact.id, artifact.version]),
    );
  }

  /// Downloads, SHA-256 verifies, and extracts an incremental overlay tarball (such as
  /// `xfce4-desktop`) into a staged rootfs, using the same recoverable slot switch as the kernel.
  Future<void> installOverlayLayer({
    required RuntimeManifest manifest,
    required ArtifactSpec artifact,
    bool bundled = false,
    String? customMirrorBase,
    DownloadProgressCallback? onProgress,
  }) => _exclusive(
    () => _installOverlayLayer(
      manifest: manifest,
      artifact: artifact,
      bundled: bundled,
      customMirrorBase: customMirrorBase,
      onProgress: onProgress,
    ),
  );

  Future<void> _installOverlayLayer({
    required RuntimeManifest manifest,
    required ArtifactSpec artifact,
    bool bundled = false,
    String? customMirrorBase,
    DownloadProgressCallback? onProgress,
  }) async {
    final paths = await _controller.getPaths();
    final rootfsCurrent = Directory(paths.rootfsDir);
    if (!rootfsCurrent.existsSync()) {
      throw StateError(tr('请先安装基础 Linux 运行环境（rootfs）后再安装扩展桌面'));
    }

    final downloadDir = Directory('${paths.cacheDir}/downloads')
      ..createSync(recursive: true);
    final partFile = File(
      '${downloadDir.path}/${artifact.id}-${artifact.sha256}.tar.gz.part',
    );
    await _validateManifest(manifest, bundled: bundled);
    final candidates = bundled
        ? <DownloadCandidate>[]
        : await _artifactUrls(manifest, artifact, customMirrorBase);
    if (!bundled && candidates.isEmpty) {
      throw StateError('No mirror URLs available for ${artifact.id}');
    }

    Object? lastError;
    var verified = false;
    if (bundled) {
      onProgress?.call(
        artifact.sizeBytes,
        artifact.sizeBytes,
        tr('校验内置桌面安装包…'),
      );
      verified =
          partFile.existsSync() &&
          partFile.lengthSync() == artifact.sizeBytes &&
          await _sha256FileOffIsolate(partFile) == artifact.sha256;
      if (!verified) throw StateError(tr('内置桌面安装包校验失败'));
    }
    for (final candidate in candidates) {
      for (var attempt = 0; attempt < 2; attempt++) {
        try {
          await _downloadResumable(
            candidate,
            partFile,
            artifact.sizeBytes,
            onProgress,
          );
          onProgress?.call(
            artifact.sizeBytes,
            artifact.sizeBytes,
            tr("校验 SHA-256（经由 {arg0}）...", [candidate.label]),
          );
          final digest = await _sha256FileOffIsolate(partFile);
          if (digest != artifact.sha256) {
            if (partFile.existsSync()) partFile.deleteSync();
            lastError = StateError(
              tr("SHA-256 不匹配: got {arg0} expected {arg1}", [
                digest,
                artifact.sha256,
              ]),
            );
            break;
          }
          verified = true;
          break;
        } catch (e) {
          lastError = e;
        }
      }
      if (verified) break;
    }
    if (!verified) {
      throw StateError(
        tr("所有镜像源下载失败 ({arg0}): {arg1}", [artifact.id, lastError]),
      );
    }

    final status = await _controller.getStatus();
    final previousProfile = status.profile == RuntimeProfile.xfceDesktop.id
        ? RuntimeProfile.xfceDesktop
        : RuntimeProfile.linuxCli;
    final staging = '${paths.filesDir}/rootfs/staging-${artifact.version}';
    await _controller.stopAndWait();
    var activated = false;
    try {
      onProgress?.call(
        artifact.sizeBytes,
        artifact.sizeBytes,
        tr('正在准备桌面更新备份…'),
      );
      await _controller.stageDesktop(staging);
      onProgress?.call(
        artifact.sizeBytes,
        artifact.sizeBytes,
        tr('正在解压桌面与浏览器…'),
      );
      await _controller.extractTarGz(partFile.path, staging);
      await _controller.activateKernel(
        staging,
        artifact,
        manifest,
        status.running,
        slot: 'rootfs',
        previousProfile: previousProfile.id,
      );
      activated = true;
      onProgress?.call(
        artifact.sizeBytes,
        artifact.sizeBytes,
        tr('正在验证桌面与浏览器…'),
      );
      await _controller.startProfile(RuntimeProfile.xfceDesktop);
      await _controller.verifyDesktop(artifact.version);
      await _controller.confirmKernel(artifact.version);
    } catch (error) {
      await _controller.stopAndWait();
      if (activated) await _controller.rollbackKernel();
      if (status.running) await _controller.startProfile(previousProfile);
      throw StateError(tr("桌面更新失败，已执行恢复：{arg0}", [error]));
    }
    if (!status.running) {
      await _controller.stopAndWait();
    } else if (previousProfile != RuntimeProfile.xfceDesktop) {
      await _controller.stopAndWait();
      await _controller.startProfile(previousProfile);
    }
    if (partFile.existsSync()) partFile.deleteSync();
    onProgress?.call(
      artifact.sizeBytes,
      artifact.sizeBytes,
      tr("已安装桌面与浏览器 v{arg0}", [artifact.version]),
    );
  }

  Future<void> bootstrapBundled({
    DownloadProgressCallback? onProgress,
    void Function(double fraction)? onPreparationProgress,
  }) async {
    var installed = await _controller.inspectInstalled();
    if (installed.readyForLinux) {
      onPreparationProgress?.call(1);
      return;
    }
    onPreparationProgress?.call(0);
    final envelope = await _controller.copyBundledBase();
    final manifest = RuntimeManifest.fromJson(
      jsonDecode(await _controller.verifyRelease(envelope))
          as Map<String, dynamic>,
    );
    final totalBytes =
        manifest.artifacts['android-proot-base']!.sizeBytes +
        manifest.artifacts['kernel']!.sizeBytes;
    var completedBytes = 0;
    for (final entry in {
      'rootfs': 'android-proot-base',
      'kernel': 'kernel',
    }.entries) {
      installed = await _controller.inspectInstalled();
      if (entry.key == 'rootfs'
          ? installed.rootfsInstalled
          : installed.kernelInstalled) {
        completedBytes += manifest.artifacts[entry.value]!.sizeBytes;
        onPreparationProgress?.call(completedBytes / totalBytes);
        continue;
      }
      await installArtifact(
        manifest: manifest,
        artifact: manifest.artifacts[entry.value]!,
        slot: entry.key,
        bundled: true,
        onProgress: onProgress,
        onStageProgress: (fraction) => onPreparationProgress?.call(
          (completedBytes +
                  manifest.artifacts[entry.value]!.sizeBytes * fraction) /
              totalBytes,
        ),
      );
      completedBytes += manifest.artifacts[entry.value]!.sizeBytes;
    }
  }

  Future<String> downloadApp(
    RuntimeManifest manifest, {
    DownloadProgressCallback? onProgress,
  }) async {
    await _validateManifest(manifest, compatibility: false);
    final artifact = manifest.appArtifact!;
    final paths = await _controller.getPaths();
    final file = File(
      '${paths.cacheDir}/downloads/apk-${artifact.sha256}.part',
    );
    file.parent.createSync(recursive: true);
    Object? failure;
    for (final candidate in await _artifactUrls(manifest, artifact, null)) {
      try {
        await _downloadResumable(
          candidate,
          file,
          artifact.sizeBytes,
          onProgress,
        );
        if (await _sha256FileOffIsolate(file) != artifact.sha256) {
          file.deleteSync();
          throw StateError(tr('APK 校验失败'));
        }
        final target = File(
          '${paths.cacheDir}/downloads/update-${manifest.appBuild}.apk',
        );
        if (target.existsSync()) target.deleteSync();
        file.renameSync(target.path);
        return target.path;
      } catch (error) {
        failure = error;
      }
    }
    throw StateError(tr("客户端下载失败：{arg0}", [failure]));
  }

  /// Removes an installed runtime slot (`kernel` or `rootfs`) without touching `dsh-home`.
  Future<void> removeSlot(String slot) async {
    final paths = await _controller.getPaths();
    final dir = Directory('${paths.filesDir}/$slot');
    if (dir.existsSync()) dir.deleteSync(recursive: true);
  }

  Future<void> _downloadResumable(
    DownloadCandidate candidate,
    File part,
    int expectedBytes,
    DownloadProgressCallback? onProgress,
  ) async {
    var offset = part.existsSync() ? part.lengthSync() : 0;
    if (expectedBytes > 0 && offset > expectedBytes) {
      part.deleteSync();
      offset = 0;
    }
    if (expectedBytes > 0 && offset == expectedBytes) {
      onProgress?.call(
        offset,
        expectedBytes,
        tr("复用已下载缓存（经由 {arg0}）", [candidate.label]),
      );
      return;
    }

    final isLoopback =
        candidate.url.host == '127.0.0.1' || candidate.url.host == 'localhost';
    final connectTimeout = isLoopback
        ? const Duration(seconds: 3)
        : const Duration(seconds: 15);
    final client = HttpClient()..connectionTimeout = connectTimeout;
    try {
      final response = await _get(
        client,
        candidate.url,
        binary: true,
        offset: offset,
      );

      var append = false;
      if (response.statusCode == HttpStatus.partialContent) {
        final range = response.headers.value(HttpHeaders.contentRangeHeader);
        if (range == null ||
            !range.startsWith('bytes $offset-') ||
            !range.endsWith('/$expectedBytes')) {
          await response.drain<void>();
          if (part.existsSync()) part.deleteSync();
          throw StateError(tr('断点下载范围不匹配'));
        }
        append = true;
      } else if (response.statusCode == HttpStatus.ok) {
        offset = 0;
      } else if (response.statusCode ==
          HttpStatus.requestedRangeNotSatisfiable) {
        await response.drain<void>().catchError((_) {});
        if (expectedBytes > 0 && offset == expectedBytes) return;
        if (part.existsSync()) part.deleteSync();
        throw HttpException('HTTP 416', uri: candidate.url);
      } else {
        await response.drain<void>().catchError((_) {});
        throw HttpException('HTTP ${response.statusCode}', uri: candidate.url);
      }

      final total = expectedBytes > 0
          ? expectedBytes
          : (response.contentLength > 0 ? offset + response.contentLength : 0);
      final sink = part.openWrite(
        mode: append ? FileMode.append : FileMode.write,
      );
      var received = offset;
      var reported = offset;
      onProgress?.call(
        received,
        total,
        tr("下载中（经由 {arg0}）", [candidate.label]),
      );
      try {
        await for (final chunk in response.timeout(
          const Duration(seconds: 30),
        )) {
          sink.add(chunk);
          received += chunk.length;
          if (received > expectedBytes) throw StateError(tr('安装包超过清单大小'));
          if (received - reported >= 256 * 1024 ||
              (total > 0 && received >= total)) {
            reported = received;
            onProgress?.call(
              received,
              total,
              tr("下载中（经由 {arg0}）", [candidate.label]),
            );
          }
        }
      } finally {
        await sink.close();
      }
      if (total > 0 && received != total) {
        throw HttpException(
          tr("连接中断 ({arg0}/{arg1} bytes)", [received, total]),
          uri: candidate.url,
        );
      }
    } finally {
      client.close(force: true);
    }
  }

  Future<String> _sha256FileOffIsolate(File file) {
    final path = file.path;
    return Isolate.run(() async {
      final digest = await sha256.bind(File(path).openRead()).first;
      return digest.toString().toLowerCase();
    });
  }
}
