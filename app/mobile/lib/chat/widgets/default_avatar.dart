import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

class DefaultAvatar extends StatelessWidget {
  const DefaultAvatar({super.key, this.size = 48});
  final double size;
  @override
  Widget build(BuildContext context) => ClipOval(
    child: SvgPicture.asset(
      'assets/identity/default-avatar.svg',
      width: size,
      height: size,
      semanticsLabel: tr('默认头像'),
    ),
  );
}
