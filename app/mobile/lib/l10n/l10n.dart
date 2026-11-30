import 'package:flutter/widgets.dart';

import 'catalog.g.dart';

/// Shared language for widgets, controllers and errors, as in DSH Go.
abstract final class AppLocale {
  static const supported = [Locale('zh', 'CN'), Locale('en')];
  static String code = 'zh-CN';
  static Locale get current => code == 'en' ? supported[1] : supported[0];
}

/// Only registered UI messages are translated; user content is never translated.
String tr(String source, [List<Object?> arguments = const []]) {
  final key = sourceKeys[source];
  var text = AppLocale.code == 'en' && key != null ? english[key]! : source;
  return text.replaceAllMapped(RegExp(r'\{arg(\d+)\}'), (match) {
    final index = int.parse(match[1]!);
    return index < arguments.length ? '${arguments[index]}' : match[0]!;
  });
}
