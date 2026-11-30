import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/runtime/runtime_controller.dart';
import 'package:personal_agent_mobile/runtime/runtime_models.dart';
import 'package:personal_agent_mobile/xfce_desktop/desktop_viewport_controller.dart';

class _FakeRuntimeController extends RuntimeController {
  _FakeRuntimeController({required this.info, required this.runtimeStatus});

  final InstalledRuntimeInfo info;
  final RuntimeStatus runtimeStatus;

  @override
  Future<InstalledRuntimeInfo> inspectInstalled() async => info;

  @override
  Future<RuntimeStatus> getStatus() async => runtimeStatus;
}

void main() {
  test('InstalledRuntimeInfo.readyForXfce requires kernel, rootfs, and xfce overlay', () {
    const baseOnly = InstalledRuntimeInfo(
      kernelInstalled: true,
      rootfsInstalled: true,
      xfceDesktopInstalled: false,
    );
    expect(baseOnly.readyForLinux, isTrue);
    expect(baseOnly.readyForXfce, isFalse);

    const full = InstalledRuntimeInfo(
      kernelInstalled: true,
      rootfsInstalled: true,
      xfceDesktopInstalled: true,
      xfceDesktopVersion: '24.04-xfce-macos.1',
    );
    expect(full.readyForXfce, isTrue);
  });

  test('DesktopViewportController computes auto-connect noVNC URL and summary label', () async {
    final fake = _FakeRuntimeController(
      info: const InstalledRuntimeInfo(
        kernelInstalled: true,
        rootfsInstalled: true,
        xfceDesktopInstalled: true,
        xfceDesktopVersion: '24.04-xfce-macos.1',
      ),
      runtimeStatus: const RuntimeStatus(
        running: false,
        profile: 'stopped',
        port: 0,
        vncPort: 6080,
      ),
    );
    final controller = DesktopViewportController(runtime: fake);
    await controller.refresh();

    expect(controller.isXfceInstalled, isTrue);
    expect(controller.summaryLabel, '已安装');
    expect(
      controller.noVncUrl.toString(),
      'http://127.0.0.1:6080/vnc_lite.html?autoconnect=true&resize=scale&reconnect=true&reconnect_delay=1000',
    );
  });

  test('DesktopViewportController detects unexpected noVNC disconnect and surfaces recovery notice', () async {
    var reachable = true;
    final fake = _FakeRuntimeController(
      info: const InstalledRuntimeInfo(
        kernelInstalled: true,
        rootfsInstalled: true,
        xfceDesktopInstalled: true,
      ),
      runtimeStatus: const RuntimeStatus(
        running: true,
        profile: 'xfce-desktop',
        port: 3090,
        vncPort: 6080,
      ),
    );
    final controller = DesktopViewportController(
      runtime: fake,
      probeNoVnc: (_) async => reachable,
    );

    await controller.refresh();
    expect(controller.vncReachable, isTrue);
    expect(controller.summaryLabel, '运行中');
    expect(controller.errorText, isNull);

    reachable = false;
    await controller.refresh();
    expect(controller.vncReachable, isFalse);
    expect(controller.errorText, contains('连接失败'));
    controller.dispose();
  });
}
