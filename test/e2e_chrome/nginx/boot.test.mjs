import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright';
import {fileBody, request, startFaultRelay, startNginx} from './lab.mjs';

const site = path.resolve(process.env.BOOT_SITE || path.join(import.meta.dirname, '../sites_flutter/js/before_apply'));
const config = path.resolve(process.env.BOOT_VHOST || path.join(import.meta.dirname, '../../../example/nginx/site.conf'));
const port = Number(process.env.BOOT_PORT || 0);

test('Flutter boot through nginx', async t => {
  const manifest = JSON.parse(fs.readFileSync(path.join(site, 'latest.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(manifest.appBase || '/', '/', 'Use a release packaged for the root of the site');
  const entry = manifest.files.find(f => (manifest.entrypoints || ['main.dart.js']).includes(f.path) && f.gzSize > 131072);
  assert.ok(entry, 'Expected a packaged Flutter JS entrypoint with a .gz sibling larger than 128 KiB');
  const payload = manifest.base + entry.gzPath;
  const cleanup = [];
  const scope = {after: fn => cleanup.push(fn)};
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Lab cleanup failed');
  });
  const nginx = await startNginx(scope, site, config, port);
  t.diagnostic('release=' + manifest.version + ' config=' + config + ' url=' + nginx.origin);

  await t.test('nginx revalidates the shell and manifest and serves exact gzip byte ranges', async () => {
    for (const name of ['/', '/latest.json']) {
      const res = await request(nginx.origin + name);
      assert.equal(res.status, 200);
      assert.match(res.headers['cache-control'] || '', /no-cache|no-store/);
    }
    const res = await request(nginx.origin + payload, {Range: 'bytes=100-115', 'Accept-Encoding': 'gzip'});
    assert.equal(res.status, 206);
    assert.equal(res.headers['content-range'], 'bytes 100-115/' + entry.gzSize);
    assert.equal(res.headers['content-encoding'], undefined);
    assert.match(res.headers['cache-control'] || '', /immutable/);
    const bytes = fs.readFileSync(path.join(site, payload.slice(1)));
    assert.deepEqual(res.body, bytes.subarray(100, 116));
    assert.equal((await request(nginx.origin + manifest.base + 'missing-probe.js')).status, 404);
  });
  const sharedAssets = {skip: !manifest.sharedBootFiles?.length && 'Release has no shared boot files'};
  await t.test('missing shared assets return 404 and shipped shared assets are immutable', sharedAssets, async () => {
    assert.equal((await request(nginx.origin + '/assets/missing-probe.bin')).status, 404);
    for (const file of manifest.sharedBootFiles) {
      const res = await request(nginx.origin + '/' + file.path);
      assert.equal(res.status, 200);
      assert.match(res.headers['cache-control'] || '', /immutable/);
      assert.equal(res.body.length, file.size);
    }
  });
  await t.test('API query and file Range / If-Range survive proxying', async () => {
    const health = await request(nginx.origin + '/api/health?probe=nginx');
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), {ok: true, probe: 'nginx'});
    const url = nginx.origin + '/api/files/probe.bin';
    const full = await request(url);
    assert.deepEqual(full.body, fileBody);
    const headers = {range: 'bytes=17-', 'if-range': full.headers.etag};
    const part = await request(url, headers);
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], 'bytes 17-' + (fileBody.length - 1) + '/' + fileBody.length);
    assert.deepEqual(part.body, fileBody.subarray(17));
    const stale = await request(url, {...headers, 'if-range': '"old"'});
    assert.equal(stale.status, 200);
    assert.deepEqual(stale.body, fileBody);
    assert.equal((await request(url, {range: 'bytes=' + fileBody.length + '-'})).status, 416);
  });

  const browser = await chromium.launch({
    channel: process.env.E2E_CHROME_CHANNEL || undefined,
    headless: process.env.E2E_HEADED !== '1',
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  scope.after(() => browser.close());
  async function boot(origin, visits) {
    const page = await browser.newPage({ignoreHTTPSErrors: true});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.addEventListener('flutter-first-frame', () => { window.bootFrameMs = performance.now(); }, {once: true});
    });
    try {
      for (const visit of visits) {
        if (visit === 'warm') await page.reload({waitUntil: 'commit'});
        else await page.goto(origin, {waitUntil: 'commit'});
        await page.waitForFunction(() => window.bootFrameMs > 0, null, {timeout: 120000});
        const metrics = await page.evaluate(() => ({
          frameMs: Math.round(window.bootFrameMs),
          version: window.__FLUTTER_BUILD__,
          transfers: performance.getEntriesByType('resource')
            .filter(r => r.name.startsWith(location.origin + '/') && r.name.split('?')[0].endsWith('.gz'))
            .map(r => ({path: new URL(r.name).pathname, startMs: Math.round(r.startTime),
              ms: Math.round(r.duration), wireBytes: r.transferSize})),
        }));
        t.diagnostic(JSON.stringify({visit, ...metrics}));
        assert.equal(metrics.version, manifest.version);
        if (visit === 'warm') {
          assert.ok(!metrics.transfers.some(r => r.path === payload && r.wireBytes >= entry.gzSize),
            'Warm boot downloaded the complete entrypoint again');
        }
      }
    } catch (error) {
      const message = await page.locator('body').innerText({timeout: 1000}).catch(() => '');
      throw new Error('Boot failed at ' + page.url() + '\n' + message.slice(0, 1000) + '\n' + errors.join('\n'), {cause: error});
    } finally {
      await page.close();
    }
  }
  await t.test('cold start and warm reload both paint a Flutter frame', () => boot(nginx.origin, ['cold', 'warm']));
  await t.test('slow entrypoint transfer completes in a fresh browser', async () => {
    const relay = await startFaultRelay(scope, nginx, payload, false);
    await boot(relay.origin, ['slow']);
    assert.equal(relay.trace.length, 1);
    assert.equal(relay.trace[0].status, 200);
    assert.equal(relay.trace[0].bytes, entry.gzSize);
  });
  await t.test('interrupted cold start resumes the same entrypoint and paints a frame', async () => {
    const relay = await startFaultRelay(scope, nginx, payload, true);
    try {
      await boot(relay.origin, ['interrupted']);
    } finally {
      t.diagnostic('entrypoint requests ' + JSON.stringify(relay.trace));
    }
    const [first, ...retries] = relay.trace;
    assert.ok(first?.interrupted, 'No mid-transfer disconnect observed');
    const resumed = retries.find(r => /^bytes=[1-9]\d*-$/.test(r.range));
    assert.ok(resumed, 'Browser did not request a nonzero resume offset');
    const offset = Number(resumed.range.slice(6, -1));
    assert.ok(offset <= first.bytes);
    assert.equal(resumed.status, 206);
    assert.equal(resumed.contentRange, 'bytes ' + offset + '-' + (entry.gzSize - 1) + '/' + entry.gzSize);
    assert.equal(resumed.bytes, entry.gzSize - offset);
  });
});
