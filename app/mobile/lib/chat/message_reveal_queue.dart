import 'package:flutter/foundation.dart';

import '../gateway/gateway_models.dart';

/// Published messages are visible immediately; only their entrance is animated.
class MessageRevealQueue extends ChangeNotifier {
  final _known = <String>{};
  final animated = <String>{};
  bool _seeded = false;
  bool get revealing => false;
  bool isVisible(GatewayChatMessage message) => true;

  void update(List<GatewayChatMessage> messages, {bool historyLoaded = true}) {
    if (!historyLoaded) return;
    final firstKnown = messages.indexWhere((m) => _known.contains(m.messageId));
    for (var i = 0; i < messages.length; i++) {
      final m = messages[i];
      if (_known.add(m.messageId) &&
          _seeded &&
          (firstKnown < 0 || i > firstKnown)) {
        animated.add(m.messageId);
      }
    }
    _seeded = true;
  }

  void revealNow(String id) {
    animated.remove(id);
  }

  void reset() {
    _known.clear();
    animated.clear();
    _seeded = false;
  }
}
