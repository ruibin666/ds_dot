import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:material_ui/material_ui.dart';

import '../../chat/widgets/phosphor_icon.dart';
import 'settings_style.dart';

/// Flat, card-less settings group: optional small gray label, rows separated
/// by hairlines that start after the icon column.
class SettingsGroup extends StatelessWidget {
  const SettingsGroup({
    super.key,
    this.label,
    this.footnote,
    required this.children,
  });

  final String? label;
  final String? footnote;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (label != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              SettingsStyle.hPad,
              0,
              SettingsStyle.hPad,
              6,
            ),
            child: Text(label!, style: s.groupLabel),
          ),
        for (var i = 0; i < children.length; i++) ...[
          if (i > 0)
            Padding(
              padding: const EdgeInsets.only(
                left:
                    SettingsStyle.hPad +
                    SettingsStyle.iconSize +
                    SettingsStyle.iconGap,
              ),
              child: Divider(height: 0.5, thickness: 0.5, color: s.divider),
            ),
          children[i],
        ],
        if (footnote != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(
              SettingsStyle.hPad,
              8,
              SettingsStyle.hPad,
              0,
            ),
            child: Text(footnote!, style: s.caption),
          ),
      ],
    );
  }
}

/// Shared flat row used across all settings pages and bottom sheets.
/// Supports disabled/muted state, destructive red action, status dot, and
/// a hairline bottom progress bar without introducing extra widgets.
class SettingsRow extends StatelessWidget {
  const SettingsRow({
    super.key,
    required this.icon,
    required this.label,
    this.value,
    this.subtitle,
    this.leading,
    this.rowHeight,
    this.labelStyle,
    this.statusDot,
    this.trailing,
    this.onTap,
    this.enabled = true,
    this.destructive = false,
    this.showChevron = true,
    this.progress,
  });

  final String icon;
  final String label;
  final String? value;
  final String? subtitle;
  final Widget? leading;
  final double? rowHeight;
  final TextStyle? labelStyle;
  final Color? statusDot;
  final Widget? trailing;
  final VoidCallback? onTap;
  final bool enabled;
  final bool destructive;
  final bool showChevron;

  /// `null` hides progress; `< 0` shows indeterminate; `0..1` shows determinate.
  final double? progress;

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final fgIcon = !enabled
        ? s.tertiary
        : destructive
        ? s.danger
        : s.icon;
    final fgLabel = !enabled
        ? s.secondary
        : destructive
        ? s.danger
        : s.ink;

