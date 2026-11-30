import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../chat/widgets/phosphor_icon.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';
import 'phone_desktop_controller.dart';

class PhoneAppRulesPage extends StatefulWidget {
  const PhoneAppRulesPage({super.key, required this.controller});
  final PhoneDesktopController controller;
  @override
  State<PhoneAppRulesPage> createState() => _PhoneAppRulesPageState();
}

class _PhoneAppRulesPageState extends State<PhoneAppRulesPage> {
  List<PhoneAppEntry> _apps = [];
  bool _loading = true;
  final _icons = <String, Future<Uint8List?>>{};
  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    final apps = await widget.controller.listApps();
    if (mounted) {
      setState(() {
        _apps = apps;
        _loading = false;
      });
    }
  }

  String _label(String pkg) =>
      _apps.where((app) => app.packageName == pkg).firstOrNull?.label ??
      widget.controller.defaultApps[pkg] ??
      pkg;

  Widget _icon(PhoneAppEntry app) => SizedBox(
    width: 30,
    height: 30,
    child: FutureBuilder<Uint8List?>(
      future: _icons.putIfAbsent(
        app.packageName,
        () => widget.controller.loadAppIcon(app.packageName),
      ),
      builder: (context, snapshot) {
        final fallback = PhosphorIcon(
          'device-mobile',
          size: 24,
          color: SettingsStyle.of(context).icon,
        );
        return snapshot.data == null
            ? fallback
            : Image.memory(
                snapshot.data!,
                width: 30,
                height: 30,
                fit: BoxFit.contain,
                errorBuilder: (_, _, _) => fallback,
              );
      },
    ),
  );

  Future<void> _edit(String pkg) async {
    final selected = await showSettingsDialog<String>(context, [
      for (final entry in {'deny': tr('禁止操控'), 'ask': tr('每次询问')}.entries)
        Builder(
          builder: (ctx) => SettingsRow(
            icon: 'shield-check',
            label: entry.value,
            showChevron: false,
            trailing: widget.controller.appRules[pkg] == entry.key
                ? PhosphorIcon(
                    'check',
                    size: 18,
                    color: SettingsStyle.of(ctx).ink,
                  )
                : null,
            onTap: () => Navigator.pop(ctx, entry.key),
          ),
        ),
      if (widget.controller.appRules.containsKey(pkg))
        Builder(
          builder: (ctx) => SettingsRow(
            icon: 'minus-circle',
            label: tr('移出安全列表'),
            showChevron: false,
            onTap: () => Navigator.pop(ctx, 'inherit'),
          ),
        ),
    ], title: _label(pkg));
    if (selected != null) {
      await widget.controller.setPolicy(package: pkg, rule: selected);
    }
  }

  Future<void> _add() async {
    var query = '';
    final pkg = await Navigator.of(context).push<String>(
      MaterialPageRoute(
        builder: (_) => StatefulBuilder(
          builder: (ctx, setLocal) => SettingsSubpage(
            title: tr('添加应用'),
            children: [
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20),
                child: TextField(
                  decoration: InputDecoration(hintText: tr('搜索应用')),
                  onChanged: (value) =>
                      setLocal(() => query = value.trim().toLowerCase()),
                ),
              ),
              const SizedBox(height: 12),
              SettingsGroup(
                children: [
                  for (final app in _apps.where(
                    (a) =>
                        a.label.toLowerCase().contains(query) ||
                        a.packageName.toLowerCase().contains(query),
                  ))
                    SettingsRow(
                      icon: 'device-mobile',
                      label: app.label,
                      leading: _icon(app),
                      onTap: () => Navigator.pop(ctx, app.packageName),
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    if (pkg != null && mounted) await _edit(pkg);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.controller,
    builder: (context, _) {
      final c = widget.controller;
      final s = SettingsStyle.of(context);
      return SettingsSubpage(
        title: tr('应用安全列表'),
        actions: [
          PhosphorButton(
            icon: 'plus',
            label: tr('添加应用'),
            color: s.ink,
            onPressed: !_loading && !c.busy ? () => unawaited(_add()) : null,
          ),
          const SizedBox(width: 8),
        ],
        children: [
          if (_loading)
            Padding(
              padding: const EdgeInsets.all(20),
              child: Center(child: CircularProgressIndicator(color: s.ink)),
            )
          else if (c.errorText == null &&
              !_apps.any((app) => c.appRules.containsKey(app.packageName)))
            Padding(
              padding: const EdgeInsets.all(20),
              child: Text(tr('暂无应用'), style: s.caption),
            )
          else
            SettingsGroup(
              children: [
                for (final app in _apps.where(
                  (app) => c.appRules.containsKey(app.packageName),
                ))
                  SettingsRow(
                    icon: 'device-mobile',
                    leading: _icon(app),
                    label: app.label,
                    value: c.appRules[app.packageName] == 'deny'
                        ? tr('禁止操控')
                        : tr('每次询问'),
                    enabled: !c.busy,
                    onTap: () => unawaited(_edit(app.packageName)),
                  ),
              ],
            ),
          if (c.errorText != null)
            Padding(
              padding: const EdgeInsets.all(20),
              child: Text(
                c.errorText!,
                style: s.caption.copyWith(color: s.danger),
              ),
            ),
        ],
      );
    },
  );
}
