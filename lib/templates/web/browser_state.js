// Embedded in the shell, updater and repair page so recovery needs no extra request.
function createBrowserState(appBase, versionRoot) {
  const key = name => name + ':' + appBase;
  const releasePrefix = versionRoot.replace(/\/+$/, '') + '/';
  const cachePrefix = 'boot-downloads-v2:' + encodeURIComponent(appBase) + ':';

  function ownedManifest(name) {
    try {
      const value = JSON.parse(localStorage.getItem(name));
      if (value && typeof value.version === 'string' &&
          /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value.version) &&
          (value.appBase == null || value.appBase === appBase) &&
          value.base === releasePrefix + value.version + '/') return value;
    } catch (_) {}
    return null;
  }

  function readManifest(name) {
    const current = ownedManifest(key(name));
    const legacy = ownedManifest(name);
    if (legacy) {
      if (!current) localStorage.setItem(key(name), JSON.stringify(legacy));
      localStorage.removeItem(name);
    }
    return current || legacy;
  }

  function removeManifest(name) {
    localStorage.removeItem(key(name));
    if (ownedManifest(name)) localStorage.removeItem(name);
  }

  async function unregisterLegacyWorker() {
    if (!navigator.serviceWorker) return;
    const scope = new URL(appBase, location.origin).href;
    const registration = await navigator.serviceWorker.getRegistration(scope);
    if (!registration || registration.scope !== scope) return;
    const workers = [registration.installing, registration.waiting, registration.active].filter(Boolean);
    const legacyScript = new URL('flutter_service_worker.js', scope);
    if (workers.length && workers.every(worker => {
      const script = new URL(worker.scriptURL);
      return script.origin === legacyScript.origin && script.pathname === legacyScript.pathname;
    })) await registration.unregister();
  }

  async function clearBootCaches() {
    if (!window.caches) return;
    for (const name of await caches.keys()) {
      if (name.startsWith(cachePrefix)) {
        await caches.delete(name);
      } else if (name === 'boot-downloads-v1' || name.startsWith('boot-downloads-v1-')) {
        // Other apps may still use this old bucket, even for the same version ID.
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          const url = new URL(request.url);
          if (url.origin === location.origin && url.pathname.startsWith(releasePrefix)) {
            await cache.delete(request);
          }
        }
      }
    }
  }

  return {key, cachePrefix, readManifest, removeManifest, unregisterLegacyWorker, clearBootCaches};
}

async function fetchBootstrapJson(url, {optional = false} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(url, {cache: 'no-store', signal: controller.signal});
    if (optional && (response.status === 404 || response.status === 410)) return null;
    if (!response.ok) throw new Error('Cannot load ' + url + ' (HTTP ' + response.status + ')');
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}
