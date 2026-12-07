import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { startMutableStaticServer } from './static_server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const wasm = process.env.E2E_WASM === '1';
const sitesRoot = path.join(__dirname, 'sites_flutter', wasm ? 'wasm' : process.env.E2E_WEB_CONTENT_HASH === '0' ? 'legacy' : 'js');

function hasFlutter() {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['flutter'], {
    shell: true,
    encoding: 'utf8',
  });
  return probe.status === 0 && String(probe.stdout || '').trim().length > 0;
}

// Ask the SDK itself: the flag only exists on SDKs with native content hashing.
function supportsWebContentHash() {
  const probe = spawnSync('flutter', ['build', 'web', '-h'], {shell: true, encoding: 'utf8'});
  return probe.status === 0 && String(probe.stdout || '').includes('web-content-hash');
}

// E2E_WEB_CONTENT_HASH: '0' forces legacy, '1' forces hashing, unset follows SDK support.
function resolveContentHash() {
  const env = process.env.E2E_WEB_CONTENT_HASH;
  if (env === '0') return {hashed: false, reason: 'disabled by E2E_WEB_CONTENT_HASH=0'};
  if (env === '1' || supportsWebContentHash()) return {hashed: true};
  return {hashed: false, reason: 'Flutter SDK lacks --web-content-hash (needs 3.50+); ran legacy build'};
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || repoRoot,
      env: {...process.env, ...options.env},
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(' ')} failed (${code})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    });
  });
}

async function prepareSites(t, contentHash) {
  await run(
    'dart',
    ['run', 'test/e2e_chrome/prepare_sites_flutter.dart', sitesRoot],
    { cwd: repoRoot, env: {E2E_WEB_CONTENT_HASH: contentHash.hashed ? '1' : '0'} },
  );
  assert.ok(fs.existsSync(path.join(sitesRoot, 'before_apply', 'latest.json')));
  assert.ok(fs.existsSync(path.join(sitesRoot, 'after_apply', 'latest.json')));
  await t.test('real builds share native content-hashed assets', {skip: contentHash.reason ?? false}, () => {
    const root = path.join(sitesRoot, 'after_apply');
    const refs = id => JSON.parse(fs.readFileSync(path.join(root, 'version', id, 'asset_refs.json'), 'utf8')).assets;
    const a = refs('before_apply');
    const b = refs('after_apply');
    assert.ok(a.some(asset => b.includes(asset)), 'real builds must share unchanged asset URLs');
    const files = fs.readdirSync(path.join(root, 'assets'), {recursive: true, withFileTypes: true}).filter(entry => entry.isFile());
    assert.equal(files.length, new Set([...a, ...b]).size);
    for (const id of ['before_apply', 'after_apply']) assert.equal(fs.existsSync(path.join(root, 'version', id, 'assets')), false);
  });
}

async function waitForFlutterVersion(page, version, timeoutMs = 120000) {
  await page.waitForFunction(
    (expected) => {
      const attr = document.documentElement.getAttribute('data-e2e-flutter');
      const win = window.__E2E_FLUTTER_VERSION__;
      return attr === expected || win === expected;
    },
    version,
    { timeout: timeoutMs },
  );
}

const flutterAvailable = hasFlutter();

