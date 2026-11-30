<p align="center"><a href="README.md">简体中文</a> · <b>English</b></p>

<p align="center"><img src="app/mobile/assets/identity/app-icon.png" width="64" alt="Current placeholder application icon"></p>
<h1 align="center">ds_dot</h1>
<p align="center"><strong>Turn a request into action.</strong></p>
<p align="center">Conversations, files, tasks, and local tools in one personal AI assistant.<br>Built on DSH to connect conversations on your phone with execution.</p>

<p align="center"><b>Android 8+</b> · <b>ARM64</b> · <b>Local test build</b></p>
<p align="center"><a href="#start">Get started</a> · <a href="#features">Features</a> · <a href="docs/RELEASING.md">Build from source</a> · <a href="CONTRIBUTING.md">Contribute</a></p>

<p align="center"><img src="app/mobile/assets/avatars/bird-1.png" width="112" alt="Bird avatar included in the project"><br><sub>Existing project artwork. The app icon is still the Flutter placeholder.</sub></p>

---

<a id="features"></a>
## One assistant, different kinds of work

| Conversations & files | Tasks & schedules | Local tools |
| :--- | :--- | :--- |
| Send text, images, and attachments; retain conversations and execution receipts. | Background tasks, scheduled work, approvals, and recovery after interruptions. | Embedded Linux and an optional desktop on Android, with device capabilities enabled by permission. |

The mobile client, CLI, and Gateway can share account and Bot data within one instance. Model requests go to your configured provider; a local runtime does not mean an offline model.

## A look inside

<table>
<tr>
<td align="center" width="33%"><b>Chat & execution receipts</b></td>
<td align="center" width="33%"><b>Tasks & schedules</b></td>
<td align="center" width="33%"><b>Files & local runtime</b></td>
</tr>
<tr>
<td align="center"><img src="docs/assets/screenshot-placeholder.svg" width="230" alt="Chat screenshot placeholder; real screenshot pending"></td>
<td align="center"><img src="docs/assets/screenshot-placeholder.svg" width="230" alt="Tasks and schedules screenshot placeholder; real screenshot pending"></td>
<td align="center"><img src="docs/assets/screenshot-placeholder.svg" width="230" alt="Files and runtime screenshot placeholder; real screenshot pending"></td>
</tr>
<tr>
<td align="center"><sub>A real conversation and its result</sub></td>
<td align="center"><sub>A task status or scheduled item</sub></td>
<td align="center"><sub>File processing or a local tool</sub></td>
</tr>
</table>

<p align="center"><sub>These are placeholders, not screenshots of the application or feature demonstrations.</sub></p>

<a id="start"></a>
## Get started in three steps

**01 · Install a test build**<br>
Use the ARM64 APK and SHA-256 checksum supplied with its release notes. Android 8.0 or later is required; source tags do not contain an installer.

**02 · Prepare the runtime**<br>
The first launch prepares bundled components. A test APK with the complete bundle can initialize Linux and the kernel offline. Preserve existing environments through the upgrade flow.

**03 · Connect a model and start a conversation**<br>
Configure your own model account or API key, then try a simple task. Enable device permissions only as needed.

> **Test build availability:** An APK has been built locally but has not been published to GitHub Releases, so there is no online download button yet. `ds_dot Test` has a separate package ID and can coexist with an existing installation. Real-device first launch, live sign-in/conversations, and recovery still need acceptance testing. This is not a production release.

## Data & permissions

- Model requests go to your configured provider. Credentials are configured on the device or instance, not bundled in the APK.
- Remote Gateway and model endpoints require HTTPS; HTTP is allowed for exact loopback addresses.
- In-place upgrades require the same package ID and signing identity, with an increasing build number. Android automatic backup is disabled. Uninstalling deletes private app data; do not uninstall to upgrade.

See [operations and recovery](docs/PRODUCTION.md) for configuration and health checks.

<details>
<summary><b>Developers: build, structure & documentation</b></summary>

Use the Node version in [dsh-cli/.node-version](dsh-cli/.node-version). Mobile builds also require Flutter and the Android SDK.

```sh
npm --prefix dsh-cli ci
npm --prefix dsh-cli run build
cd app/mobile
flutter pub get
flutter analyze --no-pub
```

Run `node scripts/check.mjs --mobile` from the repository root for the full source checks. APK builds also require runtime components and signing material; see [build and release](docs/RELEASING.md).

| Directory | Purpose |
| --- | --- |
| `app/mobile` | Flutter client, Android host, and iOS project |
| `core`, `runtime`, `memory`, `calendar` | Tasks, runtime, memory, and schedules |
| `gateway`, `dsh-cli` | HTTP/SSE APIs, CLI, and product plugins |
| `scripts`, `docker` | Build and deployment tools |

[CLI guide](dsh-cli/README.md) · [HTTPS proxy](gateway/caddy/README.md) · [Contributing](CONTRIBUTING.md)

The linked operational guides are currently in Chinese; the HTTPS proxy guide is in English.

</details>

## Attribution & licensing

ds_dot is an independent project built on DSH, not an official DeepSeek product. See [VERSION](VERSION) for the source baseline and [SOURCE_BASELINE.json](SOURCE_BASELINE.json) for its initial origin. Electron is not included; the iOS project does not provide the embedded Android environment.

The [DSH license](dsh-cli/LICENSE), [third-party notices](dsh-cli/THIRD_PARTY_NOTICES.md), and asset licenses are retained. No single license has been assigned to the entire repository; a component's license does not apply to the whole project.
