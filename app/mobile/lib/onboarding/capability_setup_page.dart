import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../chat/chat_theme.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';

/// Final onboarding step. Configuration stays optional and opens its own page.
class CapabilitySetupPage extends StatefulWidget {
  const CapabilitySetupPage({
    super.key,
    required this.onBack,
    required this.onConfigure,
    required this.onComplete,
    this.states = const {},
    this.statusError,
    this.onRefresh,
  });
  final VoidCallback onBack;
  final Future<void> Function(String capability) onConfigure;
  final Map<String, String> states;
  final String? statusError;
  final Future<void> Function()? onRefresh;
  final Future<void> Function() onComplete;

  @override
  State<CapabilitySetupPage> createState() => _CapabilitySetupPageState();
}

class _CapabilitySetupPageState extends State<CapabilitySetupPage> {
  bool _saving = false;
  String? _configuring;
  String? _error;

  Future<void> _complete() async {
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.onComplete();
    } catch (_) {
      if (mounted) setState(() => _error = tr('保存失败，请重试'));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _configure(String id) async {
    setState(() {
      _configuring = id;
      _error = null;
    });
    try {
      await widget.onConfigure(id);
    } catch (_) {
      if (mounted) setState(() => _error = tr('配置未完成，请重试'));
    } finally {
      if (mounted) setState(() => _configuring = null);
    }
  }

  Widget _row(String id, String icon, String title, String subtitle) {
    final s = SettingsStyle.of(context);
    final rawState = widget.states[id];
    final state = rawState == null ? null : tr(rawState);
    final done = [
      tr('已授权'),
      tr('已开启'),
      tr('已安装'),
      tr('已配置'),
      tr('已选择'),
      tr('已导入'),
      tr('可用'),
    ].contains(state);
    final supported = state != tr('不支持');
    return SettingsRow(
      icon: icon,
      label: title,
      subtitle: subtitle,
      value: done || !supported ? state : null,
      showChevron: false,
      enabled: supported && !_saving && _configuring == null,
      trailing: Semantics(
        label: done ? '$title：$state' : tr("配置{arg0}", [title]),
        child: Container(
          width: 32,
          height: 32,
          decoration: BoxDecoration(color: s.avatarBg, shape: BoxShape.circle),
          child: Center(
            child: _configuring == id
                ? SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: s.secondary,
                    ),
                  )
                : PhosphorIcon(
                    done ? 'check' : 'plus',
                    size: 18,
                    color: done ? s.online : s.icon,
                  ),
          ),
        ),
      ),
      onTap: supported && !_saving && _configuring == null
          ? () => _configure(id)
          : null,
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final c = ChatPalette.of(context);
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && !_saving && _configuring == null) widget.onBack();
      },
      child: SettingsSubpage(
        title: tr('功能与权限'),
        onBack: _saving || _configuring != null ? () {} : widget.onBack,
        body: SafeArea(
          top: false,
          child: Column(
            children: [
              Expanded(
                child: ListView(
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(28, 30, 28, 26),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            tr('让助理开始帮忙'),
                            style: s.largeTitle.copyWith(
                              fontSize: 26,
                              height: 1.4,
                            ),
                          ),
                          const SizedBox(height: 10),
                          Text(tr('按需配置，也可以以后再设置。'), style: s.rowValue),
                        ],
                      ),
                    ),
                    SettingsGroup(
                      label: tr('基础运行 · 建议优先'),
                      children: [
                        _row(
                          'notifications',
                          'bell',
                          tr('通知与提醒'),
                          tr('接收任务结果和提醒'),
                        ),
                        _row(
                          'background',
                          'lightning',
                          tr('后台运行'),
                          tr('离开应用后继续处理任务'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 24),
                    SettingsGroup(
                      label: tr('执行能力'),
                      children: [
                        _row(
                          'desktop',
                          'desktop',
                          tr('电脑桌面（XFCE）'),
                          tr('使用本地桌面、浏览器和文件'),
                        ),
                        _row(
                          'phone',
                          'device-mobile',
                          tr('手机操控'),
                          tr('配置无线调试，操作手机应用'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 24),
                    SettingsGroup(
                      label: tr('文件与内容'),
                      children: [
                        _row(
                          'files',
                          'folder',
                          tr('文件访问'),
                          tr('管理手机共享存储的访问权限'),
                        ),
                        _row(
                          'recent_media',
                          'images',
                          tr('照片与截图'),
                          tr('查找手机相册中的图片'),
                        ),
                        _row(
                          'share',
                          'share-network',
                          tr('系统分享'),
                          tr('从其他应用分享链接、文字和文件'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 24),
                    SettingsGroup(
                      label: tr('日常信息'),
                      children: [
                        _row(
                          'calendar',
                          'calendar-blank',
                          tr('日历'),
                          tr('查询日程、安排时间'),
                        ),
                        _row(
                          'contacts',
                          'address-book',
                          tr('通讯录'),
                          tr('查找联系人和联系方式'),
                        ),
                        _row('location', 'map-pin', tr('位置'), tr('查询当前位置')),
                      ],
                    ),
                    const SizedBox(height: 24),
                    SettingsGroup(
                      label: tr('更多数据 · 按需开启'),
                      children: [
                        _row(
                          'notification_listener',
                          'bell',
                          tr('读取应用通知'),
                          tr('查找其他应用的通知内容'),
                        ),
                        _row(
                          'sms',
                          'chat-circle-dots',
                          tr('短信'),
                          tr('查找收到的短信'),
                        ),
                        _row(
                          'usage_stats',
                          'chart-bar',
                          tr('应用使用情况'),
                          tr('了解各应用的使用时长'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 20),
                  ],
                ),
              ),
              if (widget.statusError != null)
                TextButton(
                  onPressed: widget.onRefresh,
                  child: Text(
                    widget.statusError!,
                    style: s.caption.copyWith(color: s.danger),
                  ),
                ),
              if (_error != null)
                Text(_error!, style: s.caption.copyWith(color: s.danger)),
              Padding(
                padding: const EdgeInsets.fromLTRB(28, 12, 28, 36),
                child: SizedBox(
                  width: double.infinity,
                  height: 54,
                  child: FilledButton(
                    onPressed: _saving || _configuring != null
                        ? null
                        : _complete,
                    style: FilledButton.styleFrom(
                      backgroundColor: c.accent,
                      foregroundColor: c.onAccent,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(27),
                      ),
                      textStyle: TextStyle(
                        fontFamily: Theme.of(context)
                            .textTheme
                            .bodyLarge
                            ?.fontFamily,
                        fontSize: 17,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    child: Text(_saving ? tr('正在保存…') : tr('开始聊天')),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