test(
  'chrome e2e (real Flutter): before_apply loads, after_apply hard-update boots new version',
  { skip: flutterAvailable ? false : 'Flutter SDK not found on PATH' },
  async (t) => {
    const contentHash = resolveContentHash();
    await prepareSites(t, contentHash);
    const mount = contentHash.hashed ? '/' : '/demo/';

    const site = { rootDir: path.join(sitesRoot, 'before_apply'), mount };
    const server = await startMutableStaticServer(site);
    t.after(async () => {
      await server.close();
    });

    const headed = process.env.E2E_HEADED === '1' || process.env.E2E_HEADED === 'true';
    const browser = await chromium.launch({
      headless: !headed,
      slowMo: headed ? Number(process.env.E2E_SLOWMO_MS || 250) : 0,
      channel: process.env.E2E_CHROME_CHANNEL || undefined,
    });
    t.after(async () => {
      await browser.close();
    });

    const base = server.origin + mount;
    if (wasm) {
      for (const [isolated, fallback] of [[false, false], [true, false], [true, true]]) {
        await t.test(`Wasm build with isolation=${isolated} and JS fallback=${fallback}`, async () => {
          site.isolated = isolated;
          site.interruptSkwasm = !isolated;
          const probe = await browser.newPage();
          try {
            if (fallback) await probe.addInitScript(() => {
              // Simulate a browser without WasmGC while leaving CanvasKit's Wasm engine available.
              const validate = WebAssembly.validate;
              WebAssembly.validate = (bytes, ...options) =>
                bytes.length === 15 && bytes[11] === 0x5f ? false : validate(bytes, ...options);
            });
            const transfers = [];
            let resumed = false;
            probe.on('request', req => {
              const url = new URL(req.url()).pathname;
              transfers.push(url);
              if (/\/skwasm(?:_heavy)?\.wasm\.gz$/.test(url) && /^bytes=[1-9]\d*-$/.test(req.headers().range)) resumed = true;
            });
            await probe.goto(base);
            await waitForFlutterVersion(probe, 'before_apply');
            await probe.waitForFunction(base =>
              JSON.parse(localStorage.getItem('flutter.lastGoodManifest:' + base) || '{}').version === 'before_apply', mount);
            if (!isolated) assert.ok(resumed, 'interrupted Skwasm download must resume with Range');
            assert.equal(await probe.evaluate(() => window.crossOriginIsolated), isolated);
            assert.equal(transfers.some(url => /\/skwasm(?:_heavy)?\.wasm\.gz$/.test(url)), !fallback);
            assert.equal(transfers.some(url => url.endsWith('/canvaskit.wasm.gz')), fallback);
          } finally {
            await probe.close();
          }
        });
      }
      site.isolated = false;
    }
    const page = await browser.newPage();
    const requests = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    // A rollback can serve a shell with older helpers while a tab has a newer saved release.
    let refreshHelper = contentHash.hashed && !wasm;
    if (refreshHelper) {
      await page.route('**/boot_download_helpers.js', async route => {
        if (!refreshHelper) return route.continue();
        refreshHelper = false;
        const response = await route.fetch();
        await route.fulfill({response, body: (await response.text()) + '\n' +
          'delete window.BootDownloadHelpers.createDownloadQueue;'});
      });
    }
    const consoleErrors = [];
    page.on('pageerror', (error) => consoleErrors.push(String(error)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    // Hold the first transfer until its peer starts (or the observation window ends).
    // Both URLs come from the packaged release so renamed entrypoints are exercised.
    let overlap = false;
    if (!wasm) {
      const initial = JSON.parse(fs.readFileSync(path.join(site.rootDir, 'latest.json')));
      const entry = initial.files.find(file => initial.entrypoints.includes(file.path));
      const paths = new Set([initial.base + entry.gzPath, initial.base + 'canvaskit/canvaskit.wasm.gz']);
      const started = new Set();
      let unblock;
      const peer = new Promise(resolve => { unblock = resolve; });
      await page.route(requestUrl => paths.has(requestUrl.pathname), async route => {
        started.add(new URL(route.request().url()).pathname);
        if (started.size === 2) unblock();
        else {
          let timer;
          await Promise.race([peer, new Promise(resolve => { timer = setTimeout(resolve, contentHash.hashed ? 10000 : 500); })]);
          clearTimeout(timer);
          overlap = started.size === 2;
        }
        await route.continue();
      });
    }
    const failedAssets = [];
    page.on('response', response => {
      if (response.status() >= 400 && /\/assets\//.test(response.url())) failedAssets.push(response.url());
    });
    await page.goto(base + 'index.html', {
      waitUntil: 'domcontentloaded',
    });
    try {
      await waitForFlutterVersion(page, 'before_apply');
      assert.equal(await page.getAttribute('html', 'data-e2e-assets'), 'ready');
      if (!wasm) assert.equal(overlap, contentHash.hashed, 'engine and app must honor the configured concurrency');
      assert.deepEqual(failedAssets, []);
      if (!contentHash.hashed) {
        assert.ok(requests.some(url => url.startsWith(mount + 'version/before_apply/') && url.endsWith('.part.js')));
        assert.equal(fs.readdirSync(site.rootDir, {recursive: true}).some(name => name.endsWith('.map')), false);
      }
    } catch (error) {
      const debug = await page.evaluate(() => ({
        title: document.title,
        bodyText: (document.body && document.body.innerText || '').slice(0, 1500),
        attr: document.documentElement.getAttribute('data-e2e-flutter'),
        win: window.__E2E_FLUTTER_VERSION__ || null,
        flutterBuild: window.__FLUTTER_BUILD__ || null,
        preloader: !!document.getElementById('ck-preloader'),
      }));
      console.error('before_apply Flutter boot debug:', debug);
      console.error('console errors:', consoleErrors);
      throw error;
    }

    assert.equal(
      await page.evaluate(() => window.__E2E_FLUTTER_VERSION__),
      'before_apply',
    );
    assert.equal(
      await page.evaluate(() => window.__FLUTTER_BUILD__),
      'before_apply',
    );
    assert.equal(
      await page.evaluate(() =>
        document.documentElement.getAttribute('data-e2e-flutter'),
      ),
      'before_apply',
    );

    site.rootDir = path.join(sitesRoot, 'after_apply');
    if (contentHash.hashed && !wasm) {
      await t.test('missing or corrupt shared manifest prevents update promotion', async () => {
        for (const corrupt of [false, true]) {
          const candidate = JSON.parse(fs.readFileSync(path.join(site.rootDir, 'latest.json')));
          const dependency = candidate.sharedBootFiles[0];
          const original = fs.readFileSync(path.join(site.rootDir, dependency.path));
          dependency.path = 'assets/probe-' + dependency.path.split('/').pop();
          candidate.hardUpdate = false;
          const probe = await browser.newPage();
          try {
            await probe.goto(base + 'latest.json');
            const previous = JSON.parse(fs.readFileSync(path.join(site.rootDir, 'version/before_apply/latest.json')));
            previous.updateCheckDelaySeconds = 0;
            await probe.evaluate(manifest => localStorage.setItem('flutter.lastGoodManifest:' + manifest.appBase, JSON.stringify(manifest)), previous);
            await probe.route(base + 'latest.json', route => route.fulfill({json: candidate}));
            if (corrupt) {
              original[0] ^= 1;
              await probe.route(base + dependency.path, route => route.fulfill({body: original}));
            }
            await probe.goto(base);
            await waitForFlutterVersion(probe, 'before_apply');
            await probe.waitForFunction(() => document.querySelector('#background-update-text')?.textContent.includes('Background update failed'));
            const failure = await probe.locator('#background-update-text').innerText();
            assert.match(failure, corrupt ? /SHA-256 mismatch/ : /404/);
            assert.equal(await probe.evaluate(() => localStorage.getItem('flutter.nextManifest:/')), null);
          } finally {
            await probe.close();
          }
        }
      });
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForFlutterVersion(page, 'after_apply');
    assert.equal(
      await page.evaluate(() => window.__E2E_FLUTTER_VERSION__),
      'after_apply',
    );
    assert.equal(
      await page.evaluate(() => window.__FLUTTER_BUILD__),
      'after_apply',
    );

    const latest = await page.evaluate(async base => (await fetch(base + 'latest.json', {cache: 'no-store'})).json(), mount);
    assert.equal(latest.version, 'after_apply');
    assert.equal(latest.hardUpdate, true);

    await page.goto(base + 'version/before_apply/index.html', {
      waitUntil: 'domcontentloaded',
    });
    await waitForFlutterVersion(page, 'before_apply');
    assert.equal(await page.evaluate(() => window.__resilientVersionPinned), true);

    // A returning browser can remember a release that no longer exists.
    const rootManifestPath = path.join(sitesRoot, 'after_apply', 'latest.json');
    const rootManifest = JSON.parse(fs.readFileSync(rootManifestPath, 'utf8'));
    delete rootManifest.hardUpdate;
    fs.writeFileSync(rootManifestPath, JSON.stringify(rootManifest));
    const retired = path.join(site.rootDir, 'version', 'before_apply');
    const old = JSON.parse(fs.readFileSync(path.join(retired, 'latest.json'), 'utf8'));
    const archived = path.join(sitesRoot, 'retired-before_apply');
    fs.renameSync(retired, archived);
    t.after(() => fs.renameSync(archived, retired));
    const returning = await browser.newPage();
    await returning.goto(base + 'latest.json');
    await returning.evaluate(manifest => {
      localStorage.setItem('flutter.lastGoodManifest:' + manifest.appBase, JSON.stringify(manifest));
    }, old);
    let navigations = 0;
    returning.on('request', request => {
      if (request.isNavigationRequest() && request.frame() === returning.mainFrame()) navigations++;
    });
    await returning.goto(base + 'index.html', {waitUntil: 'commit'});
    await waitForFlutterVersion(returning, 'after_apply');
    await returning.waitForFunction(base => JSON.parse(localStorage.getItem('flutter.lastGoodManifest:' + base) || '{}').version === 'after_apply', mount);
    assert.equal(await returning.evaluate(base => sessionStorage.getItem('flutter.recoveryVersion:' + base), mount), null);
    assert.equal(navigations, 2, 'retired release recovers with exactly one reload');
    await returning.close();
    assert.deepEqual(failedAssets, []);

    const fatal = consoleErrors.filter((line) => {
      const text = String(line);
      return (
        !/favicon/i.test(text) &&
        !/Failed to load resource/i.test(text) &&
        !/net::ERR_/i.test(text)
      );
    });
    assert.deepEqual(fatal, []);
  },
);
