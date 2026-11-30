import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter/services.dart';
import 'package:personal_agent_mobile/runtime/connection_prefs.dart';
import 'package:personal_agent_mobile/runtime/image_manager.dart';
import 'package:personal_agent_mobile/runtime/runtime_controller.dart';
import 'package:personal_agent_mobile/runtime/runtime_models.dart';
import 'package:personal_agent_mobile/settings/runtime_environment_controller.dart';

class FakeRuntime extends RuntimeController {
  FakeRuntime(this.dir);
  final Directory dir;
  bool kernel = false, base = false, desktop = false, running = false;
  bool readFails = false;
  String profile = 'stopped';
  final starts = <RuntimeProfile>[];
  @override
  Future<RuntimePaths> getPaths() async => RuntimePaths(
    filesDir: dir.path,
    cacheDir: dir.path,
    nativeLibDir: dir.path,
    dshHome: dir.path,
    kernelDir: '${dir.path}/kernel',
    rootfsDir: '${dir.path}/rootfs',
    abi: 'arm64-v8a',
    hasProot: true,
  );
  @override
  Future<InstalledRuntimeInfo> inspectInstalled() async {
    if (readFails) throw const FileSystemException('read failed');
    return InstalledRuntimeInfo(
      kernelInstalled: kernel,
      rootfsInstalled: base,
      xfceDesktopInstalled: desktop,
      kernelVersion: kernel ? '1' : null,
    );
  }

  @override
  Future<RuntimeStatus> getStatus() async =>
      RuntimeStatus(running: running, profile: profile, port: 3090, vncPort: 0);
  @override
  Future<LocalGatewayDiscovery?> readLocalDiscovery() async => running
      ? const LocalGatewayDiscovery(port: 3090, localToken: 'test')
      : null;
  @override
  Future<bool> probeHealth(String baseUrl) async => running;
  @override
  Future<void> startProfile(
    RuntimeProfile value, {
    int port = 0,
    int vncPort = 6080,
  }) async {
    starts.add(value);
    running = true;
    profile = value.id;
  }

  @override
  Future<void> stop() async {
    running = false;
    profile = 'stopped';
  }

  @override
  Future<LocalGatewayDiscovery?> waitForLocalDiscovery({
    Duration timeout = const Duration(seconds: 20),
  }) => readLocalDiscovery();
}

class FakeImages extends ImageManager {
  FakeImages(this.fake) : super(fake);
  final FakeRuntime fake;
  final ids = <String>['kernel', 'android-proot-base', 'xfce4-desktop'];
  final installs = <String>[];
  String? failId;
  @override
  Future<RuntimeManifest?> bundledDesktopManifest() async => null;
  @override
  Future<ManifestFetchResult> fetchManifestWithFallback({
    String? customMirrorBase,
  }) async => ManifestFetchResult(
    sourceLabel: 'test',
    manifest: RuntimeManifest(
      schemaVersion: 1,
      mirrors: const [],
      artifacts: {
        for (final id in ids)
          id: ArtifactSpec(
            id: id,
            version: '1',
            path: id,
            sha256: '',
            sizeBytes: 100,
          ),
      },
    ),
  );
  @override
  Future<void> installArtifact({
    required RuntimeManifest manifest,
    required ArtifactSpec artifact,
    required String slot,
    bool bundled = false,
    String? customMirrorBase,
    DownloadProgressCallback? onProgress,
    void Function(double fraction)? onStageProgress,
  }) async {
    installs.add(artifact.id);
    if (artifact.id == failId) throw const HttpException('download failed');
    onProgress?.call(50, 100, '下载中');
    if (slot == 'kernel') fake.kernel = true;
    if (slot == 'rootfs') fake.base = true;
  }

