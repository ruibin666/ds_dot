import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../chat/widgets/phosphor_icon.dart';
import 'desktop_viewport_controller.dart';

/// Landscape cloud computer opened from the Bot avatar menu.
class CloudComputerPage extends StatefulWidget {
  const CloudComputerPage({super.key});

  @override
  State<CloudComputerPage> createState() => _CloudComputerPageState();
}

class _CloudComputerPageState extends State<CloudComputerPage>
    with WidgetsBindingObserver {
  final _controller = DesktopViewportController();
  MethodChannel? _webViewChannel;
  String? _shownError;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(
      SystemChrome.setPreferredOrientations([
        DeviceOrientation.landscapeLeft,
        DeviceOrientation.landscapeRight,
      ]),
    );
    unawaited(
      SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky),
    );
    _controller.addListener(_showError);
    _controller.startMonitoring();
    unawaited(_controller.connectDesktopControls());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _controller.startMonitoring();
      if (!_controller.busy) unawaited(_controller.refresh());
    } else if (state != AppLifecycleState.resumed) {
      _controller.stopMonitoring();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _controller.removeListener(_showError);
    _controller.dispose();
    unawaited(SystemChrome.setPreferredOrientations([]));
    unawaited(SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge));
    super.dispose();
  }

  void _showError() {
    final error = _controller.errorText;
    if (error == null) {
      _shownError = null;
      return;
    }
    if (!mounted || error == _shownError) return;
    _shownError = error;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _controller.errorText != error) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error)));
    });
  }

  Future<void> _control(String action) => _controller.controlDesktop(action);

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _controller,
    builder: (context, _) {
      final connected = _controller.isXfceRunning && _controller.vncReachable;
      final url = _controller.noVncUrl.replace(
        path: '/cloud-computer.html',
        queryParameters: {},
      );
      return CloudComputerSurface(
        running: _controller.isXfceRunning,
        busy: _controller.busy,
        onBack: () => Navigator.of(context).maybePop(),
        onTogglePause: () =>
            unawaited(_control(_controller.isXfceRunning ? 'pause' : 'start')),
        onRestart: () => unawaited(_control('restart')),
        onKeyboard: connected
            ? () => unawaited(_webViewChannel?.invokeMethod<void>('focusInput'))
            : null,
        desktop: connected
            ? AndroidView(
                key: ValueKey(_controller.desktopRevision),
                viewType: 'dev.personalagent/desktop_webview',
                creationParams: {'url': url.toString()},
                creationParamsCodec: const StandardMessageCodec(),
                onPlatformViewCreated: (id) {
                  _webViewChannel = MethodChannel(
                    'dev.personalagent/desktop_webview_$id',
                  );
                },
              )
            : const SizedBox.expand(),
      );
    },
  );
}

/// Side controls share one layout with both the live view and design preview.
class CloudComputerSurface extends StatelessWidget {
  const CloudComputerSurface({
    super.key,
    required this.running,
    required this.desktop,
    required this.onBack,
    required this.onTogglePause,
    required this.onRestart,
    this.onKeyboard,
    this.busy = false,
  });

  final bool running;
  final bool busy;
  final Widget desktop;
  final VoidCallback onBack;
  final VoidCallback onTogglePause;
  final VoidCallback onRestart;
  final VoidCallback? onKeyboard;

  static const _surface = Color(0x33FFFFFF);
  static const _border = Color(0x26FFFFFF);

  @override
  Widget build(BuildContext context) => Scaffold(
    resizeToAvoidBottomInset: false,
    backgroundColor: Colors.black,
    body: SafeArea(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(child: desktop),
          SizedBox(
            width: 76,
            child: Column(
              mainAxisAlignment: MainAxisAlignment.spaceEvenly,
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                _button(label: tr('返回'), icon: 'arrow-left', onTap: onBack),
                _button(
                  label: running ? tr('暂停') : tr('启动'),
                  icon: running ? 'pause' : 'play',
                  onTap: busy ? null : onTogglePause,
                ),
                _button(
                  label: tr('重启'),
                  icon: 'arrow-clockwise',
                  onTap: busy ? null : onRestart,
                ),
                _button(
                  label: tr('键盘'),
                  icon: 'keyboard',
                  onTap: busy ? null : onKeyboard,
                ),
              ],
            ),
          ),
        ],
      ),
    ),
  );

  BoxDecoration get _decoration => BoxDecoration(
    color: _surface,
    borderRadius: BorderRadius.circular(24),
    border: Border.all(color: _border, width: .5),
  );

  Widget _button({
    required String label,
    required String icon,
    required VoidCallback? onTap,
  }) => Semantics(
    label: label,
    button: true,
    enabled: onTap != null,
    excludeSemantics: true,
    child: Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(24),
        child: Ink(
          height: 44,
          width: 44,
          decoration: _decoration,
          child: Center(
            child: PhosphorIcon(
              icon,
              size: 20,
              color: onTap == null ? Colors.white38 : Colors.white,
            ),
          ),
        ),
      ),
    ),
  );
}
