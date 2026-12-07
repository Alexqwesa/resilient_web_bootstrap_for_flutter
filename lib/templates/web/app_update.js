/*__RESILIENT_BROWSER_STATE__*/
const LATEST_MANIFEST_URL = `${window.__resilientAppBase || "/"}latest.json`;
const LATEST_MANIFEST_NAME = "latest.json";
const STATUS_URL = `${window.__resilientAppBase || "/"}status.json`;
const LAST_GOOD_MANIFEST_KEY = "flutter.lastGoodManifest";
const NEXT_MANIFEST_KEY = "flutter.nextManifest";

function inferAppUpdateScriptSrc() {
  if (document.currentScript && document.currentScript.src) {
    return document.currentScript.src;
  }

  const scripts = document.getElementsByTagName("script");
  for (let i = scripts.length - 1; i >= 0; i -= 1) {
    const src = scripts[i] && scripts[i].src;
    if (src && /\/app_update\.js(?:\?|$)/.test(src)) {
      return src;
    }
  }

  return "";
}

function resolveSiblingAssetUrl(fileName) {
  const scriptSrc = inferAppUpdateScriptSrc();
  if (scriptSrc) {
    try {
      return new URL(fileName, scriptSrc).href;
    } catch (_) {
      // Fall back below.
    }
  }

  return `/${fileName}`;
}

const APP_UPDATE_BOOT_DOWNLOAD_HELPERS_URL = resolveSiblingAssetUrl("boot_download_helpers.js");

const loaderState = createBrowserState(
  window.__resilientAppBase || "/",
  window.__resilientVersionRoot || new URL("../", new URL(APP_UPDATE_BOOT_DOWNLOAD_HELPERS_URL, location.href)).pathname,
);

const fetchSharedAsset = window.fetch.bind(window);
let appUpdateBootDownloadHelpersPromise = null;

function ensureUpdateDownloadHelpers() {
  if (window.BootDownloadHelpers) {
    return Promise.resolve(window.BootDownloadHelpers);
  }

  if (!appUpdateBootDownloadHelpersPromise) {
    appUpdateBootDownloadHelpersPromise = loadScript(APP_UPDATE_BOOT_DOWNLOAD_HELPERS_URL).then(() => {
      if (!window.BootDownloadHelpers) {
        throw new Error(`Cannot load ${APP_UPDATE_BOOT_DOWNLOAD_HELPERS_URL}`);
      }

      return window.BootDownloadHelpers;
    });
  }

  return appUpdateBootDownloadHelpersPromise;
}

function ensureUpdateBar() {
  let bar = document.getElementById("background-update-bar");

  if (!bar) {
    const style = document.createElement("style");
    style.textContent = `
      #background-update-bar {
        display: none;
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 100000;
        box-sizing: border-box;
        padding: 4px 8px;
        font-family: system-ui, sans-serif;
        font-size: 11px;
        color: #ffffff;
        background: #222222;
      }
      html.background-update-visible,
      body.background-update-visible {
        height: calc(100% - var(--background-update-bar-height, 0px)) !important;
      }
      body.background-update-visible {
        overflow: hidden;
      }
      #background-update-bar.visible { display: block; }
      #background-update-bar.done { background: #14532d; }
      #background-update-bar.error { background: #7f1d1d; }
      #background-update-bar.notice { background: #1e3a5f; }
      #background-update-bar.notice #background-update-percent,
      #background-update-bar.notice #background-update-progress,
      #background-update-bar.notice #background-update-button {
        display: none;
      }
      #background-update-bar.notice #background-update-text {
        white-space: normal;
      }
      #background-update-top-row {
        display: flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 2px;
      }
      #background-update-text {
        flex: 1 1 auto;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
      }
      #background-update-percent {
        flex: 0 0 auto;
        min-width: 42px;
        text-align: right;
      }
      #background-update-button,
      #background-update-hide-button {
        flex: 0 0 auto;
        border: 1px solid rgba(255, 255, 255, 0.35);
        border-radius: 6px;
        padding: 3px 10px;
        color: white;
        background: transparent;
        font: inherit;
        cursor: pointer;
      }
      #background-update-hide-button {
        display: none;
        width: 28px;
        padding-left: 0;
        padding-right: 0;
      }
      #background-update-hide-button.visible {
        display: inline-block;
      }
      #background-update-progress {
        display: block;
        width: 100%;
        height: 8px;
      }
    `;
    document.head.appendChild(style);

    bar = document.createElement("div");
    bar.id = "background-update-bar";
    bar.innerHTML = `
      <div id="background-update-top-row">
        <div id="background-update-text">New version is loading in background...</div>
        <div id="background-update-percent">0%</div>
        <button id="background-update-button" type="button">Pause</button>
        <button id="background-update-hide-button" type="button" title="Hide update bar">↓</button>
      </div>
      <progress id="background-update-progress" value="0" max="100"></progress>
    `;
    document.body.appendChild(bar);
  }
}

