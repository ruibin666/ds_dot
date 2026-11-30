import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'default_avatar.dart';

import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';
import 'phosphor_icon.dart';

/// Centered avatar above a compact floating name label, following the
/// proportions of Muse and ChatGPT Dot's public mobile conversation examples.
class BotHeader extends StatelessWidget {
  const BotHeader({
    super.key,
    required this.name,
    this.avatar,
    this.label,
    this.onSidebar,
    this.onSearch,
    this.onAvatarTap,
  });
  static const double height = 84;
  final String name;
  final Uint8List? avatar;
  final Widget? label;
  final VoidCallback? onSidebar;
  final VoidCallback? onSearch;
  final VoidCallback? onAvatarTap;

  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    return SizedBox(
      height: height,
      child: Stack(
        children: [
          Positioned.fill(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Semantics(
                  label: tr("{arg0}，打开菜单", [name]),
                  button: true,
                  child: GestureDetector(
                    onTap: onAvatarTap,
                    child: RepaintBoundary(
                      child: ClipOval(
                        child: SizedBox(
                          width: 48,
                          height: 48,
                          child: avatar == null
                              ? const DefaultAvatar()
                              : Image.memory(
                                  avatar!,
                                  fit: BoxFit.cover,
                                  gaplessPlayback: true,
                                  cacheWidth:
                                      (48 *
                                              MediaQuery.devicePixelRatioOf(
                                                context,
                                              ))
                                          .round(),
                                  cacheHeight:
                                      (48 *
                                              MediaQuery.devicePixelRatioOf(
                                                context,
                                              ))
                                          .round(),
                                ),
                        ),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 2),
                label ?? Text(name, textAlign: TextAlign.center),
              ],
            ),
          ),
          if (onSidebar != null)
            Positioned(
              left: 12,
              top: 2,
              child: PhosphorButton(
                icon: 'sidebar-simple',
                label: tr('侧边栏'),
                onPressed: onSidebar,
                color: colors.ink,
              ),
            ),
          Positioned(
            right: 12,
            top: 2,
            child: PhosphorButton(
              icon: 'magnifying-glass',
              label: tr('搜索'),
              onPressed: onSearch,
              color: colors.muted,
            ),
          ),
        ],
      ),
    );
  }
}
