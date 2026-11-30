import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../chat/widgets/phosphor_icon.dart';
import '../../gateway/gateway_client.dart';
import 'third_party_models_page.dart';
import '../deepseek_account_controller.dart';
import '../ui/settings_list.dart';
import '../ui/settings_style.dart';

/// DSH official account is the only mobile model-service entry.
class ModelServicePage extends StatefulWidget {
  const ModelServicePage({super.key, this.deepseekController, this.client});
  final GatewayClient? client;
  final DeepSeekAccountController? deepseekController;

  @override
  State<ModelServicePage> createState() => _ModelServicePageState();
}

class _ModelServicePageState extends State<ModelServicePage>
    with WidgetsBindingObserver {
  late final _account =
      widget.deepseekController ?? DeepSeekAccountController();
  bool _busy = false;
  Map<String, dynamic>? _models;
  bool _modelsFailed = false;
  String? _accountSelection;

  void _accountChanged() {
    final state = _account.state;
    final selection = '${state.signedIn}:${state.active}:${state.activeModel}';
    if (_accountSelection == selection) return;
    _accountSelection = selection;
    unawaited(_loadModels());
  }

  Future<void> _loadModels() async {
    if (widget.client == null) return;
    try {
      final result = await widget.client!.readModelProviders();
      if (mounted) {
        setState(() {
          _models = result;
          _modelsFailed = false;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _models = null;
          _modelsFailed = true;
        });
      }
    }
  }

  Future<void> _openThirdParty() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => ThirdPartyModelsPage(client: widget.client!),
      ),
    );
    if (mounted) {
      await _loadModels();
      await _account.refresh();
    }
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _account.addListener(_accountChanged);
    unawaited(_account.refresh());
    unawaited(_loadModels());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _account.noteAppResumed();
      unawaited(_account.refresh());
      unawaited(_loadModels());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _account.removeListener(_accountChanged);
    if (widget.deepseekController == null) _account.dispose();
    super.dispose();
  }

  Future<void> _run(Future<void> Function() action) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await action();
      await _loadModels();
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _signOut() async {
    final confirmed = await showSettingsDialog<bool>(context, [
      Builder(
        builder: (ctx) => SettingsRow(
          icon: 'sign-out',
          label: tr('退出登录'),
          destructive: true,
          onTap: () => Navigator.pop(ctx, true),
        ),
      ),
      Builder(
        builder: (ctx) => SettingsRow(
          icon: 'x',
          label: tr('取消'),
          onTap: () => Navigator.pop(ctx, false),
        ),
      ),
    ], title: tr('退出 DSH 账号？'));
    if (confirmed == true) await _run(_account.signOut);
  }

  Future<void> _pickModel() async {
    final state = _account.state;
    final s = SettingsStyle.of(context);
    final selected = await showSettingsDialog<String>(context, [
      for (final model in ['deepseek-flash', 'deepseek-v4-pro'])
        Builder(
          builder: (ctx) => SettingsRow(
            icon: 'sparkle',
            label: model,
            showChevron: false,
            trailing: state.active && state.activeModel == model
                ? PhosphorIcon('check', size: 18, color: s.ink)
                : null,
            onTap: () => Navigator.of(ctx).pop(model),
          ),
        ),
    ], title: tr('选择模型'));
    if (selected != null &&
        mounted &&
        (!state.active || selected != state.activeModel)) {
      await _run(() => _account.activateModel(model: selected));
    }
  }

  String _balance(DeepSeekBalance? balance) {
    if (balance == null) return '—';
    final wallets = [...balance.recharge, ...balance.bonus];
    final sums = <String, double>{};
    for (final wallet in wallets) {
      sums.update(
        wallet.currency,
        (value) => value + (double.tryParse(wallet.balance) ?? 0),
        ifAbsent: () => double.tryParse(wallet.balance) ?? 0,
      );
    }
    return sums.isEmpty
        ? '¥0.00'
        : sums.entries
              .map(
                (entry) => DeepSeekWallet(
                  currency: entry.key,
                  balance: '${entry.value}',
                ).formatted,
              )
              .join(' / ');
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _account,
    builder: (context, _) {
      final state = _account.state;
      return SettingsSubpage(
        title: tr('模型服务'),
        children: [
          if (_busy) const LinearProgressIndicator(minHeight: 2),
          SettingsGroup(
            label: tr('当前使用'),
            children: [
              SettingsRow(
                icon: 'globe',
                label: tr('服务来源'),
                value: _models == null
                    ? tr('未就绪')
                    : _models!['activeProviderId'] == 'deepseek-account'
                    ? tr('DSH 账号')
                    : tr(
                        modelProviderNames[_models!['activeProviderId']] ??
                            _models!['activeProviderId'],
                      ),
                showChevron: false,
              ),
              SettingsRow(
                icon: 'sparkle',
                label: tr('当前模型'),
                value: _models?['activeModel'] as String?,
                showChevron: false,
              ),
              if (_modelsFailed)
                SettingsRow(
                  icon: 'arrow-clockwise',
                  label: tr('加载失败，点击重试'),
                  onTap: _loadModels,
                ),
            ],
          ),
          const SizedBox(height: SettingsStyle.groupGap),
          SettingsGroup(
            label: tr('服务配置'),
            children: [
              if (state.signedIn) ...[
                SettingsRow(
                  icon: 'user-circle',
                  label: tr('DSH 账号'),
                  value: state.profile?.displayName,
                  enabled: !_busy,
                  onTap: _pickModel,
                ),
              ] else
                SettingsRow(
                  icon: 'user-circle',
                  label: tr('DSH 账号'),
                  value: state.signingIn ? tr('继续登录') : tr('跳转登录'),
                  enabled: !_busy,
                  onTap: () => _run(
                    state.signingIn
                        ? _account.reopenBrowser
                        : _account.startSignIn,
                  ),
                ),
              SettingsRow(
                icon: 'globe',
                label: tr('第三方模型'),
                enabled: widget.client != null && !_busy,
                onTap: _openThirdParty,
              ),
            ],
          ),
          if (state.errorText != null)
            SettingsRow(
              icon: 'warning-circle',
              label: state.errorText!,
              onTap: () => _run(_account.refresh),
            ),
          if (state.signingIn)
            SettingsRow(
              icon: 'x',
              label: tr('取消登录'),
              onTap: () => _run(_account.cancelSignIn),
            ),
          if (state.signedIn) ...[
            const SizedBox(height: SettingsStyle.groupGap),
            SettingsGroup(
              label: tr('DSH 用量'),
              children: [
                SettingsRow(
                  icon: 'wallet',
                  label: tr('余额'),
                  value: _balance(state.balance),
                  enabled: state.topUpUrl != null,
                  onTap: () => _account.openLink(state.topUpUrl),
                ),
                SettingsRow(
                  icon: 'chart-bar',
                  label: tr('用量记录'),
                  enabled: state.usageUrl != null,
                  onTap: () => _account.openLink(state.usageUrl),
                ),
              ],
            ),
            const SizedBox(height: SettingsStyle.groupGap),
            SettingsRow(
              icon: 'sign-out',
              label: tr('退出登录'),
              destructive: true,
              onTap: _busy ? null : _signOut,
            ),
          ],
        ],
      );
    },
  );
}
