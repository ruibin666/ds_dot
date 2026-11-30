import 'package:personal_agent_mobile/l10n/l10n.dart';
import 'package:flutter/services.dart';

import 'dart:math';

import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mime/mime.dart';

import '../chat/chat_theme.dart';
import '../chat/widgets/default_avatar.dart';
import '../chat/widgets/phosphor_icon.dart';
import '../settings/ui/settings_list.dart';
import '../settings/ui/settings_style.dart';

/// Assistant identity, followed by the preferred user name.
class ProfileSetupPage extends StatefulWidget {
  const ProfileSetupPage({
    super.key,
    required this.botName,
    required this.onBack,
    required this.onContinue,
    this.preparationHeader,
    this.loading = false,
    this.botAvatar,
  });
  final String botName;
  final Uint8List? botAvatar;
  final VoidCallback onBack;
  final Future<void> Function(String name, Uint8List? avatar, String? mediaType)
  onContinue;
  final Widget? preparationHeader;
  final bool loading;

  @override
  State<ProfileSetupPage> createState() => _ProfileSetupPageState();
}

class _ProfileSetupPageState extends State<ProfileSetupPage> {
  late final _text = TextEditingController(text: widget.botName);
  static List<String> get _names => [
    tr('团团'),
    tr('圆圆'),
    tr('豆豆'),
    tr('球球'),
    tr('毛毛'),
    tr('绒绒'),
    tr('啾啾'),
    tr('呱呱'),
    tr('点点'),
    tr('朵朵'),
    tr('布丁'),
    tr('奶糖'),
    tr('糯米'),
    tr('汤圆'),
    tr('年糕'),
    tr('豆包'),
    tr('桃桃'),
    tr('栗子'),
    tr('芝麻'),
    tr('花卷'),
  ];
  final _random = Random();

  void _randomName() {
    final choices = _names.where((name) => name != _text.text.trim()).toList();
    final name = choices[_random.nextInt(choices.length)];
    setState(() {
      _text.value = TextEditingValue(
        text: name,
        selection: TextSelection.collapsed(offset: name.length),
      );
    });
  }

  List<String> _presets = [];
  String? _selectedPreset;

  @override
  void initState() {
    super.initState();
    _avatar = widget.botAvatar;
    if (_avatar != null) {
      _mediaType = lookupMimeType('avatar', headerBytes: _avatar!);
    }
    _loadPresets();
  }

  Future<void> _loadPresets() async {
    final manifest = await AssetManifest.loadFromAssetBundle(rootBundle);
    final paths =
        manifest
            .listAssets()
            .where(
              (path) =>
                  path.startsWith('assets/avatars/') && path.endsWith('.png'),
            )
            .toList()
          ..sort();
    if (!mounted) return;
    setState(() {
      _presets = paths;
      if (paths.isNotEmpty) {
        _selectedPreset = paths[_random.nextInt(paths.length)];
      }
    });
  }

  void _selectPreset(String path) {
    setState(() {
      _selectedPreset = path;
      _avatar = null;
      _mediaType = null;
    });
  }

  void _randomAvatar() {
    final choices = _presets
        .where((path) => path != _selectedPreset || _avatar != null)
        .toList();
    if (choices.isNotEmpty) {
      _selectPreset(choices[_random.nextInt(choices.length)]);
    }
  }

