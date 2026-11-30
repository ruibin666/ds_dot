import 'package:material_ui/material_ui.dart';

import '../settings/app_preferences.dart';

/// Electron styles.css surface roles + AppearanceSettings.tsx blue preset.
class ChatPalette {
  const ChatPalette(this.dark);
  final bool dark;
  static ChatPalette of(BuildContext context) {
    Localizations.localeOf(context);
    return ChatPalette(Theme.of(context).brightness == Brightness.dark);
  }

  Color get page => dark ? const Color(0xFF111214) : Colors.white;
  Color get ink => dark ? const Color(0xFFE7E8EA) : const Color(0xFF1B2028);
  Color get muted => dark ? const Color(0xFFA9ADB5) : const Color(0xFF505A68);
  Color get active => dark ? const Color(0xFF2D2F33) : const Color(0x141B2028);
  Color get rule => dark ? const Color(0xFF34363B) : const Color(0x1F1B2028);
  Color get input => dark ? const Color(0xFF242629) : Colors.white;
  Color get assistant => dark ? const Color(0xFF1B1B1B) : Colors.white;
  Color get accent => AppPreferencesController.instance.accent.color(dark);
  Color get onAccent =>
      AppPreferencesController.instance.accent.foreground(dark);
  Color get shadow => dark ? const Color(0x60000000) : const Color(0x24000000);
}
