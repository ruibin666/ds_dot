import 'package:material_ui/material_ui.dart';

/// ChatGPT-style settings tokens: flat pure-white canvas, monochrome ink,
/// hairline dividers, and one restrained accent reserved for status only.
class SettingsStyle {
  const SettingsStyle._(this.dark);

  final bool dark;

  static SettingsStyle of(BuildContext context) {
    Localizations.localeOf(context);
    return SettingsStyle._(Theme.of(context).brightness == Brightness.dark);
  }

  // Layout
  static const double hPad = 20;
  static const double rowHeight = 52;
  static const double iconSize = 22;
  static const double iconGap = 16;
  static const double groupGap = 28;

  // Colors
  Color get canvas => dark ? const Color(0xFF0F0F10) : const Color(0xFFFFFFFF);
  Color get ink => dark ? const Color(0xFFF2F2F3) : const Color(0xFF0D0D0D);
  Color get icon => dark ? const Color(0xFFD6D6D8) : const Color(0xFF2B2B2E);
  Color get secondary =>
      dark ? const Color(0xFF8E8E93) : const Color(0xFF8A8A8F);
  Color get tertiary =>
      dark ? const Color(0xFF5E5E63) : const Color(0xFFC2C2C7);
  Color get divider => dark ? const Color(0xFF1F1F22) : const Color(0xFFF0F0F2);
  Color get avatarBg =>
      dark ? const Color(0xFF1E1E21) : const Color(0xFFF4F4F5);
  Color get pressed => dark ? const Color(0x14FFFFFF) : const Color(0x0A000000);

  /// The single restrained accent: live status only.
  Color get online => const Color(0xFF10A37F);
  Color get offline => const Color(0xFFE5A50A);
  Color get danger => const Color(0xFFE5484D);

  InputDecoration inputDecoration({String? label, String? hint}) =>
      InputDecoration(
        labelText: label,
        hintText: hint,
        labelStyle: caption,
        hintStyle: rowValue,
        contentPadding: const EdgeInsets.symmetric(vertical: 14),
        enabledBorder: UnderlineInputBorder(
          borderSide: BorderSide(color: divider),
        ),
        disabledBorder: UnderlineInputBorder(
          borderSide: BorderSide(color: divider),
        ),
        focusedBorder: UnderlineInputBorder(borderSide: BorderSide(color: ink)),
      );

  // Type
  TextStyle get largeTitle => TextStyle(
    fontSize: 30,
    height: 1.15,
    fontWeight: FontWeight.w700,
    letterSpacing: -0.6,
    color: ink,
  );
  TextStyle get pageTitle =>
      largeTitle.copyWith(fontSize: 23, letterSpacing: -.3);
  TextStyle get navTitle =>
      TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: ink);
  TextStyle get groupLabel =>
      TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: secondary);
  TextStyle get rowLabel =>
      TextStyle(fontSize: 16, fontWeight: FontWeight.w400, color: ink);
  TextStyle get rowValue => TextStyle(fontSize: 15, color: secondary);
  TextStyle get caption =>
      TextStyle(fontSize: 13, height: 1.45, color: secondary);
}
