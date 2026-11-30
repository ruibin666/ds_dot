import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../chat/chat_theme.dart';

class WelcomePage extends StatefulWidget {
  const WelcomePage({super.key, required this.onStart});
  final Future<void> Function(bool anonymousUsage) onStart;

  @override
  State<WelcomePage> createState() => _WelcomePageState();
}

class _WelcomePageState extends State<WelcomePage> {
  bool _anonymousUsage = true;

  @override
  Widget build(BuildContext context) {
    const colors = ChatPalette(false);
    return Scaffold(
      backgroundColor: colors.page,
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 28),
          child: Column(
            children: [
              Expanded(
                child: Align(
                  alignment: const Alignment(0, -.15),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Image.asset(
                        'assets/identity/app-icon.png',
                        width: 88,
                        height: 88,
                      ),
                      const SizedBox(height: 36),
                      Text(
                        tr('专属于你的\n全天候本地智能助理'),
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 23,
                          height: 1.6,
                          fontWeight: FontWeight.w500,
                          color: colors.ink,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              SizedBox(
                width: double.infinity,
                height: 54,
                child: FilledButton(
                  style: FilledButton.styleFrom(
                    backgroundColor: colors.accent,
                    foregroundColor: colors.onAccent,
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
                  onPressed: () => widget.onStart(_anonymousUsage),
                  child: Text(tr('开始')),
                ),
              ),
              const SizedBox(height: 12),
              InkWell(
                onTap: () => setState(() => _anonymousUsage = !_anonymousUsage),
                borderRadius: BorderRadius.circular(8),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    SizedBox(
                      width: 32,
                      height: 40,
                      child: Checkbox(
                        value: _anonymousUsage,
                        activeColor: colors.accent,
                        checkColor: colors.onAccent,
                        side: BorderSide(color: colors.muted, width: 1.3),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(3),
                        ),
                        onChanged: (value) =>
                            setState(() => _anonymousUsage = value!),
                      ),
                    ),
                    Text(
                      tr('发送匿名使用数据'),
                      style: TextStyle(fontSize: 13, color: colors.muted),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 24),
            ],
          ),
        ),
      ),
    );
  }
}
