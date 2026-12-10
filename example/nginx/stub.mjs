import {createHash} from 'node:crypto';
import http from 'node:http';
import {pathToFileURL} from 'node:url';

export const fileBody = Buffer.from('Flutter file download fixture.\n'.repeat(32768));
const sha256 = createHash('sha256').update(fileBody).digest('hex');
const fileTag = '"' + sha256 + '"';

function json(res, status, data) {
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(data));
}

export async function serveStub(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, 200, {ok: true, probe: url.searchParams.get('probe')});
  }
  if (req.method === 'POST' && url.pathname === '/file-info') {
    let body = '';
    try {
      for await (const part of req) {
        body += part;
        if (body.length > 4096) return json(res, 413, {error: 'Body too large'});
      }
      if (JSON.parse(body).name !== 'probe.txt') return json(res, 404, {error: 'Unknown file'});
    } catch {
      return json(res, 400, {error: 'Expected a JSON file request'});
    }
    return json(res, 200, {url: '/api/files/probe.bin', name: 'probe.txt', size: fileBody.length, sha256});
  }
  if (req.method !== 'GET' || url.pathname !== '/files/probe.bin') {
    return json(res, 404, {error: 'Unknown route'});
  }
  const headers = {'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream', ETag: fileTag};
  let start = 0, end = fileBody.length - 1, status = 200;
  if (req.headers.range && (!req.headers['if-range'] || req.headers['if-range'] === fileTag)) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    if (match) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), end);
    }
    if (!match || start > end) {
      res.writeHead(416, {...headers, 'Content-Range': 'bytes */' + fileBody.length});
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + fileBody.length;
  }
  res.writeHead(status, {...headers, 'Content-Length': end - start + 1});
  res.end(fileBody.subarray(start, end + 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.STUB_PORT || 18081);
  http.createServer(serveStub).listen(port, '127.0.0.1', () => {
    console.log('API and file stub listening at http://127.0.0.1:' + port);
  });
}
