## 0.1.6

- Remove the loading label and progress overlay when Flutter paints its first frame, including at pinned release URLs.
- Add a local nginx test lab with a browser example for API requests, file ranges, and interrupted boot downloads.

## 0.1.5

- Package renderer-specific boot files for Wasm and JavaScript builds. Resume
  interrupted Skwasm transfers and resolve legacy deferred imports from their
  release directory.
- Download the engine and application in parallel. Set
  `bootstrap.downloadConcurrency: 1` for sequential startup transfers. The
  default is `2`.
- Verify shared assets against full SHA-256 digests during deployment and check
  shared boot manifests before marking a background update ready.
- Preserve the last-good release across temporary failures. Recover from a
  retired release with at most one recovery reload per replacement version.
- Exclude source maps and compiler diagnostics from packaged releases.

See the [0.1.5 upgrade instructions](README.md#upgrade-to-015).

## 0.1.4

- Isolate saved releases and boot caches by app base path. Cache repair preserves
  sibling apps' data and returns to the app that requested repair.
- Verify every required boot download before promoting a background update.
  Hard updates use the latest release even when it changes during startup.
- Prune unused browser release caches after a successful first frame. Open tabs
  and active downloads retain their releases, and abandoned downloads get seven
  days to resume.
- Limit status checks to five seconds. An existing maintenance hold survives
  failed rechecks until the server clears it.
- Reject shared-asset deployments with missing asset references before switching
  the active release.

## 0.1.3

- **Requires Flutter 3.50+** for default release builds (native `--web-content-hash`);
  older SDKs need `--no-web-content-hash` (legacy, release-local assets).
- Use Flutter native content hashing with shared immutable assets and per-release dependencies.
- Stage packaging/deployment and validate dependencies before publishing root pointers.
- Recover from deleted saved releases on HTTP 404/410, preserving offline and last-good state.
- Add preview-first dependency-aware cleanup and a standalone server executable entry point.
- **Deprecated:** `package --force` no longer deletes the output folder and has no
  effect. `package` always adds the release to an existing output folder, keeping
  older releases and shared assets. Remove `--force` from your scripts.
- Add `bootstrap.updateCheckDelaySeconds` (default 5): how long an open tab waits
  after startup before checking for a new release.

## 0.1.2

- Add root `/status.json` ops messages: `loading` on the boot screen, `hold`
  to pause boot with a 20s recheck, and `after` on the bottom notice bar
  (reuses the background-update bar; a real update replaces the notice).
- Persist decoded (unzipped) boot payloads in Cache Storage after the first
  gunzip so later startups can skip decompression.

## 0.1.1

- Add `example/README.md` with the install-and-package workflow.

## 0.1.0

- Initial public release of the hardened Flutter web bootstrap CLI.
- Commands: `install`, `uninstall`, `package`, `doctor`.
- Versioned packaging under `/version/<build>/` with gzip boot files, SHA-256
  checks, resumable downloads, background sideload, and hard-update mode.
- Direct version URL support for pinned builds.
- Portable `installed.json` paths (always forward slashes).
- Docs: default nginx caching without CSP; optional CSP section for HTML docs.
- Tests: Dart CLI/e2e, Node unit tests, Chrome e2e (stub + real Flutter).