    return InkWell(
      onTap: enabled ? onTap : null,
      highlightColor: s.pressed,
      splashColor: Colors.transparent,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          minHeight:
              rowHeight ?? (subtitle == null ? SettingsStyle.rowHeight : 72),
        ),
        child: Stack(
          alignment: Alignment.center,
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: SettingsStyle.hPad,
                vertical: 12,
              ),
              child: Row(
                children: [
                  leading ??
                      PhosphorIcon(
                        icon,
                        size: SettingsStyle.iconSize,
                        color: fgIcon,
                      ),
                  const SizedBox(width: SettingsStyle.iconGap),
                  Expanded(
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.center,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          label,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: (labelStyle ?? s.rowLabel).copyWith(
                            color: fgLabel,
                          ),
                        ),
                        if (subtitle != null) ...[
                          const SizedBox(height: 4),
                          Text(subtitle!, style: s.caption),
                        ],
                      ],
                    ),
                  ),
                  if (statusDot != null) ...[
                    const SizedBox(width: 12),
                    Container(
                      width: 7,
                      height: 7,
                      decoration: BoxDecoration(
                        color: statusDot,
                        shape: BoxShape.circle,
                      ),
                    ),
                  ],
                  if (value != null) ...[
                    SizedBox(width: statusDot != null ? 6 : 12),
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxWidth: MediaQuery.sizeOf(context).width * .35,
                      ),
                      child: Text(
                        value!,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: s.rowValue.copyWith(
                          color: enabled ? s.secondary : s.tertiary,
                        ),
                      ),
                    ),
                  ],
                  if (trailing != null) ...[
                    const SizedBox(width: 12),
                    trailing!,
                  ] else if (enabled && showChevron && onTap != null) ...[
                    const SizedBox(width: 6),
                    PhosphorIcon('caret-right', size: 16, color: s.tertiary),
                  ],
                ],
              ),
            ),
            if (progress != null)
              Positioned(
                left:
                    SettingsStyle.hPad +
                    SettingsStyle.iconSize +
                    SettingsStyle.iconGap,
                right: SettingsStyle.hPad,
                bottom: 0,
                child: LinearProgressIndicator(
                  value: progress! < 0 ? null : progress,
                  minHeight: 1.5,
                  color: s.ink,
                  backgroundColor: s.divider,
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// Monochrome ChatGPT-style switch shared across all settings pages.
class SettingsSwitch extends StatelessWidget {
  const SettingsSwitch({
    super.key,
    required this.value,
    required this.onChanged,
  });

  final bool value;
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    return Transform.scale(
      scale: 0.86,
      alignment: Alignment.centerRight,
      child: Switch(
        value: value,
        onChanged: onChanged,
        activeThumbColor: s.canvas,
        activeTrackColor: s.ink,
        inactiveThumbColor: s.canvas,
        inactiveTrackColor: s.tertiary.withValues(alpha: 0.45),
        trackOutlineColor: const WidgetStatePropertyAll(Colors.transparent),
        materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
    );
  }
}

/// Shared centered card dialog shell used across the entire Flutter app.
/// Bottom sheets are avoided globally in favor of clean centered card dialogs.
Future<T?> showAppCardDialog<T>(
  BuildContext context, {
  required WidgetBuilder builder,
  double elevation = 0,
  AlignmentGeometry alignment = Alignment.center,
  Color? barrierColor,
  EdgeInsets insetPadding = const EdgeInsets.symmetric(
    horizontal: 24,
    vertical: 24,
  ),
}) {
  return showDialog<T>(
    context: context,
    barrierColor: barrierColor,
    builder: (ctx) {
      final s = SettingsStyle.of(ctx);
      final surface = s.dark ? const Color(0xFF18181B) : s.canvas;
      return Dialog(
        alignment: alignment,
        backgroundColor: surface,
        surfaceTintColor: Colors.transparent,
        elevation: elevation,
        shadowColor: Colors.black.withValues(alpha: .2),
        insetPadding: insetPadding,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(20),
          side: BorderSide(color: s.divider, width: 0.5),
        ),
        clipBehavior: Clip.antiAlias,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 380),
          child: builder(ctx),
        ),
      );
    },
  );
}

/// Shared minimalist card dialog composed strictly of [SettingsRow] items.
Future<T?> showSettingsDialog<T>(
  BuildContext context,
  List<Widget> rows, {
  String? title,
}) {
  return showAppCardDialog<T>(
    context,
    builder: (ctx) {
      final s = SettingsStyle.of(ctx);
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (title != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(
                  SettingsStyle.hPad,
                  10,
                  SettingsStyle.hPad,
                  6,
                ),
                child: Text(title, style: s.groupLabel),
              ),
            SettingsGroup(children: rows),
          ],
        ),
      );
    },
  );
}

/// Second-level page shell: white canvas, centered small nav title, back
/// arrow, scrollable flat content.
class SettingsSubpage extends StatelessWidget {
  const SettingsSubpage({
    super.key,
    required this.title,
    this.children = const [],
    this.body,
    this.actions,
    this.onBack,
  });

  final VoidCallback? onBack;
  final String title;
  final List<Widget> children;
  final Widget? body;
  final List<Widget>? actions;

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    return Scaffold(
      backgroundColor: s.canvas,
      appBar: AppBar(
        backgroundColor: s.canvas,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        scrolledUnderElevation: 0,
        centerTitle: true,
        leading: PhosphorButton(
          icon: 'arrow-left',
          label: tr('返回'),
          color: s.ink,
          onPressed: onBack ?? () => Navigator.of(context).maybePop(),
        ),
        title: Text(title, style: s.navTitle),
        actions: actions,
      ),
      body:
          body ??
          ListView(
            padding: const EdgeInsets.only(top: 12, bottom: 40),
            children: children,
          ),
    );
  }
}

/// Calm empty state for categories whose options land later.
class SettingsComingSoon extends StatelessWidget {
  const SettingsComingSoon({super.key, required this.description});

  final String description;

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        SettingsStyle.hPad,
        8,
        SettingsStyle.hPad,
        0,
      ),
      child: Text(description, style: s.caption),
    );
  }
}
