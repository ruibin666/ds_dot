import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';
import 'phosphor_icon.dart';

enum AppTab {
  chat('对话', 'chat-circle'),
  library('资料库', 'stack'),
  settings('设置', 'sliders-horizontal');

  const AppTab(this._label, this.icon);
  final String _label;
  String get label => tr(_label);
  final String icon;
}

class AppBottomNav extends StatelessWidget {
  const AppBottomNav({
    super.key,
    required this.selected,
    required this.onSelect,
  });
  static const double height = 52;

  final AppTab selected;
  final ValueChanged<AppTab> onSelect;
  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    return SizedBox(
      height: height,
      child: Row(
        children: [
          for (final tab in AppTab.values)
            Expanded(
              child: Semantics(
                selected: selected == tab,
                button: true,
                label: tab.label,
                excludeSemantics: true,
                child: InkWell(
                  onTap: () => onSelect(tab),
                  child: Center(
                    child: AnimatedContainer(
                      duration: const Duration(milliseconds: 160),
                      width: 48,
                      height: 32,
                      decoration: BoxDecoration(
                        color: selected == tab
                            ? colors.active
                            : Colors.transparent,
                        borderRadius: BorderRadius.circular(18),
                      ),
                      alignment: Alignment.center,
                      child: PhosphorIcon(
                        tab.icon,
                        size: 20,
                        color: selected == tab ? colors.ink : colors.muted,
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
