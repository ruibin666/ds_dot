# Production configuration and verification

Run `node scripts/check.mjs --mobile` locally after installing Node dependencies and running `flutter pub get`. It builds the backend, runs all Vitest and Node suites, then analyzes and tests Flutter. No assertion suites are excluded to make the gate pass. CI runs the backend portion; mobile and device checks are separate release requirements.

## Android signing and data

Release builds require `DS_DOT_ANDROID_KEYSTORE`, `DS_DOT_ANDROID_STORE_PASSWORD`, `DS_DOT_ANDROID_KEY_ALIAS`, and `DS_DOT_ANDROID_KEY_PASSWORD`. Supply them from local protected storage or CI secrets, never committed files. Debug builds remain available without these settings.

`attach-apk` defaults to app-release.apk and requires `DS_DOT_ANDROID_CERT_SHA256`. Both attach and publish verify the APK with apksigner and reject debug APKs, debug certificates and unexpected certificate fingerprints. The APK certificate and the runtime manifest signing key are different identities. Existing test-key installations need a deliberate migration plan before production-key installation; changing the certificate is not an ordinary in-place upgrade.

Automatic Android cloud backup and device transfer of app-private data are excluded. Reinstalling or moving devices therefore does not restore credentials or conversations automatically. Keep an explicit user-approved export/restore procedure for data that must be retained. Never copy live SQLite files independently of their WAL; stop the service or use SQLite's consistent backup facility.

Only HTTPS remote Gateway/model endpoints are accepted. Loopback HTTP is reserved for the embedded runtime and local integrations.

## Supported data and recovery

The existing database contract accepts clean v1 and legacy v27. Earlier experimental versions (including v13/v16/v19/v20/v26) are rejected without schema/data modification; there is no supported automatic migration from these versions. Keep their original data and arrange a separate export/conversion, never change user_version to bypass the check. Tests cover supported-version reopen and unsupported-version rejection independently.

Kernel/desktop trial activation uses a persistent journal. Base rootfs installation now also journals directory/version changes and recovers before inspecting installed paths. Device-level interruption testing remains required before distributing new runtime packages.

## Build inputs

`DS_DOT_ROOTFS_CHECKSUMS` must point to a reviewed upstream SHA256SUMS file, with lowercase SHA256 and basename per line. Cover the Termux deb files, Ubuntu base, Node/Python archives, and both downloaded Ubuntu package indexes. Package deb hashes are read from these verified indexes. Cached downloads are revalidated. Missing hashes stop the build; do not generate this file from unverified local cache bytes.

Docker build additionally requires `DS_DOT_NODE_ARM64_SHA256` for the pinned Node linux-arm64 archive. The mounted runtime bundle is ARM64, so the compose platform is explicitly linux/arm64. Host port 3091 is loopback-only for a TLS reverse proxy; the local discovery listener is not exposed. Initialize the account and set a password inside the persistent volume before enabling the proxy listener. Do not publish the noVNC port directly.

## Production acceptance

Before release, verify a production-signed APK, supported data upgrades, backup exclusions, device interruption recovery, refresh/reconnect, approval continuation and exactly-once side effects on actual devices. Check queue latency, SSE cost, disk growth and worker resource usage for the intended load. A clean source test run does not replace these device and deployment checks.

## Runtime health and capacity

`/health/ready` reports queue scan failure counts and last success time; it returns 503 after a failed scan or stale success. Queue failure logs are rate-limited to one per minute, with a recovery event on the next successful scan. This measures scheduler admission, not model/provider availability. Monitor these signals alongside disk space and database errors at deployment.

`DS_DOT_MAX_BACKGROUND_RUNS` caps background slots across accounts sharing the same `DSH_HOME`; per-account limits still apply. Separate installations need an external host/container resource budget. This does not impose a memory limit or guarantee queue fairness.

Internal delivery callbacks may publish a normal final answer, or explicitly call `finish_quietly` to remain silent. Proactive/scheduled checks do not publish an incidental draft; explicit notification tools remain necessary.

## Isolated Android test distribution

Set `DS_DOT_ANDROID_TEST_BUILD=1` when building an isolated test APK. Its application ID is `dev.personalagent.embedded.test` and launcher label is `ds_dot Test`; it uses a separate Android data sandbox and can coexist with the production application. Supply a dedicated test keystore through the existing `DS_DOT_ANDROID_*` signing settings. Keep this key outside the source repository and reuse it for later test updates. Build in release mode to avoid a debuggable distribution. This is not a production signing identity, and the production attach/publish command intentionally rejects this test application ID.

Use an explicitly increasing build number for test updates. Do not uninstall an existing application or clear its data as part of testing. Removing the isolated test application deletes only its own local data; uninstalling is not a rollback that preserves test data. Real-device first-install and runtime recovery checks remain separate acceptance steps.