  @override
  Future<void> installOverlayLayer({
    required RuntimeManifest manifest,
    required ArtifactSpec artifact,
    bool bundled = false,
    String? customMirrorBase,
    DownloadProgressCallback? onProgress,
  }) async {
    installs.add(artifact.id);
    fake.desktop = true;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Directory dir;
  late FakeRuntime runtime;
  late FakeImages images;
  late RuntimeEnvironmentController controller;
  late ConnectionPrefsStore prefs;
  setUp(() async {
    dir = await Directory.systemTemp.createTemp('pa-environment-test');
    runtime = FakeRuntime(dir);
    images = FakeImages(runtime);
    prefs = ConnectionPrefsStore(overrideFile: File('${dir.path}/prefs.json'));
    controller = RuntimeEnvironmentController(
      runtime: runtime,
      images: images,
      prefsStore: prefs,
    );
  });
  tearDown(() async {
    controller.dispose();
    await dir.delete(recursive: true);
  });

  test(
    'desktop installation detection requires launcher, VNC and session',
    () async {
      const channel = MethodChannel('test/environment-detection');
      final paths = await runtime.getPaths();
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(
            channel,
            (_) async => {
              'files_dir': dir.path,
              'kernel_dir': paths.kernelDir,
              'rootfs_dir': paths.rootfsDir,
            },
          );
      addTearDown(
        () => TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(channel, null),
      );
      final vnc = File('${paths.rootfsDir}/usr/bin/Xvnc');
      await vnc.parent.create(recursive: true);
      await vnc.writeAsString('binary');
      final detector = RuntimeController(channel: channel);
      expect((await detector.inspectInstalled()).xfceDesktopInstalled, isFalse);
      final launcher = File('${paths.rootfsDir}/usr/local/bin/pa-xfce-start');
      await launcher.parent.create(recursive: true);
      await launcher.writeAsString('launcher');
      await File('${paths.rootfsDir}/usr/bin/xfce4-session')
          .writeAsString('session');
      expect((await detector.inspectInstalled()).xfceDesktopInstalled, isTrue);
    },
  );

  test('base install validates all dependencies before any mutation', () async {
    await controller.refresh();
    images.ids.remove('android-proot-base');
    await controller.perform(EnvironmentTask.installKernel);
    expect(images.installs, isEmpty);
    expect(controller.failedTask, EnvironmentTask.installKernel);
    expect(controller.details, contains('android-proot-base'));
  });

  test(
    'partial install retries only missing dependencies and stays stopped',
    () async {
      await controller.refresh();
      images.failId = 'android-proot-base';
      await controller.perform(EnvironmentTask.installKernel);
      expect(runtime.kernel, isTrue);
      expect(controller.baseReady, isFalse);
      images.failId = null;
      images.installs.clear();
      await controller.perform(EnvironmentTask.installKernel);
      expect(images.installs, ['android-proot-base']);
      expect(controller.baseReady, isTrue);
      expect(runtime.starts, isEmpty);
    },
  );

  test('desktop installation requires base and does not automatically start desktop', () async {
    await controller.refresh();
    await controller.perform(EnvironmentTask.installDesktop);
    expect(images.installs, isEmpty);
    runtime.kernel = runtime.base = true;
    await controller.perform(EnvironmentTask.installDesktop);
    expect(images.installs, ['xfce4-desktop']);
    expect(controller.desktopInstalled, isTrue);
    expect(runtime.starts, isEmpty);
  });

  test(
    'starting local runtime preserves remote connection preference',
    () async {
      runtime.kernel = runtime.base = true;
      await prefs.save(
        const ConnectionPrefs(
          mode: ConnectionMode.remote,
          remoteUrl: 'https://example.com',
        ),
      );
      await controller.refresh();
      await controller.perform(EnvironmentTask.startKernel);
      expect(controller.kernelLive, isTrue);
      expect((await prefs.load()).mode, ConnectionMode.remote);
      await controller.perform(EnvironmentTask.stopKernel);
      expect(controller.kernelLive, isFalse);
      expect((await prefs.load()).autoStartLocal, isFalse);
    },
  );

  test('Xfce files alone never mark browser automation available', () async {
    runtime.kernel = runtime.base = runtime.desktop = true;
    final epiphany = File('${dir.path}/rootfs/usr/bin/epiphany');
    await epiphany.parent.create(recursive: true);
    await epiphany.writeAsString('desktop browser');
    await controller.refresh();
    expect(controller.browserDetected, isFalse);
    await File('${dir.path}/rootfs/usr/bin/chromium').writeAsString('browser');
    await controller.refresh();
    expect(controller.browserDetected, isTrue);
  });
}
