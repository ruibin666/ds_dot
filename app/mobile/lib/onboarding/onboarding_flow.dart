import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';
import 'dart:convert';

import '../settings/ui/settings_style.dart';

import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../gateway/gateway_client.dart';
import '../gateway/gateway_models.dart';
import '../runtime/runtime_controller.dart';
import '../runtime/runtime_models.dart';
import '../runtime/image_manager.dart';
import '../settings/app_preferences.dart';
import '../settings/deepseek_account_controller.dart';
import 'model_setup_page.dart';
import 'profile_setup_page.dart';
import 'capability_setup_page.dart';
import '../settings/ui/settings_list.dart';
import '../settings/runtime_environment_controller.dart';
import '../phone_desktop/phone_desktop_page.dart';
import '../phone_desktop/phone_desktop_controller.dart';
import '../device_bridge/device_bridge_controller.dart';
import 'provider_setup_page.dart';
import 'welcome_page.dart';
import 'runtime_setup_progress.dart';

class OnboardingFlow extends StatefulWidget {
  const OnboardingFlow({super.key});
  @override
  State<OnboardingFlow> createState() => _OnboardingFlowState();
}

class _OnboardingFlowState extends State<OnboardingFlow>
    with WidgetsBindingObserver {
  final _runtime = RuntimeController();
  final _bridge = DeviceBridgeController();
  final _phone = PhoneDesktopController();
  Map<String, String> _capabilityStates = {};
  String? _capabilityError;
  Future<void> _capabilityRefresh = Future.value();
  final _client = GatewayClient(requestTimeout: const Duration(seconds: 25));
  late final _account = DeepSeekAccountController(runtime: _runtime);
  final _prefs = AppPreferencesController.instance;
  Future<void>? _preparing;
  final _preparation = ValueNotifier<({double fraction, String? error})>((
    fraction: 0,
    error: null,
  ));
  String _botName = '';
  Uint8List? _botAvatar;
  bool _profileLoaded = false;
  bool _openingChat = false;
  String? _openingError;
  bool _awaitingAccount = false;
  bool _modelBusy = false;
  bool _finishingAccount = false;
  int _nextProfileStep = 1;
  String? _modelStatus;
  bool _completing = false;
  String _openingStatus = '正在准备运行环境';
  Map<String, dynamic> _draft = {};
  Future<void> _draftWrite = Future.value();
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _account.addListener(_accountChanged);
    unawaited(_restoreDraft());
    if (_prefs.onboardingProfileStep >= 2) unawaited(_refreshCapabilities());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed &&
        _prefs.onboardingProfileStep >= 2) {
      unawaited(_refreshCapabilities());
    }
    if (state == AppLifecycleState.resumed && _awaitingAccount) {
      _account.noteAppResumed();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _account.removeListener(_accountChanged);
    _account.dispose();
    _client.close();
    _bridge.dispose();
    _phone.dispose();
    _preparation.dispose();
    super.dispose();
  }

  Future<void> _restoreDraft() async {
    try {
      final draft = await _runtime.readOnboardingDraft();
      if (!mounted) return;
      setState(() {
        _draft = draft;
        _botName = draft['botName'] as String? ?? '';
        final avatar = draft['avatar'] as String?;
        _botAvatar = avatar == null ? null : base64Decode(avatar);
        _profileLoaded = true;
      });
      if (_prefs.onboardingStarted) unawaited(_prepareVisible());
    } catch (_) {
      if (mounted) setState(() => _error = tr('读取本地草稿失败，请重新打开应用'));
    }
  }

  Future<void> _saveDraft() {
    final snapshot = Map<String, dynamic>.from(_draft);
    final write = _draftWrite.then(
      (_) => _runtime.saveOnboardingDraft(snapshot),
    );
    _draftWrite = write.catchError((Object _) {});
    return write;
  }

  Future<void> _ensureReady() => _preparing ??= _prepare();

  void _progress(double value, {String? error}) {
    if (mounted) _preparation.value = (fraction: value, error: error);
  }

  Widget _progressHeader() => ValueListenableBuilder(
    valueListenable: _preparation,
    builder: (_, value, _) => RuntimeSetupProgress(
      fraction: value.fraction,
      error: value.error,
      onRetry: () => unawaited(_prepareVisible()),
    ),
  );

  Future<void> _prepare() async {
    try {
      _progress(0);
      await ImageManager(_runtime).bootstrapBundled(
        onPreparationProgress: (fraction) => _progress(fraction * .9),
      );
      _progress(.92);
      // Installation verification stops the service. An explicit startup must
      // clear its user_stopped flag; ENSURE deliberately will not do that.
      if (!(await _runtime.getStatus()).running) {
        await _runtime.startProfile(RuntimeProfile.linuxCli);
      }
      final discovery = await _runtime.waitForLocalDiscovery(
        timeout: const Duration(seconds: 40),
      );
      if (discovery == null) throw StateError(tr('本地服务启动超时'));
      _progress(.96);
      final session = await _runtime.exchangeLocalSession(discovery);
      if (!mounted) return;
      _client.selectServer(
        discovery.origin,
        existingSession: session,
        serviceType: GatewayServiceType.local,
      );
      _progress(1);
    } catch (error) {
      debugPrint('Onboarding runtime preparation failed: $error');
      _progress(_preparation.value.fraction, error: tr('运行环境未就绪'));
      _preparing = null;
      rethrow;
    }
  }

  Future<void> _prepareVisible() async {
    try {
      await _ensureReady();
    } catch (_) {
      // The top progress strip owns preparation errors and retry.
    }
  }

  Future<void> _start(bool anonymousUsage) async {
    await _prefs.beginOnboarding(anonymousUsage);
    if (mounted) {
      setState(() {});
      unawaited(_prepareVisible());
    }
  }

  void _accountChanged() {
    if (!mounted) return;
    setState(() {});
    if (!_openingChat &&
        _prefs.onboardingProfileStep == 0 &&
        _awaitingAccount &&
        _account.state.signedIn &&
        !_finishingAccount &&
        !_modelBusy) {
      unawaited(_finishAccount());
    }
  }

  Future<void> _finishAccount() async {
    if (_finishingAccount) return;
    _finishingAccount = true;
    setState(() {
      _modelBusy = true;
      _modelStatus = tr('正在启用模型…');
      _error = null;
    });
    try {
      await _account.activateModel();
      if (!_account.state.active || _account.state.errorText != null) {
        throw StateError('activate_model');
      }
      _draft.addAll({'method': 'deepseekAccount', 'modelConfigured': true});
      await _beginProfile();
      _awaitingAccount = false;
    } catch (_) {
      if (mounted) setState(() => _error = tr('启用模型失败，请重试'));
    } finally {
      _finishingAccount = false;
      if (mounted) {
        setState(() {
          _modelBusy = false;
          _modelStatus = null;
        });
      }
    }
  }

  Future<void> _beginProfile() async {
    await _saveDraft();
    if (!mounted) return;
    await _prefs.setOnboardingProfileStep(_nextProfileStep);
    _nextProfileStep = 1;
    if (mounted) {
      Navigator.of(context).popUntil((route) => route.isFirst);
      setState(() {});
    }
  }

  Future<void> _saveIdentity(
    String name,
    Uint8List? avatar,
    String? mediaType,
  ) async {
    _botName = name;
    _draft['botName'] = name;
    if (avatar != null) {
      _botAvatar = avatar;
      _draft['avatar'] = base64Encode(avatar);
      _draft['avatarType'] = mediaType;
    }
    await _saveDraft();
    await _prefs.setOnboardingProfileStep(3);
    unawaited(_refreshCapabilities());
    if (mounted) setState(() {});
  }

  void _backProfile() {
    unawaited(
      _prefs.setOnboardingProfileStep(
        _prefs.onboardingProfileStep >= 2 ? 1 : 0,
      ),
    );
    setState(() {});
  }

  Future<void> _refreshCapabilities() =>
      _capabilityRefresh = _capabilityRefresh.then((_) => _readCapabilities());

  Future<void> _readCapabilities() async {
    if (!mounted) return;
    final states = <String, String>{};
    var failed = false;
    await Future.wait([
      () async {
        try {
          await _bridge.refresh();
          if (_bridge.errorText != null) throw StateError(_bridge.errorText!);
          for (final cap in _bridge.snapshot.capabilities.values) {
            states[cap.id] = !cap.supported
                ? '不支持'
                : cap.isGranted
                ? '已授权'
                : '未授权';
          }
          states['share'] =
              _bridge.snapshot.capabilities['share_inbox']?.isGranted == true
              ? '可用'
              : '不支持';
        } catch (_) {
          failed = true;
        }
      }(),
      () async {
        try {
          states['background'] = await _runtime.isBatteryOptimizationExempt()
              ? '已开启'
              : '未开启';
        } catch (_) {
          failed = true;
        }
      }(),
      () async {
        try {
          states['desktop'] = (await _runtime.inspectInstalled()).readyForXfce
              ? tr('已安装')
              : _draft['desktop'] == true
              ? '已选择'
              : '未安装';
        } catch (_) {
          failed = true;
        }
      }(),
      () async {
        try {
          await _phone.refresh();
          if (_phone.errorText != null) throw StateError(_phone.errorText!);
          final phone = _phone.status;
          states['phone'] = !phone.androidOk
              ? '不支持'
              : phone.paired && phone.controlEnabled
              ? '已配置'
              : '未配置';
        } catch (_) {
          failed = true;
        }
      }(),
    ]);
    if (!mounted) return;
    setState(() {
      _capabilityStates = states;
      _capabilityError = failed ? tr('部分状态读取失败，点击重试') : null;
    });
  }

  Future<void> _configureCapability(String id) async {
    try {
      if (id == 'desktop') {
        _draft['desktop'] = _draft['desktop'] != true;
        await _saveDraft();
      } else if (id == 'phone') {
        await Navigator.of(context).push(
          MaterialPageRoute<void>(builder: (_) => const PhoneDesktopPage()),
        );
      } else if (id == 'background') {
        await _runtime.openBatteryProtectionSettings();
      } else if (id == 'files') {
        await _bridge.requestPermission('files');
        if (_bridge.errorText != null) throw StateError(_bridge.errorText!);
      } else if (id == 'share') {
        await Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => SettingsSubpage(
              title: tr('系统分享'),
              children: [
                SettingsGroup(
                  children: [
                    SettingsRow(
                      icon: 'share-network',
                      label: tr('从其他应用分享'),
                      subtitle: tr('在其他应用中点击分享，选择本应用。'),
                      showChevron: false,
                    ),
                    for (final item in _bridge.shareItems)
                      SettingsRow(
                        icon: 'file',
                        label: item.subject.isNotEmpty
                            ? item.subject
                            : item.text.isNotEmpty
                            ? item.text
                            : tr("{arg0} 个文件", [item.fileCount]),
                        showChevron: false,
                      ),
                  ],
                ),
              ],
            ),
          ),
        );
      } else if (id == 'notification_listener' || id == 'usage_stats') {
        await _bridge.requestPermission(id);
        if (_bridge.errorText != null) throw StateError(_bridge.errorText!);
      } else if (_capabilityStates[id] == '已授权') {
        await _bridge.openAppSettings();
      } else {
        await _bridge.requestPermission(id);
        if (_bridge.errorText != null) throw StateError(_bridge.errorText!);
      }
    } finally {
      if (mounted) await _refreshCapabilities();
    }
  }

  Future<void> _complete() async {
    if (_completing) return;
    // Older drafts may have skipped model authorization. Return to the owning
    // page rather than unexpectedly opening a browser from the loading screen.
    if (_draft['modelConfigured'] != true) {
      _nextProfileStep = 3;
      await _prefs.setOnboardingProfileStep(0);
      if (mounted) {
        setState(() {
          _openingChat = false;
          _error = tr('请先完成模型配置');
        });
      }
      return;
    }
    _completing = true;
    setState(() {
      _openingChat = true;
      _openingError = null;
      _openingStatus = '正在准备运行环境';
    });
    try {
      await _ensureReady();
      if (!mounted) return;
      if (_draft['desktop'] == true &&
          !(await _runtime.inspectInstalled()).readyForXfce) {
        setState(() => _openingStatus = '正在准备电脑桌面');
        final desktop = RuntimeEnvironmentController(runtime: _runtime);
        try {
          await desktop.refresh();
          await desktop.perform(EnvironmentTask.installDesktop);
          if (desktop.error != null) throw StateError('desktop_setup');
        } finally {
          desktop.dispose();
        }
        _preparing = null;
        await _ensureReady();
      }
      if (!mounted) return;
      setState(() => _openingStatus = '正在保存你的设置');
      await _client.saveProfile({'name': _botName});
      if (_botAvatar != null) {
        await _client.uploadBotAvatar(
          _botAvatar!,
          _draft['avatarType'] as String? ?? 'image/png',
        );
      }
      await _client.saveAccountUserProfile({'language': _prefs.languageCode});
      if (!mounted) return;
      setState(() => _openingStatus = tr("{arg0}正在和你打招呼", [_botName]));
      final id = await _client.startOnboardingGreeting();
      final deadline = DateTime.now().add(const Duration(seconds: 90));
      while (mounted && DateTime.now().isBefore(deadline)) {
        final receipt = await _client.readSubmissionReceipt(id);
        if (receipt.state == 'completed') {
          if (!mounted) return;
          final navigator = Navigator.of(context);
          await _prefs.completeOnboarding(_prefs.anonymousUsage);
          await _runtime.clearOnboardingDraft();
          navigator.popUntil((route) => route.isFirst);
          return;
        }
        if (receipt.state == 'failed') throw StateError('greeting_failed');
        await Future<void>.delayed(const Duration(milliseconds: 700));
      }
      throw TimeoutException('greeting');
    } catch (_) {
      if (mounted) {
        setState(
          () => _openingError = switch (_openingStatus) {
            '正在准备运行环境' => tr('运行环境未就绪，填写内容已保存'),
            '正在保存你的设置' => tr('配置未完成，请重试'),
            '正在准备电脑桌面' => tr('电脑桌面准备失败，可重试或返回取消选择'),
            _ => tr('暂时没能连接模型'),
          },
        );
      }
    } finally {
      _completing = false;
    }
  }

  static Map<String, String> get _providerIds => {
    'DeepSeek': 'deepseek',
    'OpenAI': 'openai',
    'Anthropic': 'anthropic',
    'Gemini': 'gemini',
    'OpenRouter': 'openrouter',
    '硅基流动': 'siliconflow',
    '自定义': 'custom',
  };

  Future<void> _continue(ModelSetupMethod method) async {
    if (_modelBusy) return;
    if (method == ModelSetupMethod.provider) {
      _awaitingAccount = false;
      if (_account.state.signingIn) await _account.cancelSignIn();
      if (!mounted) return;
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => ProviderSetupPage(
            preparationHeader: _progressHeader(),
            initialDraft: _draft,
            onDraftChanged: (value) async {
              if (_draft['provider'] != value['provider'] ||
                  _draft['address'] != value['address'] ||
                  _draft['apiKey'] != value['apiKey'] ||
                  _draft['model'] != value['model']) {
                _draft['modelConfigured'] = false;
              }
              _draft.addAll(value);
              await _saveDraft();
            },
            onLoadModels: (provider, address, key) =>
                _client.listProviderModelsDirect(
                  _providerIds[provider]!,
                  address,
                  key,
                ),
            onSave: (provider, address, key, model) async {
              await _ensureReady();
              await _client.saveProviderModel(
                _providerIds[provider]!,
                address,
                key,
                model,
              );
              _draft.addAll({
                'method': 'provider',
                'modelConfigured': true,
                'provider': provider,
                'providerId': _providerIds[provider]!,
                'address': address,
                'apiKey': key,
                'model': model,
              });
              await _beginProfile();
            },
          ),
        ),
      );
      return;
    }
    setState(() {
      _modelBusy = true;
      _error = null;
      _modelStatus = tr('正在准备登录…');
    });
    try {
      await _ensureReady();
      if (!mounted) return;
      // Refresh before enabling the completion listener to avoid racing it.
      await _account.refresh();
      _awaitingAccount = true;
      if (_account.state.signedIn) {
        await _finishAccount();
      } else {
        await _account.startSignIn();
        if (_account.state.signedIn) await _finishAccount();
      }
    } catch (_) {
      if (mounted) setState(() => _error = tr('暂时无法发起登录，请重试'));
    } finally {
      if (mounted) {
        setState(() {
          _modelBusy = false;
          _modelStatus = null;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_openingChat) {
      final s = SettingsStyle.of(context);
      return Scaffold(
        backgroundColor: s.canvas,
        body: SafeArea(
          child: Center(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (_botAvatar != null)
                  ClipOval(
                    child: Image.memory(
                      _botAvatar!,
                      width: 88,
                      height: 88,
                      fit: BoxFit.cover,
                    ),
                  ),
                const SizedBox(height: 28),
                if (_openingError == null)
                  const SizedBox(
                    width: 24,
                    height: 24,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                const SizedBox(height: 20),
                Text(_openingError ?? tr(_openingStatus), style: s.caption),
                if (_openingError != null) ...[
                  TextButton(onPressed: _complete, child: Text(tr('重试'))),
                  TextButton(
                    onPressed: () => setState(() {
                      _openingChat = false;
                      _awaitingAccount = false;
                    }),
                    child: Text(tr('返回设置')),
                  ),
                ],
              ],
            ),
          ),
        ),
      );
    }
    if (!_prefs.onboardingStarted) return WelcomePage(onStart: _start);
    final step = _prefs.onboardingProfileStep;
    if (step >= 2) {
      return CapabilitySetupPage(
        onBack: _backProfile,
        onConfigure: _configureCapability,
        states: _capabilityStates,
        statusError: _capabilityError,
        onRefresh: _refreshCapabilities,
        onComplete: _complete,
      );
    }
    if (step > 0) {
      return ProfileSetupPage(
        key: ValueKey('$step/$_profileLoaded'),
        botName: _botName,
        botAvatar: _botAvatar,
        loading: !_profileLoaded,
        preparationHeader: _progressHeader(),
        onBack: _backProfile,
        onContinue: _saveIdentity,
      );
    }
    return ModelSetupPage(
      onContinue: _continue,
      busy: !_profileLoaded || _modelBusy,
      preparationHeader: _progressHeader(),
      status:
          _modelStatus ??
          (_awaitingAccount && _account.state.signingIn
              ? tr('请在浏览器完成登录')
              : null),
      error: _error ?? (_awaitingAccount ? _account.state.errorText : null),
      accountButtonLabel: _awaitingAccount && _account.state.signingIn
          ? tr('继续登录')
          : tr('登录 DeepSeek'),
    );
  }
}
