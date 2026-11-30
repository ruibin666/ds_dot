import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:personal_agent_mobile/runtime/connection_prefs.dart';
import 'package:personal_agent_mobile/runtime/runtime_models.dart';

void main() {
  test('ConnectionPrefsStore persists and reloads local/remote mode and autoStartLocal', () async {
    final tmpDir = Directory.systemTemp.createTempSync('pa-conn-prefs-');
    try {
      final store = ConnectionPrefsStore(
        overrideFile: File('${tmpDir.path}/connection-prefs.json'),
      );
      final initial = await store.load();
      expect(initial.mode, ConnectionMode.local);
      expect(initial.autoStartLocal, isTrue);
      expect(initial.localProfile, RuntimeProfile.linuxCli);

      const updated = ConnectionPrefs(
        mode: ConnectionMode.remote,
        autoStartLocal: false,
        localProfile: RuntimeProfile.xfceDesktop,
        remoteUrl: 'https://pa.example.com',
        remoteUsername: 'boss',
      );
      await store.save(updated);

      final reloaded = await store.load();
      expect(reloaded.mode, ConnectionMode.remote);
      expect(reloaded.autoStartLocal, isFalse);
      expect(reloaded.localProfile, RuntimeProfile.xfceDesktop);
      expect(reloaded.remoteUrl, 'https://pa.example.com');
      expect(reloaded.remoteUsername, 'boss');
    } finally {
      tmpDir.deleteSync(recursive: true);
    }
  });
}
