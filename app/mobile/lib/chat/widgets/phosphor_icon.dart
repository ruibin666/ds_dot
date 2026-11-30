import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

import '../chat_theme.dart';

class PhosphorIcon extends StatelessWidget {
  const PhosphorIcon(this.name, {super.key, this.size = 24, this.color});
  final String name;
  final double size;
  final Color? color;
  @override
  Widget build(BuildContext context) => SvgPicture.asset(
    'assets/phosphor/$name.svg',
    width: size,
    height: size,
    excludeFromSemantics: true,
    colorFilter: ColorFilter.mode(
      color ?? ChatPalette.of(context).ink,
      BlendMode.srcIn,
    ),
  );
}

class PhosphorButton extends StatelessWidget {
  const PhosphorButton({
    super.key,
    required this.icon,
    required this.label,
    this.onPressed,
    this.color,
    this.background,
  });
  final String icon;
  final String label;
  final VoidCallback? onPressed;
  final Color? color;
  final Color? background;
  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: label,
    onPressed: onPressed,
    style: IconButton.styleFrom(
      backgroundColor: background,
      minimumSize: const Size(44, 44),
      padding: const EdgeInsets.all(10),
    ),
    icon: PhosphorIcon(icon, color: color),
  );
}
