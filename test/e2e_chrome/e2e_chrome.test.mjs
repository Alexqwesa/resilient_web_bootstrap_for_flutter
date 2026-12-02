import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { startMutableStaticServer } from './static_server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const sitesRoot = path.join(__dirname, 'sites');

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || repoRoot,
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

async function prepareSites() {
  await run('dart', ['run', 'test/e2e_chrome/prepare_sites.dart', sitesRoot], {
    cwd: repoRoot,
  });
  assert.ok(fs.existsSync(path.join(sitesRoot, 'before_apply', 'latest.json')));
  assert.ok(fs.existsSync(path.join(sitesRoot, 'after_apply', 'latest.json')));
}

async function waitForApp(page, version, timeoutMs = 45000) {
  await page.waitForFunction(
    (expected) => {
      const el = document.getElementById('e2e-app');
      return !!(el && el.getAttribute('data-version') === expected);
    },
    version,
    { timeout: timeoutMs },
  );
}

test.before(prepareSites);

async function startSite(t, directory) {
  const site = { rootDir: path.join(sitesRoot, directory) };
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
  return {browser, server, site};
}

test('chrome e2e (stub): before_apply loads, after_apply hard-update boots new version', async (t) => {
  const {browser, server, site} = await startSite(t, 'before_apply');
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  await page.goto(`${server.origin}/index.html`, {
    waitUntil: 'domcontentloaded',
  });
  try {
    await waitForApp(page, 'before_apply');
  } catch (error) {
    const debug = await page.evaluate(() => ({
      title: document.title,
      bodyText: (document.body && document.body.innerText || '').slice(0, 1500),
      hasE2e: !!document.getElementById('e2e-app'),
      flutterBuild: window.__FLUTTER_BUILD__ || null,
      e2eVersion: window.__E2E_APP_VERSION__ || null,
      preloader: !!document.getElementById('ck-preloader'),
    }));
    console.error('before_apply boot debug:', debug);
    console.error('console errors:', consoleErrors);
    throw error;
  }
  assert.equal(await page.locator('#e2e-app').getAttribute('data-version'), 'before_apply');
  assert.equal(await page.evaluate(() => window.__E2E_APP_VERSION__), 'before_apply');
  assert.equal(await page.evaluate(() => window.__FLUTTER_BUILD__), 'before_apply');

  site.rootDir = path.join(sitesRoot, 'after_apply');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForApp(page, 'after_apply');
  assert.equal(await page.locator('#e2e-app').getAttribute('data-version'), 'after_apply');
  assert.equal(await page.evaluate(() => window.__E2E_APP_VERSION__), 'after_apply');
  assert.equal(await page.evaluate(() => window.__FLUTTER_BUILD__), 'after_apply');

  const latest = await page.evaluate(async () => {
    const res = await fetch('/latest.json', { cache: 'no-store' });
    return res.json();
  });
  assert.equal(latest.version, 'after_apply');
  assert.equal(latest.hardUpdate, true);

  await page.goto(`${server.origin}/version/before_apply/index.html`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForApp(page, 'before_apply');
  assert.equal(await page.evaluate(() => window.__resilientVersionPinned), true);

  const fatal = consoleErrors.filter((line) => {
    const text = String(line);
    return (
      !/favicon/i.test(text) &&
      !/Failed to load resource/i.test(text) &&
      !/net::ERR_/i.test(text)
    );
  });
  assert.deepEqual(fatal, []);
});

test('fresh tabs and cache repair isolate two apps with the same release ID', async t => {
  const {browser, server} = await startSite(t, 'tenants');
  const context = await browser.newContext();
  const setup = await context.newPage();
  await setup.goto(server.origin + '/setup.html');
  await setup.evaluate(async () => {
    for (const tenant of ['alpha', 'beta']) {
      await navigator.serviceWorker.register('/' + tenant + '/flutter_service_worker.js');
      const cache = await caches.open('boot-downloads-v2:' + encodeURIComponent('/' + tenant + '/') + ':release-v1');
      await cache.put('/' + tenant + '/releases/v1/probe.gz?_bootPartial=1', new Response(tenant + ' partial'));
    }
  });
  await setup.waitForFunction(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    return registrations.length === 2 && registrations.every(r => r.active?.state === 'activated');
  });

  const alpha = await context.newPage();
  await alpha.goto(server.origin + '/alpha/');
  await waitForApp(alpha, 'alpha');
  const workerScopes = () => setup.evaluate(async () =>
    (await navigator.serviceWorker.getRegistrations()).map(r => new URL(r.scope).pathname).sort());
  await setup.waitForFunction(async () => !(await navigator.serviceWorker.getRegistration('/alpha/')));
  assert.deepEqual(await workerScopes(), ['/beta/']);

  const partialBytes = tenant => setup.evaluate(async name => {
    const response = await caches.match('/' + name + '/releases/v1/probe.gz?_bootPartial=1');
    return response ? response.text() : null;
  }, tenant);
  assert.equal(await partialBytes('alpha'), 'alpha partial');
  assert.equal(await partialBytes('beta'), 'beta partial');

  const beta = await context.newPage();
  await beta.goto(server.origin + '/beta/');
  await waitForApp(beta, 'beta');
  const manifestBases = () => setup.evaluate(() => ['alpha', 'beta'].map(name =>
    JSON.parse(localStorage.getItem('flutter.lastGoodManifest:/' + name + '/')).base));
  assert.deepEqual(await manifestBases(), ['/alpha/releases/v1/', '/beta/releases/v1/']);

  await alpha.goto(server.origin + '/alpha/releases/v1/cleanup_cache.html', {waitUntil: 'commit'});
  await alpha.waitForURL(server.origin + '/alpha/');
  await waitForApp(alpha, 'alpha');
  assert.equal(await partialBytes('alpha'), null);
  assert.equal(await partialBytes('beta'), 'beta partial');
  assert.deepEqual(await manifestBases(), ['/alpha/releases/v1/', '/beta/releases/v1/']);
});