  Uint8List? _avatar;
  String? _mediaType;
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _pickAvatar() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final file = await ImagePicker().pickImage(
        source: ImageSource.gallery,
        maxWidth: 1024,
        maxHeight: 1024,
        imageQuality: 85,
      );
      if (file == null) return;
      final bytes = await file.readAsBytes();
      final type = lookupMimeType(file.path, headerBytes: bytes);
      if (!mounted) return;
      if (bytes.length > 2 * 1024 * 1024 ||
          ![
            'image/png',
            'image/jpeg',
            'image/webp',
            'image/gif',
          ].contains(type)) {
        setState(() => _error = tr('请选择 2 MB 以内的 PNG、JPEG、WebP 或 GIF 图片'));
        return;
      }
      setState(() {
        _avatar = bytes;
        _mediaType = type;
      });
    } catch (_) {
      if (mounted) setState(() => _error = tr('图片读取失败，请重试'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _continue() async {
    FocusScope.of(context).unfocus();
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      var avatar = _avatar;
      var mediaType = _mediaType;
      if (avatar == null && _selectedPreset != null) {
        final data = await rootBundle.load(_selectedPreset!);
        avatar = data.buffer.asUint8List(
          data.offsetInBytes,
          data.lengthInBytes,
        );
        mediaType = 'image/png';
      }
      await widget.onContinue(_text.text.trim(), avatar, mediaType);
    } catch (_) {
      if (mounted) setState(() => _error = tr('保存失败，请重试'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = SettingsStyle.of(context);
    final c = ChatPalette.of(context);
    final disabled = _busy || widget.loading;
    Widget avatar(double size) => ClipOval(
      child: _avatar != null
          ? Image.memory(_avatar!, width: size, height: size, fit: BoxFit.cover)
          : _selectedPreset != null
          ? Image.asset(
              _selectedPreset!,
              width: size,
              height: size,
              fit: BoxFit.cover,
            )
          : DefaultAvatar(size: size),
    );
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && !_busy) widget.onBack();
      },
      child: SettingsSubpage(
        title: tr('认识你的助理'),
        onBack: _busy ? () {} : widget.onBack,
        body: SafeArea(
          top: false,
          child: Column(
            children: [
              if (widget.preparationHeader != null) widget.preparationHeader!,
              Expanded(
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(28, 36, 28, 24),
                  children: [
                    ...[
                      Text(
                        tr('让我们正式认识一下'),
                        textAlign: TextAlign.center,
                        style: s.largeTitle.copyWith(fontSize: 26, height: 1.4),
                      ),
                      const SizedBox(height: 10),
                      Text(
                        tr('选个模样，起个名字。'),
                        textAlign: TextAlign.center,
                        style: s.rowValue,
                      ),
                      const SizedBox(height: 32),
                    ],
                    ...[
                      Center(
                        child: Semantics(
                          label: tr('当前助理头像'),
                          child: avatar(164),
                        ),
                      ),
                      const SizedBox(height: 24),
                      SizedBox(
                        height: 64,
                        child: Center(
                          child: ListView.separated(
                            shrinkWrap: true,
                            scrollDirection: Axis.horizontal,
                            itemCount: _presets.length,
                            separatorBuilder: (_, _) =>
                                const SizedBox(width: 10),
                            itemBuilder: (_, index) {
                              final path = _presets[index];
                              final selected =
                                  _avatar == null && path == _selectedPreset;
                              return Semantics(
                                button: true,
                                selected: selected,
                                label: tr("预设头像 {arg0}", [index + 1]),
                                child: GestureDetector(
                                  onTap: disabled
                                      ? null
                                      : () => _selectPreset(path),
                                  child: AnimatedContainer(
                                    duration: const Duration(milliseconds: 180),
                                    width: 60,
                                    padding: const EdgeInsets.all(3),
                                    decoration: BoxDecoration(
                                      shape: BoxShape.circle,
                                      border: Border.all(
                                        color: selected ? c.accent : s.divider,
                                        width: selected ? 2 : 1,
                                      ),
                                    ),
                                    child: ClipOval(
                                      child: Image.asset(
                                        path,
                                        fit: BoxFit.cover,
                                      ),
                                    ),
                                  ),
                                ),
                              );
                            },
                          ),
                        ),
                      ),
                      const SizedBox(height: 12),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          TextButton.icon(
                            onPressed: disabled || _presets.isEmpty
                                ? null
                                : _randomAvatar,
                            icon: PhosphorIcon(
                              'dice-five',
                              size: 18,
                              color: s.secondary,
                            ),
                            label: Text(tr('换一个'), style: s.caption),
                          ),
                          const SizedBox(width: 16),
                          TextButton.icon(
                            onPressed: disabled ? null : _pickAvatar,
                            icon: PhosphorIcon(
                              'images',
                              size: 18,
                              color: s.secondary,
                            ),
                            label: Text(tr('上传图片'), style: s.caption),
                          ),
                        ],
                      ),
                      const SizedBox(height: 32),
                    ],
                    ...[
                      Text(tr('助理的名字'), style: s.groupLabel),
                      const SizedBox(height: 6),
                    ],
                    TextField(
                      controller: _text,
                      textAlign: TextAlign.start,
                      enabled: !disabled,
                      maxLength: 64,
                      textInputAction: TextInputAction.done,
                      onChanged: (_) => setState(() {}),
                      onSubmitted: (_) {
                        if (!disabled && _text.text.trim().isNotEmpty) {
                          _continue();
                        }
                      },
                      style: s.rowLabel.copyWith(
                        fontSize: 23,
                        fontWeight: FontWeight.w500,
                      ),
                      decoration: InputDecoration(
                        hintText: tr('给我起个名字吧'),
                        hintStyle: s.rowValue.copyWith(fontSize: 21),
                        counterText: '',
                        suffixIcon: IconButton(
                          tooltip: tr('随机取名'),
                          onPressed: disabled ? null : _randomName,
                          icon: PhosphorIcon(
                            'dice-five',
                            size: 24,
                            color: s.secondary,
                          ),
                        ),
                        contentPadding: const EdgeInsets.symmetric(
                          vertical: 16,
                        ),
                        enabledBorder: UnderlineInputBorder(
                          borderSide: BorderSide(color: s.divider),
                        ),
                        focusedBorder: UnderlineInputBorder(
                          borderSide: BorderSide(color: c.accent),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              if (_error != null)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 28),
                  child: Text(
                    _error!,
                    style: s.caption.copyWith(color: s.danger),
                  ),
                ),
              Padding(
                padding: const EdgeInsets.fromLTRB(28, 16, 28, 36),
                child: SizedBox(
                  width: double.infinity,
                  height: 54,
                  child: FilledButton(
                    onPressed: disabled || _text.text.trim().isEmpty
                        ? null
                        : _continue,
                    style: FilledButton.styleFrom(
                      backgroundColor: c.accent,
                      foregroundColor: c.onAccent,
                      disabledBackgroundColor: c.active,
                      disabledForegroundColor: s.secondary,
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
                    child: Text(_busy ? tr('正在保存…') : tr('继续')),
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
