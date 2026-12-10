import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import {serveStub} from '../../../example/nginx/stub.mjs';

export function createLab() {
  const cleanup = [];
  return {
    after: fn => cleanup.push(fn),
    async close() {
      const errors = [];
      while (cleanup.length) {
        try { await cleanup.pop()(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Lab cleanup failed');
    },
  };
}

async function listen(t, server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections?.();
    await closed;
  });
  return server.address().port;
}

export function request(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {headers, rejectUnauthorized: false}, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)});
      } catch (error) { reject(error); }
    });
    req.setTimeout(10000, () => req.destroy(new Error('Timed out: ' + url)));
    req.on('error', reject);
  });
}

export async function startNginx(t, site, config, port) {
  const localNginx = path.join(import.meta.dirname, '../../../tools/nginx/nginx.exe');
  const binary = process.env.NGINX_BIN || (process.platform === 'win32' && fs.existsSync(localNginx) ? localNginx : 'nginx');
  const mimeTypes = process.env.NGINX_MIME_TYPES || (process.platform === 'win32'
    ? path.join(path.dirname(binary), 'conf/mime.types') : '/etc/nginx/mime.types');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flutter-nginx-'));
  const conf = path.join(dir, 'conf');
  fs.mkdirSync(path.join(conf, 'ssl'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.mkdirSync(path.join(dir, 'temp'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5}));
  const stubPort = await listen(t, http.createServer(serveStub));
  if (!port) {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
  }
  const key = path.join(conf, 'ssl/privatekey.pem'), cert = path.join(conf, 'ssl/certificate.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', key, '-out', cert], {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
  fs.copyFileSync(mimeTypes, path.join(conf, 'mime.types'));
  // Accept the example or the dashboard CP vhost. Fail closed if its bindings change.
  let vhost = fs.readFileSync(config, 'utf8');
  const include = 'conf.d/dashboard_tree_site.inc';
  const dashboard = vhost.includes('include ' + include + ';');
  if (dashboard) {
    fs.mkdirSync(path.join(conf, 'conf.d'));
    fs.copyFileSync(path.join(path.dirname(config), path.basename(include)), path.join(conf, include));
  }
  const root = site.replaceAll('\\', '/');
  assert.doesNotMatch(root, /["$\r\n]/);
  const upstreams = dashboard
    ? ['set $dashboard_api http://127.0.0.1:3021;', 'set $dashboard_web http://127.0.0.1:3023;']
    : ['http://127.0.0.1:18081'];
  for (const upstream of upstreams) assert.ok(vhost.includes(upstream), 'Unexpected upstream in ' + config);
  vhost = vhost.replace(/^(\s*)listen (?:127\.0\.0\.1:18443|1234) ssl;/m, '$1listen 127.0.0.1:' + port + ' ssl;')
    .replace(/^(\s*)root (?:html\/web|html\/dashboard_tree\/web-vsp_cp);/m, (_, indent) => indent + 'root "' + root + '";')
    .replaceAll(/127\.0\.0\.1:(?:18081|3021|3023)\b/g, '127.0.0.1:' + stubPort);
  assert.ok(vhost.includes('root "' + root + '";') && vhost.includes('listen 127.0.0.1:' + port + ' ssl;'));
  fs.copyFileSync(path.join(import.meta.dirname, '../../../example/nginx/nginx.conf'), path.join(conf, 'nginx.conf'));
  fs.writeFileSync(path.join(conf, 'site.conf'), vhost);
  const args = ['-p', dir.replaceAll('\\', '/') + '/', '-c', 'conf/nginx.conf'];
  const options = {cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']};
  execFileSync(binary, [...args, '-t'], options);
  const child = spawn(binary, [...args, '-g', 'daemon off;'], options);
  const exited = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  const origin = 'https://127.0.0.1:' + port;
  // Register process cleanup before removing its prefix, even on a failed assertion.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      execFileSync(binary, [...args, '-s', 'stop'], options);
      await exited;
    }
  });
  const startupDeadline = Date.now() + 15000;
  while (Date.now() < startupDeadline) {
    if (child.exitCode !== null) throw new Error('nginx exited: ' + errors);
    try {
      const probe = await request(origin + '/');
      if (probe.status === 200 && fs.existsSync(path.join(dir, 'logs/nginx.pid'))) {
        return {origin, tls: {cert: fs.readFileSync(cert), key: fs.readFileSync(key)}};
      }
    } catch {}
    await delay(50);
  }
  throw new Error('Private nginx did not serve the site root: ' + errors);
}

// This HTTPS relay forwards nginx bytes unchanged, paces a real transfer, then closes
// one browser socket mid-body. Subsequent requests (including Range) go back to nginx.
export async function startFaultRelay(t, nginx, pathname, disconnect) {
  const cutAt = 128 * 1024;
  const trace = [];
  let cut = false;
  const server = https.createServer(nginx.tls, (req, res) => {
    const target = new URL(req.url, nginx.origin);
    const upstream = https.request(nginx.origin + target.pathname + target.search, {
      method: req.method, headers: {...req.headers, host: new URL(nginx.origin).host}, rejectUnauthorized: false,
    }, async source => {
      res.writeHead(source.statusCode, source.headers);
      if (target.pathname !== pathname) {
        source.on('error', error => res.destroy(error));
        return source.pipe(res);
      }
      const attempt = {range: req.headers.range, status: source.statusCode,
        contentRange: source.headers['content-range'], bytes: 0};
      trace.push(attempt);
      const interrupt = disconnect && !cut && source.statusCode === 200;
      if (interrupt) cut = true;
      try {
        const start = performance.now();
        const bytesPerSecond = 512 * 1024;
        for await (const chunk of source) {
          const part = interrupt ? chunk.subarray(0, cutAt - attempt.bytes) : chunk;
          const due = (attempt.bytes + part.length) * 1000 / bytesPerSecond;
          await delay(Math.max(0, due - (performance.now() - start)));
          await new Promise((resolve, reject) => res.write(part, err => err ? reject(err) : resolve()));
          attempt.bytes += part.length;
          if (interrupt && attempt.bytes === cutAt) {
            await delay(150);
            attempt.interrupted = true;
            res.destroy();
            return;
          }
        }
        res.end();
      } catch (error) { res.destroy(error); }
    });
    res.on('close', () => upstream.destroy());
    upstream.on('error', error => res.destroy(error));
    req.pipe(upstream);
  });
  const port = await listen(t, server);
  return {origin: 'https://127.0.0.1:' + port, trace};
}
