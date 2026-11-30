import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';

/// One native approval request; the agent never receives a reusable grant.
class PhoneApprovalHost extends StatefulWidget {
  const PhoneApprovalHost({
    super.key,
    required this.navigatorKey,
    required this.child,
  });
  final GlobalKey<NavigatorState> navigatorKey;
  final Widget child;
  @override
  State<PhoneApprovalHost> createState() => _PhoneApprovalHostState();
}

class _PhoneApprovalHostState extends State<PhoneApprovalHost>
    with WidgetsBindingObserver {
  static const _channel = MethodChannel('dev.personalagent/phone_desktop');
  String? _shownId;
  BuildContext? _dialog;
  bool _checking = false;
  bool _resumed = true;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'approvalChanged') await _check();
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_check()));
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _resumed = state == AppLifecycleState.resumed;
    if (_resumed) unawaited(_check());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _channel.setMethodCallHandler(null);
    super.dispose();
  }

  Future<void> _check() async {
    if (_checking || !mounted) return;
    _checking = true;
    Map<Object?, Object?>? request;
    try {
      request = await _channel.invokeMethod<Map<Object?, Object?>>(
        'pendingApproval',
      );
    } on PlatformException {
      return;
    } on MissingPluginException {
      return;
    } finally {
      _checking = false;
    }
    if (!mounted) return;
    final id = request?['id'] as String?;
    if (_shownId != null && id != _shownId) {
      final route = _dialog == null ? null : ModalRoute.of(_dialog!);
      if (route != null && route.isActive) {
        widget.navigatorKey.currentState?.removeRoute(route);
      }
      return;
    }
    final context = widget.navigatorKey.currentState?.overlay?.context;
    if (id == null || _shownId != null || !_resumed || context == null) return;
    if (!context.mounted) return;
    _shownId = id;
    final approved = await showAppCardDialog<bool>(
      context,
      elevation: 18,
      barrierColor: Colors.black.withValues(alpha: .28),
      builder: (ctx) {
        _dialog = ctx;
        final style = SettingsStyle.of(ctx);
        return Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(tr('允许本次手机操作？'), style: style.navTitle),
              const SizedBox(height: 16),
              Text(
                '${request!['app']} · ${request['action']}',
                style: style.rowLabel,
              ),
              const SizedBox(height: 12),
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 160),
                child: SingleChildScrollView(
                  child: Text(
                    request['detail'] as String,
                    style: style.caption,
                  ),
                ),
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.pop(ctx, false),
                    child: Text(tr('拒绝')),
                  ),
                  TextButton(
                    onPressed: () => Navigator.pop(ctx, true),
                    child: Text(tr('允许本次')),
                  ),
                ],
              ),
            ],
          ),
        );
      },
    );
    _dialog = null;
    _shownId = null;
    await _channel.invokeMethod<void>('decideApproval', {
      'id': id,
      'approved': approved == true,
    });
    if (mounted) unawaited(_check());
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
