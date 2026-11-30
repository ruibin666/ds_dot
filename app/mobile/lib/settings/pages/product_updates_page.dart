import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../product_updates_controller.dart';
import '../../runtime/update_sources.dart';
import '../ui/settings_list.dart';

Future<void> showProductUpdatePrompt(
  BuildContext context,
  ProductUpdatesController controller,
) async {
  final action = await showSettingsDialog<String>(context, [
    SettingsRow(
      icon: 'download-simple',
      label: controller.changes.join('、'),
      showChevron: false,
    ),
    Builder(
      builder: (ctx) => SettingsRow(
        icon: 'download-simple',
        label: tr('更新'),
        showChevron: false,
        onTap: () => Navigator.of(ctx).pop('update'),
      ),
    ),
    Builder(
      builder: (ctx) => SettingsRow(
        icon: 'arrow-right',
        label: tr('跳过此版本'),
        showChevron: false,
        onTap: () => Navigator.of(ctx).pop('skip'),
      ),
    ),
    Builder(
      builder: (ctx) => SettingsRow(
        icon: 'stop',
        label: tr('关闭检测更新'),
        showChevron: false,
        onTap: () => Navigator.of(ctx).pop('disable'),
      ),
    ),
  ], title: tr("发现新版本 {arg0}", [controller.release!.productVersion]));
  if (action == 'skip') await controller.skip();
  if (action == 'disable') await controller.setEnabled(false);
  if (action == 'update' && context.mounted) {
    unawaited(controller.apply());
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const ProductUpdatesPage()));
  }
}

class ProductUpdatesPage extends StatelessWidget {
  const ProductUpdatesPage({super.key, this.controller});
  final ProductUpdatesController? controller;
  @override
  Widget build(BuildContext context) {
    final c = controller ?? ProductUpdatesController.instance;
    return ListenableBuilder(
      listenable: c,
      builder: (context, _) => PopScope(
        canPop: !c.updating,
        child: SettingsSubpage(
          title: tr('软件更新'),
          children: [
            SettingsGroup(
              children: [
                SettingsRow(
                  icon: 'cpu',
                  label: tr('当前版本'),
                  value: c.currentVersion,
                  showChevron: false,
                ),
                SettingsRow(
                  icon: 'arrows-clockwise',
                  label: tr('自动检查更新'),
                  showChevron: false,
                  enabled: onlineUpdatesEnabled,
                  trailing: SettingsSwitch(
                    value: onlineUpdatesEnabled && c.enabled,
                    onChanged: onlineUpdatesEnabled
                        ? (value) => c.setEnabled(value)
                        : null,
                  ),
                ),
                SettingsRow(
                  icon: 'arrows-clockwise',
                  label: tr('检查更新'),
                  value: !onlineUpdatesEnabled
                      ? tr('暂未开放')
                      : c.checking
                      ? tr('检查中')
                      : null,
                  enabled: onlineUpdatesEnabled,
                  onTap: c.checking || c.updating
                      ? null
                      : () async {
                          if (await c.check(manual: true) && context.mounted) {
                            await showProductUpdatePrompt(context, c);
                          }
                        },
                ),
                if (onlineUpdatesEnabled && c.hasUpdate)
                  SettingsRow(
                    icon: 'download-simple',
                    label: c.downloadedApk == null ? tr('更新') : tr('安装更新'),
                    value: c.updating ? tr('处理中') : null,
                    onTap: c.updating ? null : () => c.apply(),
                  ),
                if (onlineUpdatesEnabled && c.message.isNotEmpty)
                  SettingsRow(
                    icon: 'download-simple',
                    label: c.message,
                    progress: c.updating ? (c.progress ?? -1) : null,
                    showChevron: false,
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class ProductUpdateHost extends StatefulWidget {
  const ProductUpdateHost({super.key, required this.child});
  final Widget child;
  @override
  State<ProductUpdateHost> createState() => _ProductUpdateHostState();
}

class _ProductUpdateHostState extends State<ProductUpdateHost>
    with WidgetsBindingObserver {
  final c = ProductUpdatesController.instance;
  bool ready = false;
  bool prompt = false;
  bool failed = false;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_initialize());
  }

  Future<void> _initialize() async {
    try {
      await c.load();
      await c.ensureBase();
      if (!mounted) return;
      setState(() {
        ready = true;
        failed = false;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_check()));
    } catch (_) {
      if (mounted) setState(() => failed = true);
    }
  }

  Future<void> _check() async {
    if (!onlineUpdatesEnabled || !ready || prompt || !mounted) return;
    prompt = true;
    try {
      if (await c.check() && mounted) await showProductUpdatePrompt(context, c);
    } finally {
      prompt = false;
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(_check());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ready
      ? widget.child
      : ListenableBuilder(
          listenable: c,
          builder: (context, _) => SettingsSubpage(
            title: tr('准备本地环境'),
            children: [
              SettingsGroup(
                children: [
                  SettingsRow(
                    icon: 'download-simple',
                    label: c.message,
                    progress: failed ? null : (c.progress ?? -1),
                    showChevron: failed,
                    onTap: failed
                        ? () {
                            setState(() => failed = false);
                            unawaited(_initialize());
                          }
                        : null,
                  ),
                ],
              ),
            ],
          ),
        );
}