ensureUpdateBar();

const updateBar = document.getElementById("background-update-bar");
const updateText = document.getElementById("background-update-text");
const updatePercent = document.getElementById("background-update-percent");
const updateButton = document.getElementById("background-update-button");
const updateHideButton = document.getElementById("background-update-hide-button");
const updateProgress = document.getElementById("background-update-progress");

let noticeActive = false;

function exitNoticeMode() {
  if (!noticeActive) {
    return;
  }
  noticeActive = false;
  updateBar.classList.remove("notice");
}

function showStatusNotice(message) {
  const text = typeof message === "string" ? message.trim() : "";
  if (!text) {
    return;
  }
  if (
    activeDownloader &&
    (activeDownloader.running || activeDownloader.done || activeDownloader.failed)
  ) {
    return;
  }

  noticeActive = true;
  updateBar.classList.add("visible");
  updateBar.classList.add("notice");
  updateBar.classList.remove("done");
  updateBar.classList.remove("error");
  updateText.textContent = text;
  updateHideButton.classList.add("visible");
  reserveUpdateBarSpace();
}

async function fetchStatusAfterMessage() {
  try {
    const data = await fetchBootstrapJson(STATUS_URL, {optional: true});
    return data && typeof data.after === "string" ? data.after.trim() : "";
  } catch (error) {
    console.warn("status.json after-message unavailable", error);
    return "";
  }
}

async function maybeShowAfterStatusNotice() {
  const cached = window.__resilientBootStatus;
  const cachedAfter =
    cached && typeof cached.after === "string" ? cached.after.trim() : "";
  if (cachedAfter) {
    showStatusNotice(cachedAfter);
  }

  const freshAfter = await fetchStatusAfterMessage();
  if (freshAfter) {
    if (cached) {
      cached.after = freshAfter;
    } else {
      window.__resilientBootStatus = { loading: "", hold: "", after: freshAfter };
    }
    showStatusNotice(freshAfter);
  }
}

function reserveUpdateBarSpace() {
  const height = updateBar.offsetHeight;

  document.documentElement.style.setProperty(
    "--background-update-bar-height",
    `${height}px`,
  );
  document.documentElement.classList.add("background-update-visible");
  document.body.classList.add("background-update-visible");

  window.dispatchEvent(new Event("resize"));
}

