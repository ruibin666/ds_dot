import 'package:personal_agent_mobile/l10n/l10n.dart';

import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';
import '../chat_motion.dart';
import 'phosphor_icon.dart';

String describeTool(String tool, bool running) {
  final prefix = running ? tr('正在') : tr('已');
  final action = switch (tool) {
    'web_search' => tr('检索网页'),
    'web_fetch' => tr('读取网页'),
    'browser_open_tab' => tr('打开网页标签'),
    'browser_list_tabs' => tr('查看浏览器标签'),
    'browser_snapshot' => tr('读取页面结构'),
    'browser_screenshot' => tr('截取网页画面'),
    'browser_close_tab' => tr('关闭网页标签'),
    'read' || 'read_image' || 'glob' || 'grep' => tr('查阅文件'),
    'write' || 'edit' => tr('编辑文件'),
    'bash' => tr('执行命令'),
    'present' => tr('整理交付文件'),
    _ =>
      tool.startsWith('desktop_')
          ? tr('操控桌面')
          : tool.startsWith('browser_')
          ? tr('浏览网页')
          : tool.startsWith('memory_')
          ? tr('处理记忆')
          : tool.startsWith('schedule_')
          ? tr('处理日程')
          : running
          ? tr('处理任务')
          : tr('完成步骤'),
  };
  return '$prefix$action';
}

String stepHint(Object? reference) {
  try {
    final value = reference is String ? jsonDecode(reference) : reference;
    if (value is Map) {
      for (final key in [
        'query',
        'selector',
        'url',
        'file_path',
        'path',
        'description',
        'command',
      ]) {
        final text = value[key];
        if (text is String && text.trim().isNotEmpty) {
          return text.length > 36 ? '${text.substring(0, 36)}…' : text;
        }
      }
    }
  } catch (_) {}
  return '';
}

class HarnessStatusBar extends StatefulWidget {
  const HarnessStatusBar({
    super.key,
    required this.active,
    required this.steps,
    required this.waitingApproval,
    required this.name,
  });
  final String name;
  final bool active;
  final List<Map<String, dynamic>> steps;
  final bool waitingApproval;
  @override
  State<HarnessStatusBar> createState() => _HarnessStatusBarState();
}

class _HarnessStatusBarState extends State<HarnessStatusBar> {
  String _phase = 'idle';
  List<Map<String, dynamic>> _lastSteps = [];
  @override
  void initState() {
    super.initState();
    _update(false);
  }

  @override
  void didUpdateWidget(HarnessStatusBar old) {
    super.didUpdateWidget(old);
    _update(old.active);
  }

  void _update(bool wasActive) {
    if (!wasActive && widget.active && widget.steps.isEmpty) _lastSteps = [];
    if (widget.steps.isNotEmpty) _lastSteps = List.of(widget.steps);
    if (widget.waitingApproval || widget.active) {
      _phase = widget.waitingApproval
          ? 'waiting'
          : widget.steps.isEmpty
          ? 'thinking'
          : 'acting';
    } else {
      _phase = 'idle';
    }
  }

  Future<void> _details() async {
    final box = context.findRenderObject() as RenderBox;
    final top = box.localToGlobal(Offset.zero).dy + box.size.height + 8;
    final colors = ChatPalette.of(context);
    await showGeneralDialog<void>(
      context: context,
      barrierDismissible: true,
      barrierLabel: tr('关闭执行过程'),
      barrierColor: const Color(0x52000000),
      transitionDuration: const Duration(milliseconds: 320),
      transitionBuilder: chatTransition,
      pageBuilder: (dialog, _, _) => Align(
        alignment: Alignment.topCenter,
        child: Padding(
          padding: EdgeInsets.only(top: top, left: 16, right: 16),
          child: Material(
            color: colors.input,
            elevation: 16,
            shadowColor: const Color(0x66000000),
            borderRadius: BorderRadius.circular(16),
            child: Container(
              width: 280,
              constraints: const BoxConstraints(maxHeight: 300),
              padding: const EdgeInsets.all(14),
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        Text(
                          tr('执行过程'),
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: colors.ink,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    for (final step in _lastSteps)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 10),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Container(
                              width: 6,
                              height: 6,
                              margin: const EdgeInsets.only(top: 6, right: 9),
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: step['status'] == 'failed'
                                    ? Colors.red
                                    : step['status'] == 'running'
                                    ? colors.accent
                                    : colors.muted,
                              ),
                            ),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    describeTool(
                                      step['tool'] as String? ?? '',
                                      step['status'] == 'running',
                                    ),
                                    style: TextStyle(
                                      color: colors.ink,
                                      fontSize: 12,
                                    ),
                                  ),
                                  if (stepHint(step['reference']).isNotEmpty)
                                    Padding(
                                      padding: const EdgeInsets.only(top: 3),
                                      child: Text(
                                        stepHint(step['reference']),
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                        style: TextStyle(
                                          color: colors.muted,
                                          fontSize: 11,
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = ChatPalette.of(context);
    final latest =
        widget.steps.where((s) => s['status'] == 'running').lastOrNull ??
        widget.steps.lastOrNull;
    final label = switch (_phase) {
      'waiting' => tr('等待授权确认'),
      'thinking' => tr('正在思考…'),
      'acting' => describeTool(
        latest?['tool'] as String? ?? '',
        latest?['status'] == 'running',
      ),
      _ => widget.name,
    };
    final ink = _phase == 'waiting' ? const Color(0xFFB45309) : colors.ink;
    return SizedBox(
      height: 28,
      child: Center(
        child: IgnorePointer(
          ignoring: _phase == 'idle',
          child: AnimatedOpacity(
            opacity: 1,
            duration: const Duration(milliseconds: 320),
            curve: chatSpringCurve,
            child: Semantics(
              liveRegion: true,
              child: Material(
                color: colors.input.withValues(alpha: .94),
                elevation: 2,
                shadowColor: colors.shadow,
                borderRadius: BorderRadius.circular(30),
                child: InkWell(
                  onTap: _lastSteps.isEmpty ? null : _details,
                  borderRadius: BorderRadius.circular(30),
                  child: Container(
                    height: 28,
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    constraints: const BoxConstraints(
                      minWidth: 64,
                      maxWidth: 260,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        if (_phase != 'idle') ...[
                          SizedBox(
                            width: 6,
                            height: 6,
                            child: DecoratedBox(
                              decoration: BoxDecoration(
                                color: ink,
                                shape: BoxShape.circle,
                              ),
                            ),
                          ),
                          const SizedBox(width: 7),
                        ],
                        Flexible(
                          child: Text(
                            label,
                            textAlign: TextAlign.center,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: _phase == 'idle' ? 14 : 12,
                              color: ink,
                              fontWeight: _phase == 'idle'
                                  ? FontWeight.w600
                                  : FontWeight.w500,
                            ),
                          ),
                        ),
                        if (_phase != 'idle' && _lastSteps.isNotEmpty) ...[
                          const SizedBox(width: 6),
                          PhosphorIcon('caret-down', size: 12, color: ink),
                        ],
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
