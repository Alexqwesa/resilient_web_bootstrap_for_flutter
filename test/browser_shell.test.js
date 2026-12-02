const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const templates = path.join(__dirname, '../lib/templates/web');
function scripts(file) {
  const page = fs.readFileSync(path.join(templates, file), 'utf8')
    .replace('/*__RESILIENT_BROWSER_STATE__*/', () => fs.readFileSync(path.join(templates, 'browser_state.js'), 'utf8'))
    .replaceAll('__RESILIENT_BASE_PATH__', '/app/')
    .replaceAll('__RESILIENT_VERSION_PATH__', '/app/releases');
  return Array.from(page.matchAll(/<script>([\s\S]*?)<\/script>/g), match => match[1]);
}
const shell = scripts('index.html');
const migration = shell.find(script => script.includes('state.unregisterLegacyWorker'));

function context() {
  const loaded = [];
  const status = {};
  const ctx = vm.createContext({
    URL, AbortController, navigator: {}, console, setTimeout, clearTimeout,
    __resilientAppBase: '/app/', __resilientVersionPinned: true,
    location: {origin: 'https://example.test'},
    document: {getElementById: () => status},
    resilientLoadScript: name => loaded.push(name),
  });
  ctx.window = ctx;
  return {ctx, loaded, status};
}

test('fresh tabs unregister only the app legacy Flutter worker and preserve cached downloads', async () => {
  const {ctx} = context();
  const scope = ctx.location.origin + '/app/';
  const cached = new Set(['boot-downloads-v2:%2Fapp%2F:release-A', 'sibling-cache']);
  ctx.caches = {keys: async () => [...cached], delete: async key => cached.delete(key)};
  for (const [registeredScope, active, waiting, shouldRemove] of [
    [scope, 'flutter_service_worker.js?v=1', null, true],
    [scope, null, 'flutter_service_worker.js?v=2', true],
    [scope, 'flutter_service_worker.js', 'offline-worker.js', false],
    [scope, 'offline-worker.js', null, false],
    [ctx.location.origin + '/', 'flutter_service_worker.js', null, false],
  ]) {
    let removed = false;
    const requestedScopes = [];
    ctx.navigator.serviceWorker = {getRegistration: async url => {
      requestedScopes.push(url);
      return {
        scope: registeredScope,
        active: active && {scriptURL: registeredScope + active},
        waiting: waiting && {scriptURL: registeredScope + waiting},
        unregister: async () => { removed = true; },
      };
    }};
    vm.runInContext(migration, ctx);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requestedScopes, [scope]);
    assert.equal(removed, shouldRemove);
  }
  assert.equal(cached.size, 2);
});

for (const stall of ['headers', 'body']) {
  test(`a stalled optional status request aborts while waiting for ${stall} and boot continues`, async () => {
    const {ctx, loaded} = context();
    let signal;
    const deadlines = [];
    ctx.setTimeout = (callback, ms) => {
      deadlines.push(ms);
      return setImmediate(callback);
    };
    ctx.clearTimeout = clearImmediate;
    ctx.fetch = async (_url, init) => {
      signal = init.signal;
      const waitForAbort = () => new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)));
      return stall === 'headers' ? waitForAbort() : {ok: true, json: waitForAbort};
    };
    vm.runInContext(migration, ctx);
    await vm.runInContext(shell.at(-1), ctx);
    assert.equal(signal.aborted, true);
    assert.deepEqual(deadlines, [5000]);
    assert.deepEqual(loaded, ['boot_download_helpers.js', 'app_update.js']);
  });
}

test('an explicit hold survives a failed recheck and clears when status is removed', async () => {
  const {ctx, loaded, status} = context();
  let requests = 0;
  ctx.setTimeout = (callback, ms) => {
    if (ms === 20000) {
      assert.equal(status.textContent, 'Maintenance');
      assert.deepEqual(loaded, []);
      return setImmediate(callback);
    }
  };
  ctx.fetch = async () => {
    requests++;
    if (requests === 1) return {ok: true, json: async () => ({hold: 'Maintenance'})};
    if (requests === 2) throw new Error('offline');
    return {ok: false, status: 404};
  };
  vm.runInContext(migration, ctx);
  await vm.runInContext(shell.at(-1), ctx);
  assert.equal(requests, 3);
  assert.deepEqual(loaded, ['boot_download_helpers.js', 'app_update.js']);
});

test('repair clears only this application and returns to its base path', async () => {
  const {ctx} = context();
  const local = new Map([
    ['flutter.lastGoodManifest', JSON.stringify({version: 'A', base: '/other/releases/A/'})],
    ['flutter.lastGoodManifest:/app/', 'saved'], ['flutter.nextManifest:/app/', 'next'],
    ['flutter.nextManifest:/other/', 'other'], ['flutter.theme', 'dark'],
  ]);
  ctx.localStorage = {getItem: key => local.get(key), removeItem: key => local.delete(key)};
  ctx.sessionStorage = {removeItem: key => assert.equal(key, 'flutter.recoveryVersion:/app/')};
  const cached = new Set(['boot-downloads-v2:%2Fapp%2F:release-A', 'boot-downloads-v2:%2Fother%2F:release-A', 'boot-downloads-v1']);
  const legacy = new Set(['/app/releases/A/bootstrap.gz', '/other/releases/A/bootstrap.gz']);
  ctx.caches = {
    keys: async () => [...cached],
    delete: async key => cached.delete(key),
    open: async name => {
      assert.equal(name, 'boot-downloads-v1');
      return {
        keys: async () => [...legacy].map(path => new Request(ctx.location.origin + path)),
        delete: async request => legacy.delete(new URL(request.url).pathname),
      };
    },
  };
  const redirects = [];
  ctx.location.replace = url => redirects.push(url);
  await vm.runInContext(scripts('cleanup_cache.html')[0], ctx);
  assert.deepEqual([...local.keys()], ['flutter.lastGoodManifest', 'flutter.nextManifest:/other/', 'flutter.theme']);
  assert.deepEqual([...cached], ['boot-downloads-v2:%2Fother%2F:release-A', 'boot-downloads-v1']);
  assert.deepEqual([...legacy], ['/other/releases/A/bootstrap.gz']);
  assert.deepEqual(redirects, ['/app/']);
});