function releaseUpdateBarSpace() {
  updateBar.classList.remove("visible");
  document.documentElement.classList.remove("background-update-visible");
  document.body.classList.remove("background-update-visible");
  document.documentElement.style.removeProperty("--background-update-bar-height");

  window.dispatchEvent(new Event("resize"));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const FILE_READ_IDLE_MS = 25_000;
const FILE_RETRY_DELAY_MS = 2_000;
const FILE_MAX_ATTEMPTS = 200;


function waitForWindowLoad() {
  if (document.readyState === "complete") return Promise.resolve();
  return new Promise(resolve => {
    window.addEventListener("load", resolve, { once: true });
  });
}

function waitForFlutterRunning() {
  return new Promise(resolve => {
    window.addEventListener("flutter-first-frame", resolve, { once: true });
  });
}

function readLastGoodManifest() {
  return loaderState.readManifest(LAST_GOOD_MANIFEST_KEY);
}

function readNextManifest() {
  return loaderState.readManifest(NEXT_MANIFEST_KEY);
}

function saveManifestToStorage(key, manifest) {
  localStorage.setItem(loaderState.key(key), JSON.stringify(manifest));
}

function saveLastGoodManifest(manifest) {
  saveManifestToStorage(LAST_GOOD_MANIFEST_KEY, manifest);
}

function saveNextManifest(manifest) {
  saveManifestToStorage(NEXT_MANIFEST_KEY, manifest);
}

function removeNextManifest() {
  loaderState.removeManifest(NEXT_MANIFEST_KEY);
}

function getBootstrapDownloadFile(manifest) {
  if (!manifest || !Array.isArray(manifest.files)) {
    return null;
  }

  const bootstrapFile = manifest.files.find(file => file && file.path === "flutter_bootstrap.js");
  if (!bootstrapFile || !bootstrapFile.gzPath || !bootstrapFile.gzSize) {
    return null;
  }

  return bootstrapFile;
}

async function isManifestBootReady(helpers, manifest) {
  const files = normalizeManifestFiles(manifest);
  if (!hasBootEntrypoints(manifest, files) ||
      typeof helpers.isPersistentBootDownloadReady !== "function") return false;
  for (const file of files) {
    if (!file.shared && (!file.gzPath || !file.gzSize)) return false;
    const url = manifest.base + getTransferPath(file);
    if (!await helpers.isPersistentBootDownloadReady(url, {
      label: getTransferPath(file),
      totalBytesHint: getTransferSize(file),
      expectedSha256: getTransferSha256(file),
    })) return false;
  }
  return true;
}

function isSameManifestVersion(left, right) {
  return !!left && !!right && String(left.version || '') === String(right.version || '');
}

// Each release carries its own delay; older manifests fall back to 5 seconds.
function updateCheckDelayMs(manifest) {
  const seconds = Number(manifest && manifest.updateCheckDelaySeconds);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 5000;
}

function isHardUpdate(manifest) {
  return !!(manifest && manifest.hardUpdate === true);
}

// Shared locks live as long as the booting tab or background transfer.
// A collector takes an exclusive lock before inspecting or deleting a bucket.
const releaseCachePrefix = loaderState.cachePrefix + "release-";
const retentionMarker = new URL("/__resilient_cache_retention__", location.origin).href;
const partialGraceMs = 7 * 24 * 60 * 60 * 1000;

async function holdReleaseCache(version) {
  const name = releaseCachePrefix + version;
  try {
    if (isVersionPinned() || !window.caches || !navigator.locks) return;
    return await new Promise((acquired, failed) => {
      navigator.locks.request(name, {mode: "shared"}, async () => {
        // Resuming an abandoned transfer starts a fresh grace period on abandonment.
        try {
          const cache = await caches.open(name);
          await cache.delete(retentionMarker);
        } catch (error) {
          console.warn("Could not reset release cache age", error);
        }
        // A download calls release() when done. A running tab holds this until teardown.
        return new Promise(release => acquired(release));
      }).catch(failed);
    });
  } catch (error) {
    console.warn("Release cache coordination unavailable", error);
  }
}

async function pruneReleaseCaches(runningVersion) {
  for (const name of await caches.keys()) {
    if (!name.startsWith(releaseCachePrefix)) continue;
    const version = name.slice(releaseCachePrefix.length);
    if (version === runningVersion) continue;
    await navigator.locks.request(name, {ifAvailable: true}, async lock => {
      if (!lock || version === readLastGoodManifest()?.version ||
          version === readNextManifest()?.version || !await caches.has(name)) return;
      const cache = await caches.open(name);
      const marker = await cache.match(retentionMarker);
      const value = marker && await marker.text();
      const since = Number(value);
      if (value === "booted") {
        const requests = await cache.keys();
        const hasPartial = requests.some(request => new URL(request.url).searchParams.get("_bootPartial") === "1");
        if (!hasPartial) {
          await caches.delete(name);
          return;
        }
      }
      if (since > 0 && Date.now() - since >= partialGraceMs) {
        await caches.delete(name);
      } else if (!(since > 0) || since > Date.now()) {
        // Includes partial caches created before retention metadata existed.
        await cache.put(retentionMarker, new Response(String(Date.now())));
      }
    }).catch(error => console.warn("Could not prune release cache", name, error));
  }
}

async function startCacheCleanup(version) {
  try {
    const cache = await caches.open(releaseCachePrefix + version);
    await cache.put(retentionMarker, new Response("booted"));
  } catch (error) {
    // A full storage quota can prevent writing a marker while cleanup can still free space.
    console.warn("Could not mark the running release cache", error);
  }
  let pending;
  function sweep() {
    pending ??= pruneReleaseCaches(version)
      .catch(error => console.warn("Release cache cleanup failed", error))
      .finally(() => { pending = null; });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") sweep();
  });
  window.setInterval(sweep, 60 * 60 * 1000);
  sweep();
}

