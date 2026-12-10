import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createLab, startNginx} from '../../test/e2e_chrome/nginx/lab.mjs';

export function startExample(lab) {
  const config = path.resolve(process.env.BOOT_VHOST || path.join(import.meta.dirname, 'site.conf'));
  return startNginx(lab, path.join(import.meta.dirname, 'site'), config, Number(process.env.BOOT_PORT || 0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lab = createLab();
  const stopped = new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  try {
    const nginx = await startExample(lab);
    console.log('Open ' + nginx.origin + '/ to test the API and file. Press Ctrl+C to stop.');
    await stopped;
  } finally {
    await lab.close();
  }
}
