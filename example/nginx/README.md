# Test Flutter startup through nginx

Run the commands from the bootstrap package root. The lab serves a packaged Flutter app over loopback HTTPS. It starts a private nginx process, generates a one-day certificate and connects the vhost to a local API and file stub. Each browser scenario starts with a fresh profile. The warm reload reuses the cold profile.

## Run on Windows

Use Node 22.16+ or 24+, OpenSSL on PATH (Git for Windows includes it), a Windows nginx distribution, and Chrome or Playwright Chromium. To build the bundled Flutter fixture, use a Flutter SDK with web content hashing.

```powershell
npm ci --prefix test/e2e_chrome
$env:E2E_CHROME_CHANNEL = 'chrome'            # Use installed Google Chrome
```

The lab looks for `tools/nginx/nginx.exe` in this checkout. Set `NGINX_BIN` to use another distribution. On a fresh clone, extract the Windows nginx distribution with its `conf` folder into `tools/nginx/` and the Clumsy distribution with its WinDivert files into `tools/clumsy/`. Both folders are excluded from Git and the published Dart package.

### Try the API and file example

Start the [example site](site/index.html) from the package root. It runs without a Flutter build or database.

```powershell
node example/nginx/serve.mjs
```

Open the printed HTTPS address, accept the local test certificate, and watch the page make four requests. It calls `GET /api/health?probe=browser`, posts JSON to `/api/file-info`, then fetches the file URL returned by the API in two ranges. The second request sends the first response's ETag as `If-Range`. The page shows HTTP status, timing, bytes, and Content-Range, verifies the assembled file against the API's SHA-256, and offers a preview and download. **Run again** repeats the requests. Ctrl+C stops the local server.

Run the same browser flow automatically:

```powershell
node --test test/e2e_chrome/nginx/site.test.mjs
```

Set `BOOT_VHOST` as shown below to run either command with the dashboard config. To exercise a separately managed nginx config, serve the contents of `example/nginx/site/` at its document root, start the [stub](stub.mjs) with `node example/nginx/stub.mjs`, and forward `/api/` to `http://127.0.0.1:18081/`. Set `PROBE_ORIGIN` to that site's HTTPS origin and run `site.test.mjs`. The trailing slash on the upstream strips the API prefix. A routing, response-status, range, or checksum failure appears on the page and fails the automated test.

### Run the Flutter boot scenarios

With an existing root-mounted JS release, set `BOOT_SITE` to the directory containing `latest.json`. For example, when SimOps is checked out beside this package:

```powershell
$env:BOOT_SITE = (Resolve-Path '..\vsp_antoan\vsp_dsno_flutter\build\web-vsp-simops').Path
node --test test/e2e_chrome/nginx/boot.test.mjs
```

To build and run the package's own real Flutter fixture:

```powershell
Remove-Item Env:BOOT_SITE -ErrorAction SilentlyContinue
dart pub get
dart run test/e2e_chrome/prepare_sites_flutter.dart test/e2e_chrome/sites_flutter/js
node --test test/e2e_chrome/nginx/boot.test.mjs
```

The preparation command rebuilds that generated fixture directory. The test itself only reads the packaged site. Set `E2E_HEADED=1` to watch Chrome. For Playwright's bundled browser, install Chromium with `npx playwright install chromium` from `test/e2e_chrome` and unset `E2E_CHROME_CHANNEL`. Set `NGINX_MIME_TYPES` if the distribution stores `mime.types` outside the standard location.

## Compare the proposed dashboard vhost

```powershell
$env:BOOT_VHOST = (Resolve-Path '..\dashboard_tree\dashboard_tree_server\deploy\nginx\conf.d\1234_dashbord_tree_vsp_cp.conf').Path
node --test test/e2e_chrome/nginx/boot.test.mjs
Remove-Item Env:BOOT_VHOST
```

The test copies the CP vhost and its sibling `dashboard_tree_site.inc` into the private prefix. It substitutes the listener, document root and two upstream addresses in the vhost. The include supplies the original location, cache and proxy rules. The lab compares this vhost with the supplied [example site](site.conf) under the same [main nginx config](nginx.conf). Production-wide nginx settings and other vhosts are outside this comparison.

The content-hashed Flutter fixture specifically checks `/assets/`. A vhost with only a SPA fallback can return the HTML shell and status 200 for a missing asset. The example's `location ^~ /assets/` returns 404 for missing files and sets immutable caching for successful hashed asset responses. Use this rule for a directory containing content-addressed assets.

## Read the results

| Scenario | Evidence |
| --- | --- |
| Cold and warm | Time from navigation to Flutter's first frame, build ID, start time, duration and wire size for each gzip request. The warm load must avoid downloading the full compressed entrypoint again. |
| Slow download | The relay limits the compressed application entrypoint to 512 KiB/s. A fresh browser must finish the download and paint a frame. |
| Broken connection | At the same rate, the relay closes the socket after 128 KiB and keeps nginx available. The browser must issue a nonzero Range request, receive a matching 206 and finish the same build. |
| HTTP and proxy | The test compares gzip range bytes to the packaged file, checks cache and 404 responses, and calls the stub through nginx. The stub echoes a query at `/api/health` and serves a known body at `/api/files/probe.bin` for full, partial, stale-validator and unsatisfiable requests. |

The automatic relay shapes the selected HTTP body over HTTPS. Only the optional packet test below exercises TCP loss and retransmission across the whole nginx connection. First frame is the end of the measurement. Login and backend business workflows require their own integration tests.

## Add packet loss with Clumsy

1. Choose a free nginx test port. Set `$env:BOOT_PORT = '18443'` and run once with Clumsy stopped to record a baseline.
2. Open `tools\clumsy\clumsy.exe` as administrator. Set the capture filter to `outbound and loopback and tcp and (tcp.SrcPort == 18443 or tcp.DstPort == 18443)`. Use the same port in both places.
3. For a first comparison enable outbound **Lag** at 50 ms and outbound **Drop** at 1%. Click **Start**, rerun the same Node command, and watch the capture indicator during the run. Record the settings with the results. Windows can capture loopback packets twice, so configured lag may be applied twice.
4. Stop capture when the run finishes. Unset the fixed port with `Remove-Item Env:BOOT_PORT`. Compare several runs per setting because random packet loss changes each run.

The direct cold and warm visits measure the packet profile alone. The slow and interrupted visits combine that profile with the deterministic relay. [Clumsy filter and loopback documentation](https://jagt.github.io/clumsy/manual.html)