function isVersionPinned() {
  return window.__resilientVersionPinned === true;
}

function resolveManifestUrl() {
  if (isVersionPinned()) {
    if (typeof window.resilientAssetUrl === "function") {
      return window.resilientAssetUrl(LATEST_MANIFEST_NAME);
    }

    const assetBase = window.__resilientAssetBase || "/";
    return new URL(LATEST_MANIFEST_NAME, window.location.origin + assetBase).toString();
  }

  return LATEST_MANIFEST_URL;
}

function resolveBootManifestUrl() {
  return resolveSiblingAssetUrl(LATEST_MANIFEST_NAME);
}

async function fetchManifestUrl(manifestUrl) {
  const response = await fetch(manifestUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Cannot load ${manifestUrl}`);
  }
  return await response.json();
}

async function fetchActiveManifest() {
  return await fetchManifestUrl(resolveManifestUrl());
}

async function fetchBootManifest() {
  return await fetchManifestUrl(resolveBootManifestUrl());
}

async function fetchLatestManifest() {
  return await fetchManifestUrl(LATEST_MANIFEST_URL);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Cannot load script: ${src}`));
    document.body.appendChild(script);
  });
}

function normalizeManifestFiles(manifest) {
  const useChromiumCanvasKit = window.crossOriginIsolated === true &&
    typeof ImageDecoder !== 'undefined' && navigator.vendor === 'Google Inc.' &&
    typeof Intl.v8BreakIterator !== 'undefined' && typeof Intl.Segmenter !== 'undefined';

  const shared = (manifest.sharedBootFiles || []).map(file => ({...file, shared: true}));
  return (manifest.files || []).concat(shared)
    .map(file => {
      if (typeof file === "string") {
        return { path: file, size: 0 };
      }

      return {
        path: file.path,
        shared: file.shared === true,
        size: Number(file.size || 0),
        sha256: file.sha256 || null,
        gzPath: file.gzPath || null,
        gzSize: Number(file.gzSize || 0),
        gzSha256: file.gzSha256 || null,
      };
    })
    .filter(file => {
      // Prepare the Wasm renderer and the CanvasKit fallback in dual-target releases.
      if (/^canvaskit\/skwasm(?:_heavy)?\.(?:js|wasm)$/.test(file.path)) {
        const heavy = typeof ImageDecoder === 'undefined' || typeof Intl.v8BreakIterator === 'undefined' ||
          typeof Intl.Segmenter === 'undefined' || navigator.vendor !== 'Google Inc.';
        return file.path.includes('skwasm_heavy.') === heavy;
      }
      const isBootFile =
        file.path === "flutter_bootstrap.js" ||
        file.shared ||
        (manifest.entrypoints || []).includes(file.path) ||
        /^main\.dart\.(js|mjs)$/.test(file.path) ||
        file.path === "main_module.bootstrap.js" ||
        /^canvaskit\/(chromium\/)?canvaskit\.(js|wasm)$/.test(file.path) ||
        /^assets\/(AssetManifest(?:\.bin)?|FontManifest)\.(bin|json)$/.test(file.path);

      if (!isBootFile) {
        return false;
      }

      if (file.path.startsWith("canvaskit/chromium/")) {
        return useChromiumCanvasKit;
      }

      if (file.path.startsWith("canvaskit/")) {
        return !useChromiumCanvasKit;
      }

      return true;
    });
}

function getTransferPath(file) {
  if (file.shared) return file.path;
  if (!file.gzPath) {
    throw new Error(`Missing gzip file for ${file.path}. Rebuild latest.json with gzPath/gzSize.`);
  }
  return file.gzPath;
}

