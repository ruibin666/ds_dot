import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../gateway/gateway_client.dart';
import '../chat/chat_motion.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';

/// A notification destination, not a separate task-management entry point.
class NotificationTaskPage extends StatefulWidget {
  const NotificationTaskPage({
    super.key,
    required this.client,
    required this.taskId,
  });
  final GatewayClient client;
  final String taskId;

  @override
  State<NotificationTaskPage> createState() => _NotificationTaskPageState();
}

class _NotificationTaskPageState extends State<NotificationTaskPage> {
  late Future<Map<String, dynamic>> _task = widget.client.readTask(
    widget.taskId,
  );

  @override
  Widget build(BuildContext context) {
    final style = SettingsStyle.of(context);
    return SettingsSubpage(
      title: tr('任务详情'),
      body: FutureBuilder<Map<String, dynamic>>(
        future: _task,
        builder: (context, snapshot) {
          if (snapshot.hasError) {
            return Center(
              child: TextButton(
                onPressed: () => setState(
                  () => _task = widget.client.readTask(widget.taskId),
                ),
                child: Text(tr('任务暂不可用，点击重试')),
              ),
            );
          }
          final task = snapshot.data;
          if (task == null) {
            return const Center(child: ChatSkeleton(width: 220, height: 20));
          }
          final status = switch (task['status']) {
            'queued' => tr('排队中'),
            'running' => tr('执行中'),
            'waiting_user' => tr('等待回复'),
            'completed' => tr('已完成'),
            'failed' => tr('执行失败'),
            'stopped' => tr('已停止'),
            _ => tr('待确认'),
          };
          final publications = (task['publications'] as List)
              .cast<Map<String, dynamic>>();
          return SafeArea(
            top: false,
            child: ListView(
              padding: const EdgeInsets.symmetric(vertical: 16),
              children: [
                SettingsGroup(
                  children: [
                    SettingsRow(
                      icon: 'clock',
                      label: tr('任务状态'),
                      value: status,
                      showChevron: false,
                    ),
                  ],
                ),
                if ((task['text'] as String).isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.all(20),
                    child: SelectableText(
                      task['text'] as String,
                      style: style.rowLabel.copyWith(height: 1.6),
                    ),
                  ),
                if ((task['next'] as String).isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
                    child: SelectableText(
                      task['next'] as String,
                      style: style.caption,
                    ),
                  ),
                if (publications.isNotEmpty)
                  SettingsGroup(
                    children: [
                      SettingsRow(
                        icon: 'chat-circle',
                        label: tr('查看对话结果'),
                        onTap: () =>
                            Navigator.of(context)
                                .pop(publications.first['group_id'] as String),
                      ),
                    ],
                  ),
              ],
            ),
          );
        },
      ),
    );
  }
}
