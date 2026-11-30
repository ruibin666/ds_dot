import 'package:personal_agent_mobile/l10n/l10n.dart';

/// Registered user-facing messages. Never display raw server/exception text.
enum ChatReceiptNotice {
  credentialMissing('请先在设置中配置模型账号'),
  credentialRejected('模型账号验证失败，请检查设置'),
  quota('模型额度不足，请检查账号余额'),
  rateLimited('消息太多了，请稍后再试'),
  conversationUnavailable('当前对话暂不可用，请稍后再试'),
  loginRequired('登录已失效，请重新连接'),
  notReady('助手还没准备好，请稍后再试'),
  stopped('本次回复已停止'),
  deliveryPending('回复暂未送达，请稍后查看'),
  unconfirmed('暂时无法确认发送结果，请稍后重试'),
  executionUnconfirmed('执行已中断，结果待核实'),
  failed('本次回复未完成，请重新发送');

  const ChatReceiptNotice(this._text);
  final String _text;
  String get text => tr(_text);

  static ChatReceiptNotice fromCode(String? code, {bool unconfirmed = false}) =>
      switch (code) {
        'provider_credential_missing' => credentialMissing,
        'provider_auth_rejected' => credentialRejected,
        'provider_quota' => quota,
        'provider_rate_limited' || 'rate_limited' => rateLimited,
        'conversation_unavailable' => conversationUnavailable,
        'unauthenticated' ||
        'login_required' ||
        'identity_changed' => loginRequired,
        'not_ready' => notReady,
        'user_stopped' || 'cancelled_by_user' => stopped,
        'outbox_pending' => deliveryPending,
        'result_unconfirmed' => executionUnconfirmed,
        _ => unconfirmed ? ChatReceiptNotice.unconfirmed : failed,
      };
}

enum ChatLocalNotice {
  attachmentCount('每条消息最多添加 8 个附件'),
  attachmentSize('文件太大了，请选择 8 MB 以内的文件'),
  uploadFailed('附件上传失败，请重试'),
  pickerUnavailable('无法打开相册或文件，请检查权限'),
  messageUnavailable('找不到这条原消息'),
  fileAppUnavailable('没有可打开此文件的应用'),
  reactionFailed('表情未添加成功，请重试'),
  historyFailed('较早的消息加载失败，请重试');

  const ChatLocalNotice(this._text);
  final String _text;
  String get text => tr(_text);
}