function hasBootEntrypoints(manifest, files) {
  const paths = new Set(files.map(file => file.path));
  const entrypoints = manifest.entrypoints || [...paths].filter(path => /^main.*\.(?:js|mjs|wasm)$/.test(path));
  return paths.has("flutter_bootstrap.js") && entrypoints.length > 0 && entrypoints.every(path => paths.has(path));
}

function getTransferSize(file) {
  if (file.shared) {
    if (file.size > 0 && /^[0-9a-f]{64}$/.test(file.sha256)) return file.size;
    throw new Error('Invalid shared boot manifest: ' + file.path);
  }
  if (!file.gzPath || file.gzSize <= 0) {
    throw new Error(`Missing gzip size for ${file.path}. Rebuild latest.json with gzPath/gzSize.`);
  }
  return file.gzSize;
}

function getTransferSha256(file) {
  return file && file.gzPath
    ? (file.gzSha256 || file.gzHash || null)
    : (file && (file.sha256 || file.hash || null));
}

class BackgroundVersionDownloader {
  constructor(manifest) {
    this.manifest = manifest;
    this.files = normalizeManifestFiles(manifest);
    this.totalBytes = this.files.reduce((sum, file) => sum + getTransferSize(file), 0);
    this.fileIndex = 0;
    this.completedBytes = 0;
    this.currentFileLoadedBytes = 0;
    /** Never decreases for this download session — avoids % dipping on pause/resume / abort. */
    this.peakUiPercent = 0;
    this.running = false;
    this.paused = false;
    this.done = false;
    this.failed = false;
    this.abortController = null;
    this.resumeResolver = null;
  }

  updatePeakPercentUi() {
    const raw = this.getPercent();
    this.peakUiPercent = Math.max(this.peakUiPercent, raw);
    updateProgress.value = this.peakUiPercent;
    updatePercent.textContent = `${this.peakUiPercent}%`;
  }

  handleRunCatch(error) {
    this.running = false;

    if (this.paused) {
      this.renderPaused();
      return;
    }

    console.error("Background update failed:", error);
    this.renderError(error);
  }

  start() {
    if (this.running || this.done) return;
    this.running = true;
    this.failed = false;
    this.renderDownloading();

    this.run().catch(error => this.handleRunCatch(error));
  }

  retryAfterError() {
    if (!this.failed || this.done || this.running) return;
    this.failed = false;
    this.paused = false;
    this.running = true;
    updateBar.classList.remove("error");
    this.renderDownloading();
    this.run().catch(error => this.handleRunCatch(error));
  }

  pause() {
    if (this.done || !this.running) return;
    this.paused = true;
    if (this.abortController) this.abortController.abort();
    this.renderPaused();
  }

  resume() {
    if (this.done || !this.paused) return;
    this.paused = false;

    if (this.resumeResolver) {
      this.resumeResolver();
      this.resumeResolver = null;
    }

    this.renderDownloading();
    if (!this.running) this.start();
  }

  async waitIfPaused() {
    while (this.paused) {
      await new Promise(resolve => {
        this.resumeResolver = resolve;
      });
    }
  }

  getPercent() {
    if (this.files.length === 0) return 100;

    if (this.totalBytes <= 0) {
      return Math.round((this.fileIndex / this.files.length) * 100);
    }

    const loaded = this.completedBytes + this.currentFileLoadedBytes;
    return Math.round(Math.max(0, Math.min(100, loaded / this.totalBytes * 100)));
  }

  setVisible() {
    exitNoticeMode();
    updateBar.classList.add("visible");
    reserveUpdateBarSpace();
  }

  renderDownloading() {
    this.setVisible();
    updateBar.classList.remove("done");
    updateBar.classList.remove("error");
    updateBar.classList.remove("notice");

    const file = this.files[this.fileIndex];
    updateText.textContent = file
      ? `New version is loading in background: ${getTransferPath(file)}`
      : "New version is loading in background...";

    updateButton.disabled = false;
    updateButton.textContent = "Pause";
    updateHideButton.classList.remove("visible");

    this.updatePeakPercentUi();
  }

  renderPaused() {
    this.setVisible();
    updateBar.classList.remove("done");
    updateBar.classList.remove("error");
    updateButton.disabled = false;
    updateButton.textContent = "Resume";
    updateHideButton.classList.remove("visible");

    const file = this.files[this.fileIndex];
    const percent = this.peakUiPercent;
    updateText.textContent = file
      ? `Background update paused: ${getTransferPath(file)} (${percent}%)`
      : "Background update paused.";
    updateProgress.value = percent;
    updatePercent.textContent = `${percent}%`;
  }

