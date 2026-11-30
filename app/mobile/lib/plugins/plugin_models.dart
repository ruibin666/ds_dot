class PluginConfigField {
  const PluginConfigField({
    required this.key,
    required this.label,
    required this.placeholder,
    this.secret = false,
    this.section,
  });

  final String key;
  final String label;
  final String placeholder;
  final bool secret;
  final String? section;

  factory PluginConfigField.fromJson(Map<String, dynamic> json) =>
      PluginConfigField(
        key: json['key']?.toString() ?? '',
        label: json['label']?.toString() ?? '',
        placeholder: json['placeholder']?.toString() ?? '',
        secret: json['secret'] == true,
        section: json['section']?.toString(),
      );
}

class PluginItem {
  const PluginItem({
    required this.id,
    required this.name,
    required this.summary,
    required this.group,
    required this.iconKey,
    required this.authMode,
    required this.capabilities,
    required this.configFields,
    required this.source,
    required this.installed,
    required this.enabled,
    required this.configured,
    required this.config,
    this.configuredSecrets = const [],
    this.oauthLabel,
    this.helpUrl,
    this.version,
    this.authorizedAccount,
    this.updatedAt,
  });

  final List<String> configuredSecrets;
  final String id;
  final String name;
  final String summary;
  final String group;
  final String iconKey;
  final String authMode;
  final String? oauthLabel;
  final String? helpUrl;
  final List<String> capabilities;
  final List<PluginConfigField> configFields;
  final String source;
  final String? version;
  final bool installed;
  final bool enabled;
  final bool configured;
  final String? authorizedAccount;
  final Map<String, String> config;
  final String? updatedAt;

  bool get isRuntime => source == 'runtime';
  bool get supportsVerify => id == 'qq-mail' || id == 'github';
  bool get supportsOAuth => authMode == 'oauth' || authMode == 'oauth_or_token';
  bool get hasNativePage =>
      id == 'device-bridge' || id == 'phone-desktop' || id == 'xfce-desktop';

  PluginItem copyWith({
    bool? installed,
    bool? enabled,
    bool? configured,
    String? authorizedAccount,
    Map<String, String>? config,
    String? updatedAt,
  }) => PluginItem(
    configuredSecrets: configuredSecrets,
    id: id,
    name: name,
    summary: summary,
    group: group,
    iconKey: iconKey,
    authMode: authMode,
    oauthLabel: oauthLabel,
    helpUrl: helpUrl,
    capabilities: capabilities,
    configFields: configFields,
    source: source,
    version: version,
    installed: installed ?? this.installed,
    enabled: enabled ?? this.enabled,
    configured: configured ?? this.configured,
    authorizedAccount: authorizedAccount ?? this.authorizedAccount,
    config: config ?? this.config,
    updatedAt: updatedAt ?? this.updatedAt,
  );

  factory PluginItem.fromJson(Map<String, dynamic> json) {
    final rawCaps = json['capabilities'];
    final caps = rawCaps is List
        ? rawCaps.map((e) => e.toString()).toList()
        : const <String>[];
    final rawFields = json['configFields'];
    final fields = rawFields is List
        ? rawFields
              .whereType<Map>()
              .map(
                (e) => PluginConfigField.fromJson(Map<String, dynamic>.from(e)),
              )
              .toList()
        : const <PluginConfigField>[];
    final rawConfig = json['config'];
    final cfg = <String, String>{};
    if (rawConfig is Map) {
      rawConfig.forEach((k, v) {
        if (k != null && v != null) cfg[k.toString()] = v.toString();
      });
    }
    return PluginItem(
      configuredSecrets:
          (json['configuredSecrets'] as List?)
              ?.map((value) => value.toString())
              .toList() ??
          const [],
      id: json['id']?.toString() ?? '',
      name: json['name']?.toString() ?? '',
      summary: json['summary']?.toString() ?? '',
      group: json['group']?.toString() ?? '常用工具',
      iconKey: json['iconKey']?.toString() ?? '',
      authMode: json['authMode']?.toString() ?? 'none',
      oauthLabel: json['oauthLabel']?.toString(),
      helpUrl: json['helpUrl']?.toString(),
      capabilities: caps,
      configFields: fields,
      source: json['source']?.toString() ?? 'catalog',
      version: json['version']?.toString(),
      installed: json['installed'] == true,
      enabled: json['enabled'] == true,
      configured: json['configured'] == true,
      authorizedAccount: json['authorizedAccount']?.toString(),
      config: cfg,
      updatedAt: json['updated_at']?.toString(),
    );
  }
}

class PluginVerifyResult {
  const PluginVerifyResult({
    required this.ok,
    required this.message,
    this.item,
  });

  final bool ok;
  final String message;
  final PluginItem? item;
}
