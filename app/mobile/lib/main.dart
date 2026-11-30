import 'l10n/l10n.dart';

import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';

import 'chat/chat_page.dart';
import 'onboarding/onboarding_flow.dart';
import 'gateway/gateway_client.dart';
import 'gateway/gateway_models.dart';
import 'gateway/gateway_messaging.dart';
import 'plugins/plugins_page.dart';
import 'runtime/connection_prefs.dart';
import 'runtime/runtime_controller.dart';
import 'settings/app_preferences.dart';
import 'phone_desktop/phone_approval_host.dart';
import 'settings/settings_page.dart';
import 'settings/pages/product_updates_page.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await AppPreferencesController.instance.load();
  await AppPreferencesController.instance.syncNativeLanguage();
  runApp(const PersonalAgentEmbeddedApp());
}

/// Hosts Codex's synced Flutter UI (`ChatPage`) with cold-start local Gateway
/// auto-launch, Electron-style auto-port discovery (`gateway.json`), and
/// local ↔ remote node switching.
class PersonalAgentEmbeddedApp extends StatelessWidget {
  const PersonalAgentEmbeddedApp({super.key});

  static final _navigatorKey = GlobalKey<NavigatorState>();
  static final _runtime = RuntimeController();
  static final _prefsStore = ConnectionPrefsStore(runtime: _runtime);

  static Future<bool> _autoConnectLocalEngine(GatewayClient client) async {
    try {
      final prefs = await _prefsStore.load();
      if (prefs.mode == ConnectionMode.remote) {
        if (client.serviceType == GatewayServiceType.remote &&
            client.session != null) {
          return true;
        }
        final dir = await getApplicationSupportDirectory();
        final store = GatewaySessionStore(
          File('${dir.path}/gateway-session.json'),
        );
        return await store.restore(client);
      }

      var discovery = await _runtime.readLocalDiscovery();
      var live =
          discovery != null &&
          await _runtime.probeHealth(discovery.origin.toString());

      // Cold-start auto-launch when local mode & auto-start are enabled and runtime is installed.
      if (!live && prefs.autoStartLocal) {
        final installed = await _runtime.inspectInstalled();
        if (installed.readyForLinux) {
          await _runtime.ensureProfile(prefs.localProfile);
          discovery = await _runtime.waitForLocalDiscovery(
            timeout: const Duration(seconds: 20),
          );
          live = discovery != null;
        }
      }

      if (!live || discovery == null) return false;
      if (client.serviceType == GatewayServiceType.local &&
          client.origin == discovery.origin &&
          client.session != null) {
        return true;
      }
      final expected = client.serviceType == GatewayServiceType.local
          ? client.pinnedIdentity
          : null;
      final session = await _runtime.exchangeLocalSession(discovery);
      client.selectServer(
        discovery.origin,
        existingSession: session,
        expectedIdentity: expected,
        serviceType: GatewayServiceType.local,
      );
      return true;
    } catch (_) {
      return false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final prefs = AppPreferencesController.instance;
    ColorScheme scheme(bool dark) =>
        ColorScheme.fromSeed(
          seedColor: prefs.accent.color(dark),
          brightness: dark ? Brightness.dark : Brightness.light,
        ).copyWith(
          primary: prefs.accent.color(dark),
          onPrimary: prefs.accent.foreground(dark),
        );
    return ListenableBuilder(
      listenable: AppPreferencesController.instance,
      builder: (context, _) => MaterialApp(
        title: 'PA Embedded',
        locale: AppLocale.current,
        supportedLocales: AppLocale.supported,
        localizationsDelegates: GlobalMaterialLocalizations.delegates,
        navigatorKey: _navigatorKey,
        debugShowCheckedModeBanner: false,
        themeMode: AppPreferencesController.instance.themeMode,
        theme: ThemeData(
          brightness: Brightness.light,
          useMaterial3: true,
          colorScheme: scheme(false),
        ),
        darkTheme: ThemeData(
          brightness: Brightness.dark,
          useMaterial3: true,
          colorScheme: scheme(true),
        ),
        builder: (context, child) {
          final media = MediaQuery.of(context);
          return MediaQuery(
            data: prefs.largeText
                ? media.copyWith(
                    textScaler: TextScaler.linear(
                      media.textScaler.scale(1) * 1.15,
                    ),
                  )
                : media,
            child: PhoneApprovalHost(
              navigatorKey: _navigatorKey,
              child: child!,
            ),
          );
        },
        home: !prefs.onboardingComplete
            ? const OnboardingFlow()
            : ProductUpdateHost(
                child: ChatPage(
                  pluginsBuilder: (_, client) => PluginsPage(client: client),
                  settingsWithClientBuilder: (_, client) =>
                      SettingsPage(client: client),
                  localAutoConnect: _autoConnectLocalEngine,
                ),
              ),
      ),
    );
  }
}
