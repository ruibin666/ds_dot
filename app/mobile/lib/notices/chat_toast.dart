import 'package:material_ui/material_ui.dart';

import 'chat_notice.dart';

/// A short, floating system-style notice. Replaces rather than queues notices.
void showChatToast(BuildContext context, ChatLocalNotice notice) {
  final messenger = ScaffoldMessenger.of(context);
  messenger.removeCurrentSnackBar();
  messenger.showSnackBar(
    SnackBar(
      content: Text(notice.text),
      behavior: SnackBarBehavior.floating,
      duration: const Duration(seconds: 2),
    ),
  );
}
