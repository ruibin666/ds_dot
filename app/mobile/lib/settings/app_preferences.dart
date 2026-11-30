import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';

import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';

enum AppAccent {
  blue('蓝色', 0xFF3765F2, 0xFF4773F5),
  cyan('青蓝', 0xFF00B1FF, 0xFF0AA7ED),
  green('青绿', 0xFF03BB9D, 0xFF0CAF94),
  lime('黄绿', 0xFFB9D712, 0xFFADC919),
  yellow('黄色', 0xFFFECD3C, 0xFFEDBF35),
  orange('橙色', 0xFFFD8164, 0xFFED795F),
  pink('粉色', 0xFFFA70A7, 0xFFED6B9F),
  magenta('品红', 0xFFDB6BDC, 0xFFCD62CF),
  purple('紫色', 0xFFA459FF, 0xFF9A53EF),
  black('黑色', 0xFF000000, 0xFFFFFFFF);

  const AppAccent(this._label, this.lightValue, this.darkValue);
  final String _label;
  String get label => tr(_label);
  final int lightValue;
  final int darkValue;
  Color color(bool dark) => Color(dark ? darkValue : lightValue);
  Color foreground(bool dark) => color(dark).computeLuminance() > .35
      ? const Color(0xFF101216)
      : Colors.white;
}

/// Persists client-side app preferences (e.g. light/dark/system theme) in
/// application support storage and notifies [MaterialApp] reactively.
class AppPreferencesController extends ChangeNotifier {
  AppPreferencesController._();

  static final AppPreferencesController instance = AppPreferencesController._();

  ThemeMode _themeMode = ThemeMode.system;
  bool _loaded = false;
  bool _largeText = false;
  bool onboardingComplete = false;
  bool onboardingStarted = false;
  int onboardingProfileStep = 0;
  bool anonymousUsage = true;
  AppAccent _accent = AppAccent.blue;
  Future<void> _pendingSave = Future.value();

  String get languageCode => AppLocale.code;

  Future<void> setLanguage(String code) async {
    AppLocale.code = code == 'en' ? 'en' : 'zh-CN';
    await _save();
    await syncNativeLanguage();
  }

  Future<void> syncNativeLanguage() async {
    if (!Platform.isAndroid) return;
    try {
      await const MethodChannel('dev.personalagent/locale')
          .invokeMethod('set', languageCode);
    } on MissingPluginException {
      /* Desktop previews have no Android bridge. */
    }
  }

  bool get largeText => _largeText;
  AppAccent get accent => _accent;

  ThemeMode get themeMode => _themeMode;
  bool get loaded => _loaded;

  String get themeLabel => switch (_themeMode) {
    ThemeMode.system => tr('跟随系统'),
    ThemeMode.light => tr('浅色模式'),
    ThemeMode.dark => tr('深色模式'),
  };

  Future<void> load() async {
    if (_loaded) return;
    _loaded = true;
    AppLocale.code =
        WidgetsBinding.instance.platformDispatcher.locale.languageCode == 'en'
        ? 'en'
        : 'zh-CN';
    try {
      final file = await _prefsFile();
      if (!await file.exists()) return;
      final raw = jsonDecode(await file.readAsString());
      if (raw is Map) {
        AppLocale.code = raw['language'] == 'en' ? 'en' : 'zh-CN';
        _themeMode = _parseThemeMode(raw['theme_mode'] as String? ?? 'system');
        _largeText = raw['font_size'] == 'large';
        onboardingComplete = raw['onboarding_complete'] == true;
        onboardingStarted = raw['onboarding_started'] == true;
        onboardingProfileStep = raw['onboarding_profile_step'] as int? ?? 0;
        anonymousUsage = raw['anonymous_usage'] != false;
        _accent = AppAccent.values.firstWhere(
          (accent) => accent.name == raw['accent'],
          orElse: () => AppAccent.blue,
        );
        notifyListeners();
      }
    } catch (_) {}
  }

  Future<void> beginOnboarding(bool sendAnonymousUsage) async {
    anonymousUsage = sendAnonymousUsage;
    onboardingStarted = true;
    await _save();
  }

  Future<void> setOnboardingProfileStep(int step) async {
    onboardingProfileStep = step;
    await _save();
  }

  Future<void> completeOnboarding(bool sendAnonymousUsage) async {
    anonymousUsage = sendAnonymousUsage;
    onboardingComplete = true;
    await _save();
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    if (_themeMode == mode) return;
    _themeMode = mode;
    await _save();
  }

  Future<void> setLargeText(bool value) async {
    if (_largeText == value) return;
    _largeText = value;
    await _save();
  }

  Future<void> setAccent(AppAccent value) async {
    if (_accent == value) return;
    _accent = value;
    await _save();
  }

  Future<void> _save() {
    notifyListeners();
    final contents = jsonEncode({
      'language': languageCode,
      'theme_mode': _themeMode.name,
      'font_size': _largeText ? 'large' : 'standard',
      'accent': _accent.name,
      'onboarding_complete': onboardingComplete,
      'onboarding_started': onboardingStarted,
      'onboarding_profile_step': onboardingProfileStep,
      'anonymous_usage': anonymousUsage,
    });
    _pendingSave = _pendingSave.then((_) async {
      try {
        final file = await _prefsFile();
        await file.writeAsString('$contents\n');
      } catch (_) {}
    });
    return _pendingSave;
  }

  Future<int> clearConversationCache() async {
    try {
      final dir = await getApplicationSupportDirectory();
      final cacheDir = Directory('${dir.path}/conversation-cache');
      if (!await cacheDir.exists()) return 0;
      var removed = 0;
      await for (final entity in cacheDir.list(recursive: true)) {
        if (entity is File) removed++;
      }
      await cacheDir.delete(recursive: true);
      return removed;
    } catch (_) {
      return 0;
    }
  }

  Future<File> _prefsFile() async {
    final dir = await getApplicationSupportDirectory();
    return File('${dir.path}/app-prefs.json');
  }

  static ThemeMode _parseThemeMode(String raw) => switch (raw) {
    'light' => ThemeMode.light,
    'dark' => ThemeMode.dark,
    _ => ThemeMode.system,
  };
}