  renderDone() {
    this.setVisible();
    updateBar.classList.add("done");
    updateBar.classList.remove("error");
    updateText.textContent = "New version is ready. Save your work or reload now.";
    updateButton.disabled = false;
    updateButton.textContent = "Reload now";
    updateHideButton.classList.add("visible");
    this.peakUiPercent = 100;
    updateProgress.value = 100;
    updatePercent.textContent = "100%";
  }

  renderError(error) {
    this.failed = true;
    this.setVisible();
    updateBar.classList.remove("done");
    updateBar.classList.add("error");
    updateText.textContent = `Background update failed: ${String(error.message || error)}`;
    updateButton.disabled = false;
    updateButton.textContent = "Resume";
    updateHideButton.classList.add("visible");
    updateProgress.value = this.peakUiPercent;
    updatePercent.textContent = `${this.peakUiPercent}%`;
  }

  async run() {
    const release = await holdReleaseCache(this.manifest.version);
    try {
      await this.downloadRelease();
    } finally {
      release?.();
    }
  }

  async downloadRelease() {
    while (this.fileIndex < this.files.length) {
      await this.waitIfPaused();

      const file = this.files[this.fileIndex];
      this.renderDownloading();

      try {
        const actualSize = await this.downloadFile(file);
        this.completedBytes += getTransferSize(file) || actualSize;
        this.currentFileLoadedBytes = 0;
        this.fileIndex += 1;
        this.renderDownloading();
        await delay(150);
      } catch (error) {
        if (this.paused || error.name === "AbortError") {
          // Keep partial progress so pause UI doesn't dip to a lower percent.
          this.renderPaused();
          await this.waitIfPaused();
          continue;
        }

        // downloadFile() owns transient retry/progress for the current file.
        // Do not reset progress here.
        throw error;
      }
    }

    if (!hasBootEntrypoints(this.manifest, this.files)) {
      throw new Error('Downloaded version lacks a required boot entrypoint');
    }

    const latest = await fetchLatestManifest();
    if (!isSameManifestVersion(this.manifest, latest)) {
      console.warn("Downloaded next manifest is stale; dismissing it and restarting with latest manifest:", {
        downloaded: this.manifest.version,
        latest: latest.version,
      });
      removeNextManifest();
      if (!this.paused) {
        this.running = false;
        this.failed = false;
        this.done = false;
        activeDownloader = new BackgroundVersionDownloader(latest);
        activeDownloader.start();
      }
      return;
    }

    // A downloaded release becomes last-good only after its first frame.
    saveNextManifest(this.manifest);
    this.done = true;
    this.running = false;
    this.renderDone();
  }

  async downloadFile(file) {
    const transferPath = getTransferPath(file);
    const transferSize = getTransferSize(file);
    const url = (file.shared ? this.manifest.assetBase : this.manifest.base) + transferPath;
    const helpers = await ensureUpdateDownloadHelpers();
    const initialBytesLoaded = Number.isFinite(this.currentFileLoadedBytes) && this.currentFileLoadedBytes > 0
      ? this.currentFileLoadedBytes
      : 0;
    const expectedSha256 = getTransferSha256(file);
    let bestLoadedThisFile = initialBytesLoaded;

    this.abortController = new AbortController();

    try {
      const result = await helpers.downloadResumableBytes(
        url,
        {
          cache: "force-cache",
          priority: "low",
          signal: this.abortController.signal,
        },
        {
          label: transferPath,
          collectBytes: file.shared,
          cacheKey: this.manifest.base + transferPath,
          fetch: file.shared ? fetchSharedAsset : undefined,
          totalBytesHint: transferSize,
          // Hash validation requires the real previous bytes, not just the UI
          // progress counter. When a partial cache exists the helper resumes
          // from it; otherwise it must restart from byte 0.
          initialBytesLoaded: expectedSha256 ? 0 : initialBytesLoaded,
          idleMs: FILE_READ_IDLE_MS,
          maxAttempts: FILE_MAX_ATTEMPTS,
          retryDelayMs: FILE_RETRY_DELAY_MS,
          maxRetryDelayMs: 5_000,
          abortSignal: this.abortController.signal,
          expectedSha256: expectedSha256,
          onProgress: (loadedBytes) => {
            bestLoadedThisFile = Math.max(bestLoadedThisFile, loadedBytes);
            this.currentFileLoadedBytes = bestLoadedThisFile;
            this.renderDownloading();
          },
        },
      );

      this.currentFileLoadedBytes = bestLoadedThisFile;
      this.renderDownloading();

      return result.totalBytes || transferSize;
    } finally {
      this.abortController = null;
    }
  }

}

