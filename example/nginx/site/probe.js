const element = id => document.getElementById(id);
let objectUrl;

async function load(path, options, expectedStatus) {
  const row = element('requests').insertRow();
  const cells = Array.from({length: 5}, () => row.insertCell());
  cells[0].textContent = (options.method || 'GET') + ' ' + path;
  const start = performance.now();
  const response = await fetch(path, {...options, cache: 'no-store', signal: AbortSignal.timeout(45000)});
  cells[1].textContent = String(response.status);
  cells[4].textContent = response.headers.get('Content-Range') || '—';
  const bytes = new Uint8Array(await response.arrayBuffer());
  cells[2].textContent = String(bytes.length);
  cells[3].textContent = Math.round(performance.now() - start) + ' ms';
  if (response.status !== expectedStatus) throw new Error(path + ' returned ' + response.status + ', expected ' + expectedStatus);
  return {bytes, headers: response.headers};
}

function json(response) {
  return JSON.parse(new TextDecoder().decode(response.bytes));
}

async function run() {
  element('run').disabled = true;
  element('result').hidden = true;
  element('requests').replaceChildren();
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  const status = element('status');
  status.dataset.state = 'running';
  status.textContent = 'Checking API and file…';
  try {
    const health = json(await load('/api/health?probe=browser', {}, 200));
    if (!health.ok || health.probe !== 'browser') throw new Error('Health response did not echo the query');
    const file = json(await load('/api/file-info', {method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name: 'probe.txt'})}, 200));
    const fileUrl = new URL(file.url, location.origin);
    if (fileUrl.origin !== location.origin || !Number.isSafeInteger(file.size) || file.size < 2) {
      throw new Error('Invalid file metadata from the API');
    }
    const path = fileUrl.pathname + fileUrl.search;
    const split = Math.min(65536, file.size - 1);
    const first = await load(path, {headers: {Range: 'bytes=0-' + (split - 1)}}, 206);
    const etag = first.headers.get('ETag');
    if (!etag || first.bytes.length !== split || first.headers.get('Content-Range') !== 'bytes 0-' + (split - 1) + '/' + file.size) {
      throw new Error('First range or ETag did not match');
    }
    const rest = await load(path, {headers: {Range: 'bytes=' + split + '-', 'If-Range': etag}}, 206);
    if (rest.bytes.length !== file.size - split || rest.headers.get('ETag') !== etag ||
        rest.headers.get('Content-Range') !== 'bytes ' + split + '-' + (file.size - 1) + '/' + file.size) {
      throw new Error('Resumed response did not match the requested range and ETag');
    }
    const blob = new Blob([first.bytes, rest.bytes], {type: 'text/plain'});
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    const digest = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    if (digest !== file.sha256) throw new Error('Downloaded bytes failed the SHA-256 check');
    element('preview').textContent = await blob.slice(0, 90).text();
    objectUrl = URL.createObjectURL(blob);
    element('save').href = objectUrl;
    element('save').download = file.name;
    element('result').hidden = false;
    status.textContent = file.name + ' verified · ' + blob.size + ' bytes';
    status.dataset.state = 'passed';
  } catch (error) {
    status.textContent = error.message;
    status.dataset.state = 'error';
  } finally {
    element('run').disabled = false;
  }
}

element('run').addEventListener('click', run);
run();
