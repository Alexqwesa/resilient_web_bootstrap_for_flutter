import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {startExample} from '../../../example/nginx/serve.mjs';
import {fileBody} from '../../../example/nginx/stub.mjs';
import {createLab} from './lab.mjs';

test('example page calls the API and loads a verified file through nginx', async t => {
  const lab = createLab();
  t.after(() => lab.close());
  const origin = process.env.PROBE_ORIGIN || (await startExample(lab)).origin;
  const browser = await chromium.launch({
    channel: process.env.E2E_CHROME_CHANNEL || undefined, headless: process.env.E2E_HEADED !== '1',
  });
  lab.after(() => browser.close());
  const page = await browser.newPage({ignoreHTTPSErrors: true});
  const requests = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) requests.push(req);
  });
  await page.goto(origin);
  await page.waitForFunction(() => ['passed', 'error'].includes(document.querySelector('#status')?.dataset.state),
    null, {timeout: 180000});
  const status = await page.locator('#status').innerText();
  t.diagnostic(await page.locator('#requests').innerText());
  assert.equal(status, 'probe.txt verified · ' + fileBody.length + ' bytes');
  assert.equal(await page.locator('#save').getAttribute('download'), 'probe.txt');
  assert.ok((await page.locator('#preview').innerText()).includes('Flutter file download fixture.'));
  assert.deepEqual(requests.map(req => [req.method(), req.url()]), [
    ['GET', new URL('/api/health?probe=browser', origin).href],
    ['POST', new URL('/api/file-info', origin).href],
    ['GET', new URL('/api/files/probe.bin', origin).href],
    ['GET', new URL('/api/files/probe.bin', origin).href],
  ]);
  assert.deepEqual(requests[1].postDataJSON(), {name: 'probe.txt'});
  assert.equal(await requests[2].headerValue('range'), 'bytes=0-65535');
  assert.equal(await requests[3].headerValue('range'), 'bytes=65536-');
  const first = await requests[2].response();
  assert.ok(await first.headerValue('etag'));
  assert.equal(await requests[3].headerValue('if-range'), await first.headerValue('etag'));
});
