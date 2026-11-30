import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../../chat/widgets/phosphor_icon.dart';
import '../app_preferences.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

class AppearancePage extends StatelessWidget {
  const AppearancePage({super.key});

  Future<T?> _pick<T>(
    BuildContext context,
    String title,
    String icon,
    List<(T, String)> options,
    T current,
  ) => showSettingsDialog<T>(context, [
    for (final option in options)
      Builder(
        builder: (dialogContext) => SettingsRow(
          icon: icon,
          label: option.$2,
          showChevron: false,
          trailing: current == option.$1
              ? PhosphorIcon(
                  'check',
                  size: 18,
                  color: SettingsStyle.of(dialogContext).ink,
                )
              : null,
          onTap: () => Navigator.of(dialogContext).pop(option.$1),
        ),
      ),
  ], title: title);

  Future<void> _pickAccent(BuildContext context) async {
    final prefs = AppPreferencesController.instance;
    final selected = await showAppCardDialog<AppAccent>(
      context,
      builder: (ctx) {
        final s = SettingsStyle.of(ctx);
        return Padding(
          padding: const EdgeInsets.all(SettingsStyle.hPad),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Align(
                alignment: Alignment.centerLeft,
                child: Text(tr('强调色'), style: s.groupLabel),
              ),
              const SizedBox(height: 12),
              for (var row = 0; row < 2; row++)
                Row(
                  children: [
                    for (final accent in AppAccent.values.skip(row * 5).take(5))
                      Expanded(
                        child: Semantics(
                          label: accent.label,
                          selected: prefs.accent == accent,
                          button: true,
                          child: Tooltip(
                            message: accent.label,
                            child: InkResponse(
                              onTap: () => Navigator.of(ctx).pop(accent),
                              radius: 26,
                              child: SizedBox(
                                height: 56,
                                child: Center(
                                  child: Container(
                                    width: 32,
                                    height: 32,
                                    decoration: BoxDecoration(
                                      color: accent.color(s.dark),
                                      shape: BoxShape.circle,
                                    ),
                                    child: prefs.accent == accent
                                        ? Center(
                                            child: PhosphorIcon(
                                              'check',
                                              size: 18,
                                              color: accent.foreground(s.dark),
                                            ),
                                          )
                                        : null,
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
            ],
          ),
        );
      },
    );
    if (selected != null) await prefs.setAccent(selected);
  }

  @override
  Widget build(BuildContext context) {
    final prefs = AppPreferencesController.instance;
    return ListenableBuilder(
      listenable: prefs,
      builder: (context, _) {
        final s = SettingsStyle.of(context);
        return SettingsSubpage(
          title: tr('外观'),
          children: [
            SettingsGroup(
              children: [
                SettingsRow(
                  icon: 'devices',
                  label: tr('主题'),
                  value: prefs.themeLabel,
                  onTap: () async {
                    final selected = await _pick(context, tr('主题'), 'devices', [
                      (ThemeMode.system, tr('跟随系统')),
                      (ThemeMode.light, tr('浅色')),
                      (ThemeMode.dark, tr('深色')),
                    ], prefs.themeMode);
                    if (selected != null) await prefs.setThemeMode(selected);
                  },
                ),
                SettingsRow(
                  icon: 'text-aa',
                  label: tr('字体尺寸'),
                  value: prefs.largeText ? tr('大') : tr('标准'),
                  onTap: () async {
                    final selected = await _pick(
                      context,
                      tr('字体尺寸'),
                      'text-aa',
                      [(false, tr('标准')), (true, tr('大'))],
                      prefs.largeText,
                    );
                    if (selected != null) await prefs.setLargeText(selected);
                  },
                ),
                SettingsRow(
                  icon: 'palette',
                  label: tr('强调色'),
                  value: prefs.accent.label,
                  trailing: Container(
                    width: 18,
                    height: 18,
                    decoration: BoxDecoration(
                      color: prefs.accent.color(s.dark),
                      shape: BoxShape.circle,
                    ),
                  ),
                  onTap: () => _pickAccent(context),
                ),
              ],
            ),
          ],
        );
      },
    );
  }
}