test('reload rejects a corrupt sideload and promotes it after the verified bytes are restored', async t => {
  const {browser, server} = await startSite(t, 'after_apply');
  const page = await browser.newPage();
  const rootUrl = server.origin + '/latest.json';
  await page.route(rootUrl, async route => {
    const response = await route.fetch();
    const manifest = await response.json();
    manifest.hardUpdate = false;
    await route.fulfill({response, json: manifest});
  });
  await page.goto(rootUrl);
  await page.evaluate(async () => {
    const previous = await (await fetch('/version/before_apply/latest.json')).json();
    previous.updateCheckDelaySeconds = 0;
    localStorage.setItem('flutter.lastGoodManifest:/', JSON.stringify(previous));
  });
  await page.goto(server.origin + '/');
  await waitForApp(page, 'before_apply');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('flutter.nextManifest:/'))?.version === 'after_apply');

  // Use the actual downloaded response. Its size and recorded hash stay intact.
  const cacheName = 'boot-downloads-v2:%2F:release-after_apply';
  const transferUrl = '/version/after_apply/canvaskit/canvaskit.wasm.gz';
  const original = await page.evaluate(async ({cacheName, transferUrl}) => {
    const cache = await caches.open(cacheName);
    const response = await cache.match(transferUrl);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const original = [...bytes];
    bytes[0] ^= 1;
    await cache.put(transferUrl, new Response(bytes, {headers: response.headers}));
    const saved = JSON.parse(localStorage.getItem('flutter.lastGoodManifest:/'));
    saved.updateCheckDelaySeconds = 3600;
    localStorage.setItem('flutter.lastGoodManifest:/', JSON.stringify(saved));
    return original;
  }, {cacheName, transferUrl});

  await page.reload();
  await waitForApp(page, 'before_apply');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('flutter.nextManifest:/')).version), 'after_apply');
  await page.evaluate(async ({cacheName, transferUrl, original}) => {
    const cache = await caches.open(cacheName);
    const response = await cache.match(transferUrl);
    await cache.put(transferUrl, new Response(Uint8Array.from(original), {headers: response.headers}));
  }, {cacheName, transferUrl, original});
  await page.reload();
  await waitForApp(page, 'after_apply');
  assert.deepEqual(await page.evaluate(() => [
    JSON.parse(localStorage.getItem('flutter.lastGoodManifest:/')).version,
    localStorage.getItem('flutter.nextManifest:/'),
  ]), ['after_apply', null]);
});