let activeDownloader = null;

updateButton.addEventListener("click", () => {
  if (noticeActive || !activeDownloader) return;

  if (activeDownloader.done) {
    location.reload();
    return;
  }

  if (activeDownloader.failed) {
    activeDownloader.retryAfterError();
    return;
  }

  if (activeDownloader.paused) {
    activeDownloader.resume();
  } else {
    activeDownloader.pause();
  }
});

updateHideButton.addEventListener("click", () => {
  exitNoticeMode();
  releaseUpdateBarSpace();
});

async function bootFlutter(manifest) {
  window.__FLUTTER_MANIFEST__ = manifest;
  window.__FLUTTER_BUILD__ = manifest.version;
  const helpers = await ensureUpdateDownloadHelpers();
  const bootstrapFile = getBootstrapDownloadFile(manifest);

  if (!bootstrapFile || !bootstrapFile.gzPath || !bootstrapFile.gzSize) {
    await loadScript(`${manifest.base}${window.__resilientBootstrapScript || "flutter_bootstrap.js"}`);
    return;
  }

  const download = await helpers.downloadAndGunzipBootResource(
    `${manifest.base}${bootstrapFile.gzPath}`,
    {
      cache: "force-cache",
      priority: "high",
    },
    {
      label: "flutter_bootstrap.js",
      collectBytes: true,
      totalBytesHint: bootstrapFile.gzSize,
      idleMs: FILE_READ_IDLE_MS,
      maxAttempts: FILE_MAX_ATTEMPTS,
      retryDelayMs: FILE_RETRY_DELAY_MS,
      maxRetryDelayMs: 5_000,
      expectedSha256: getTransferSha256(bootstrapFile),
      decodedUrl: `${manifest.base}${bootstrapFile.path}`,
      decodedSize: bootstrapFile.size,
      decodedSha256: bootstrapFile.sha256 || bootstrapFile.hash || null,
      decodedContentType: "application/javascript",
      strictRangeResume: false,
    },
  );

  const body = download.bytes.buffer.slice(
    download.bytes.byteOffset,
    download.bytes.byteOffset + download.bytes.byteLength,
  );
  const blobUrl = URL.createObjectURL(
    new Blob([body], { type: "application/javascript" }),
  );

  try {
    await loadScript(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

async function scheduleBackgroundUpdateCheck(runningManifest) {
  await Promise.all([
    waitForFlutterRunning(),
    waitForWindowLoad(),
  ]);

  try {
    await maybeShowAfterStatusNotice();
  } catch (error) {
    console.warn("status.json after-message failed:", error);
  }

  if (isVersionPinned()) {
    return;
  }

  await delay(updateCheckDelayMs(runningManifest));

  const latest = await fetchLatestManifest();
  if (latest.version === runningManifest.version) return;

  if (isHardUpdate(latest)) {
    removeNextManifest();
    reloadForVersion(latest.version);
    return;
  }

  activeDownloader = new BackgroundVersionDownloader(latest);
  activeDownloader.start();
}

const recoveryKey = loaderState.key('flutter.recoveryVersion');
function reloadForVersion(version) {
  try {
    if (sessionStorage.getItem(recoveryKey) === version) return false;
    sessionStorage.setItem(recoveryKey, version);
  } catch (_) { return false; }
  location.reload();
  return true;
}

async function main() {
  let bootManifest;
  try { bootManifest = await fetchBootManifest(); }
  catch (error) {
    bootManifest = isVersionPinned() ? null : readLastGoodManifest();
    if (!bootManifest) {
      if (isVersionPinned()) throw error;
      bootManifest = await fetchLatestManifest();
    }
  }
  let manifestToRun = bootManifest;

  if (isVersionPinned()) {
    console.info("Version-pinned boot manifest selected:", {
      pinned: bootManifest.version,
      base: bootManifest.base,
    });
  } else {
    let nextManifest = readNextManifest();
    const savedManifest = readLastGoodManifest();
    let latest = bootManifest;

    try {
      latest = await fetchLatestManifest();
    } catch (error) {
      console.warn("Root latest.json is unavailable; booting embedded version manifest.", error);
    }

    if (isHardUpdate(latest)) {
      manifestToRun = latest;
      console.info("Hard update requested; selecting published release.", {
        latest: latest.version,
        lastGood: savedManifest && savedManifest.version,
        next: nextManifest && nextManifest.version,
      });
      removeNextManifest();
      nextManifest = null;
    } else {
      const helpers = await ensureUpdateDownloadHelpers();
      manifestToRun = savedManifest || bootManifest;

      if (nextManifest) {
        if (!isSameManifestVersion(nextManifest, latest)) {
          console.warn("Saved next manifest does not match latest.json; dismissing it:", {
            next: nextManifest.version,
            latest: latest.version,
          });
          removeNextManifest();
          nextManifest = null;
        } else if (await isManifestBootReady(helpers, nextManifest)) {
          manifestToRun = nextManifest;
        } else {
          console.warn("Saved next manifest is not boot-ready yet; keeping lastGoodManifest as default.");
        }
      }
    }

    // Recovery is bounded to one reload per published version. Network errors
    // never discard a saved/offline release.
    try {
      if (sessionStorage.getItem(recoveryKey) === latest.version) manifestToRun = latest;
    } catch (_) {}
    window.__resilientHandleBootError = async error => {
      const status = error && (error.status || (error.httpResponse && error.httpResponse.status));
      try {
        // Dynamic import failures omit the HTTP status. Confirm that this release
        // is gone before acting on an opaque browser error.
        if (status !== 404 && status !== 410) {
          if (status) return false;
          const probe = await fetch(manifestToRun.base + 'latest.json', {cache: 'no-store'});
          if (probe.status !== 404 && probe.status !== 410) return false;
        }
        const current = await fetchLatestManifest();
        return current.version !== manifestToRun.version && reloadForVersion(current.version);
      } catch (_) { return false; }
    };
    const handleRejection = event => window.__resilientHandleBootError(event.reason);
    window.addEventListener('unhandledrejection', handleRejection);
    window.addEventListener("flutter-first-frame", () => {
      window.removeEventListener('unhandledrejection', handleRejection);
      try {
        if (sessionStorage.getItem(recoveryKey) === manifestToRun.version) sessionStorage.removeItem(recoveryKey);
      } catch (_) {}
      saveLastGoodManifest(manifestToRun);
      const activeNextManifest = readNextManifest();
      if (activeNextManifest && manifestToRun.version === activeNextManifest.version) {
        removeNextManifest();
      }
    }, { once: true });

    console.info("Boot manifest selected:", {
      latest: latest.version,
      lastGood: savedManifest && savedManifest.version,
      next: nextManifest && nextManifest.version,
      run: manifestToRun && manifestToRun.version,
    });
  }

  const release = await holdReleaseCache(manifestToRun.version);
  if (release) {
    window.addEventListener("flutter-first-frame", () => {
      startCacheCleanup(manifestToRun.version).catch(error => console.warn("Release cache cleanup unavailable", error));
    }, {once: true});
  }
  try {
    await bootFlutter(manifestToRun);
  } catch (error) {
    release?.();
    if (window.__resilientHandleBootError && await window.__resilientHandleBootError(error)) return;
    throw error;
  }

  scheduleBackgroundUpdateCheck(manifestToRun).catch(error => {
    console.error("Background update check failed:", error);
  });
}

main().catch(error => {
  console.error("Application bootstrap failed:", error);

  document.body.innerHTML = `
    <div style="font-family: system-ui, sans-serif; padding: 24px; color: #222;">
      <h2>Cannot load application</h2>
      <p>Please press F5. If the problem continues, contact support.</p>
      <pre>${String(error.message || error)}</pre>
    </div>
  `;
});
