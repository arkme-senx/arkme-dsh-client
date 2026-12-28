// Opt-in real Electron boundary & visual verification test for independent MiniApp windows.
// Uses only temporary directories and loopback HTTP servers; leaves zero persistent state.
const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

const clientRoot = path.resolve(__dirname, '../..');
const pluginRoot = process.env.ARKME_PLUGIN_PATH ?? path.resolve(clientRoot, '../arkme-dsh-plugin');
const screenshotDir = process.env.ARKME_E2E_SCREENSHOT_DIR || '';

let mainWin;
let tempDir;
const servers = [];

function buildIsolatedMiniAppHtml(sessionId, title, bodyText, layoutMode) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; padding: 20px; background: #f8fafc; color: #0f172a; }
    .card { border-radius: 14px; border: 1px solid #e2e8f0; background: #fff; padding: 18px; box-shadow: 0 2px 10px rgba(15,23,42,.05); }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #e0f2fe; color: #0369a1; font-size: 11px; font-weight: 600; margin-bottom: 10px; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0 0 12px; color: #475569; font-size: 14px; line-height: 1.5; }
    #status { font-size: 13px; color: #0f766e; font-weight: 600; }
    #viewport { margin-top: 8px; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">${layoutMode === 'responsive' ? '宽屏自适应布局' : '紧凑竖屏布局'}</span>
    <h1>${title}</h1>
    <p>${bodyText}</p>
    <div id="status">Booting...</div>
    <div id="viewport"></div>
  </div>
  <script>
    (function () {
      const sid = ${JSON.stringify(sessionId)};
      function updateViewport() {
        document.getElementById('viewport').textContent = 'Viewport: ' + window.innerWidth + ' x ' + window.innerHeight + 'px';
      }
      updateViewport();
      window.addEventListener('resize', updateViewport);
      window.addEventListener('message', function (ev) {
        if (ev.data && ev.data.__arkme_miniapp_host_meta__) {
          document.getElementById('status').textContent = 'Bridge Active · sizeMode=' + ev.data.sizeMode;
        }
      });
      window.parent.postMessage({
        __arkme_miniapp_ui__: true,
        sessionId: sid,
        method: 'mp.ui.setTitle',
        params: { title: ${JSON.stringify(title + ' · 运行中')} },
      }, '*');
      window.parent.postMessage({
        __arkme_miniapp_bridge_req__: true,
        sessionId: sid,
        envelope: { v: 1, type: 'request', id: 'req-ready', source: 'web', target: 'host', method: 'ready', payload: {} },
      }, '*');
      document.getElementById('status').textContent = 'Bridge Ready · Sandbox Isolated';
    })();
  </script>
</body>
</html>`;
}

async function waitFor(fn, timeoutMs = 12_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw lastError ?? new Error(`Timed out after ${timeoutMs}ms`);
}

(async () => {
  // Prevent Electron's default window-all-closed quit(0) from racing cleanup(1) on test failure.
  app.on('window-all-closed', () => {});
  tempDir = await mkdtemp(path.join(tmpdir(), 'arkme-miniapp-window-e2e-'));
  app.setPath('userData', path.join(tempDir, 'browser'));
  await app.whenReady();

  const { installMiniAppWindowIpc } = await import(pathToFileURL(path.join(clientRoot, 'dist/miniapp-window-ipc.js')).href);

  for (const [channel, value] of [
    ['arkme-session-selection:bootstrap', null],
    ['arkme-runtime:page-ready-nonce', null],
    ['arkme-desktop:branding-snapshot', null],
    ['arkme-device-lock:available', false],
    ['arkme-runtime:harness-version', 'e2e-smoke'],
    ['arkme-app-update:app-version', '3.0.45-e2e'],
    ['arkme-app-update:app-version-code', 323],
    ['arkme-desktop:attention-capabilities', { schemaVersion: 1, notificationShow: false, notificationPermission: 'denied', badgeMode: 'none' }],
    ['arkme:desktop-notification:permission-state', false],
    ['arkme-desktop:presentation-preferences', null],
    ['arkme-desktop-engine:get-state', { upright: true, status: 'ready', lazy: false, warmupScheduled: false }],
  ]) {
    ipcMain.on(channel, event => { event.returnValue = value; });
  }
  for (const channel of ['arkme-app-update:notice', 'arkme-app-update:status', 'arkme:runtime-update-notice:snapshot']) {
    ipcMain.handle(channel, () => null);
  }

  const standaloneShellJs = fs.readFileSync(path.join(pluginRoot, 'lib/standalone-shell.js'), 'utf8');
  const standaloneShellCssPath = path.join(pluginRoot, 'lib/standalone-shell.css');
  const standaloneShellCss = fs.existsSync(standaloneShellCssPath) ? fs.readFileSync(standaloneShellCssPath, 'utf8') : '';
  const standaloneChunksDir = path.join(pluginRoot, 'lib/standalone-chunks');

  const closedCalls = [];
  const visitOpenCalls = [];
  let webOrigin = '';
  let webPort = 0;

  // 1. Main standalone web server (same origin for mainWindow & ?arkmeMiniApp=1 child windows)
  const webServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', webOrigin || 'http://127.0.0.1');
    if (reqUrl.pathname === '/arkme-standalone/shell.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(standaloneShellJs);
      return;
    }
    if (reqUrl.pathname === '/arkme-standalone/shell.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(standaloneShellCss);
      return;
    }
    if (reqUrl.pathname.startsWith('/arkme-standalone/standalone-chunks/')) {
      const file = path.basename(reqUrl.pathname);
      const full = path.join(standaloneChunksDir, file);
      if (fs.existsSync(full)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(full));
        return;
      }
      res.writeHead(404).end();
      console.error('E2E 404 chunk:', reqUrl.pathname);
      return;
    }
    if (reqUrl.pathname === '/arkme-self/api' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const op = parsed.operation;
      const params = parsed.params || {};
      let result = null;
      if (op === 'auth.status') {
        result = { status: 'authenticated', environment: 'prod', userId: 11, nickname: 'Tison' };
      } else if (op === 'auth.config') {
        result = { environment: 'prod', displayTimeZone: 'Asia/Shanghai' };
      } else if (op === 'miniapps.desktop.visit-open') {
        visitOpenCalls.push(params);
        result = { opened: true, visitId: params.visitId };
      } else if (op === 'miniapps.desktop.close') {
        closedCalls.push(params);
        result = { closed: true, visitId: params.visitId };
      } else if (op === 'miniapps.desktop.bridge') {
        result = { reply: { v: 1, type: 'response', id: params.envelope?.id ?? 'r', source: 'host', target: 'web', method: params.envelope?.method ?? 'ready', result: { ok: true, data: {}, error: null, meta: {} } } };
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, value: result }));
      return;
    }
    if (reqUrl.searchParams.get('arkmeMiniApp') === '1') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>即我</title>
  ${standaloneShellCss ? '<link rel="stylesheet" href="/arkme-standalone/shell.css" />' : ''}
</head>
<body>
  <div id="arkme-standalone-root"></div>
  <script type="module" src="/arkme-standalone/shell.js"></script>
</body>
</html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>即我主窗口</title>
<style>body{margin:0;padding:24px;font-family:-apple-system,sans-serif;background:#fff;color:#0f172a;}button{padding:10px 16px;font-size:14px;border-radius:8px;border:1px solid #cbd5e1;background:#f8fafc;cursor:pointer;}#badge{margin-top:14px;color:#0f766e;font-weight:600;}</style>
</head>
<body>
  <h2>即我主窗口 · 其他功能区（无遮罩阻塞）</h2>
  <p>打开小程序后，主窗口依然可以自由切换对话、录音、市集与设置。</p>
  <button id="main-work-btn" type="button">主窗口功能交互测试</button>
  <div id="badge">已点击次数：<span id="click-count">0</span></div>
  <div id="prefill-log"></div>
  <div id="closed-log"></div>
  <script>
    let count = 0;
    window.__prefills = [];
    window.__closedEvents = [];
    document.getElementById('main-work-btn').addEventListener('click', () => {
      count += 1;
      document.getElementById('click-count').textContent = String(count);
    });
    window.arkmeMiniApp.onPrefillArko((payload) => {
      window.__prefills.push(payload);
      document.getElementById('prefill-log').textContent = payload.prompt;
    });
    window.arkmeMiniApp.onClosed((payload) => {
      window.__closedEvents.push(payload);
      document.getElementById('closed-log').textContent = payload.sessionId;
    });
  </script>
</body>
</html>`);
  });

  await new Promise(resolve => webServer.listen(0, '127.0.0.1', resolve));
  servers.push(webServer);
  webPort = webServer.address().port;
  webOrigin = `http://127.0.0.1:${webPort}`;

  // 2. Isolated loopback preview server mirroring ArkmeDesktopMiniAppRuntime CSP & sec-fetch-dest=iframe
  const previewPages = new Map();
  let iframeRequestsServed = 0;
  const isolatedServer = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.headers['sec-fetch-dest'] && req.headers['sec-fetch-dest'] !== 'iframe') {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Top-level navigation forbidden');
      return;
    }
    const html = previewPages.get(reqUrl.pathname);
    if (!html) {
      res.writeHead(404).end('Not found');
      return;
    }
    iframeRequestsServed += 1;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'self' 'unsafe-inline'; frame-ancestors http://127.0.0.1:${webPort} http://localhost:${webPort};`,
    });
    res.end(html);
  });
  await new Promise(resolve => isolatedServer.listen(0, '127.0.0.1', resolve));
  servers.push(isolatedServer);
  const isolatedPort = isolatedServer.address().port;

  previewPages.set('/miniapp-preview/sess-e2e-a/index.html', buildIsolatedMiniAppHtml(
    'sess-e2e-a',
    '团队作战看板',
    '宽屏自适应小程序，正在独立 Electron 窗口中运行，主窗口可并行操作其他功能。',
    'responsive',
  ));
  previewPages.set('/miniapp-preview/sess-e2e-b/index.html', buildIsolatedMiniAppHtml(
    'sess-e2e-b',
    '饮水打卡助手',
    '紧凑竖屏小程序，可无损切换宽屏，切换窗口尺寸不会重载 iframe。',
    'compact',
  ));

  const sessionA = {
    sessionId: 'sess-e2e-a',
    extensionId: 'mp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    name: '团队作战看板',
    version: '1.0.0',
    sourceKind: 'cloud',
    previewUrl: `http://127.0.0.1:${isolatedPort}/miniapp-preview/sess-e2e-a/index.html`,
    permissions: [],
    grantedPermissions: [],
    grantsConfirmed: true,
    display: { layout: 'responsive', theme: 'light' },
  };
  const sessionB = {
    sessionId: 'sess-e2e-b',
    extensionId: 'mp-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    name: '饮水打卡助手',
    version: '1.0.0',
    sourceKind: 'cloud',
    previewUrl: `http://127.0.0.1:${isolatedPort}/miniapp-preview/sess-e2e-b/index.html`,
    permissions: [],
    grantedPermissions: [],
    grantsConfirmed: true,
    display: { layout: 'compact', orientation: 'portrait', theme: 'light' },
  };

  let guardBlocked = null;
  const miniAppWindows = installMiniAppWindowIpc({
    main: () => mainWin,
    origin: () => webOrigin,
    scope: () => 'e2e-scope-1',
    preload: () => path.join(clientRoot, 'dist/preload.cjs'),
    appName: () => '即我',
    canOpen: () => guardBlocked ? { ok: false, reason: guardBlocked } : { ok: true },
  });

  mainWin = new BrowserWindow({
    width: 960,
    height: 640,
    show: true,
    webPreferences: {
      preload: path.join(clientRoot, 'dist/preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  const preloadErrors = [];
  mainWin.webContents.on('preload-error', (_event, file, error) => preloadErrors.push(`${file}: ${error.message}`));
  await mainWin.loadURL(`${webOrigin}/`);

  assert.equal(await mainWin.webContents.executeJavaScript(`window.arkmeMiniApp.account('prod:11')`), true);

  // 1. Open MiniApp A (responsive wide, unified-v1 chrome) in a NEW Electron window (new comfortable default 1096x796)
  await mainWin.webContents.executeJavaScript(`window.arkmeMiniApp.open(${JSON.stringify({
    accountKey: 'prod:11',
    windowKey: 'cloud:prod:11:mp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:',
    sessionId: sessionA.sessionId,
    extensionId: sessionA.extensionId,
    title: sessionA.name,
    shareUrl: 'https://jotmo.cc/share/e2e-wide',
    session: sessionA,
    initialBounds: { width: 1096, height: 796, maximized: false },
    preferredChrome: 'unified-v1',
  })})`);

  const visibleWindows = () => BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && w.isVisible());
  const allAfterA = visibleWindows();
  assert.equal(allAfterA.length, 2, 'Opening MiniApp A must create a 2nd visible independent BrowserWindow');
  const winA = allAfterA.find(w => w.id !== mainWin.id);
  assert.ok(winA, 'MiniApp A window must exist');
  winA.webContents.on('console-message', (_ev, level, message) => {
    if (level >= 2) console.error('winA console:', level, message);
  });

  try {
    await waitFor(async () => {
      return await winA.webContents.executeJavaScript(`(() => {
        const shell = document.querySelector('[data-miniapp-player="desktop"]');
        const iframe = document.querySelector('iframe');
        return Boolean(shell && shell.getAttribute('data-miniapp-presentation') === 'window' && iframe);
      })()`);
    }, 10_000);
  } catch (err) {
    const diag = await winA.webContents.executeJavaScript(`({ url: location.href, html: document.body.innerHTML.slice(0, 600), hasBridge: Boolean(window.arkmeMiniApp) })`);
    console.error('winA timeout diag:', diag);
    throw err;
  }

  // Verify iframe loaded across isolated loopback origin with CSP frame-ancestors AND updated native title via mp.ui.setTitle!
  await waitFor(async () => winA.getTitle().includes('团队作战看板 · 运行中'), 8_000);
  assert.ok(iframeRequestsServed >= 1, 'Sandboxed iframe must load from isolated loopback preview server');
  assert.ok(visitOpenCalls.some(c => c.sessionId === sessionA.sessionId), 'visit-open must be called for MiniApp A');

  // Verify unified single-row 36px chrome on macOS/Windows (native 34px on Linux)
  const expectedChromeMode = process.platform === 'darwin' ? 'unified-mac' : process.platform === 'win32' ? 'unified-win' : 'native';
  const expectedHeaderHeight = expectedChromeMode === 'native' ? 34 : 36;
  const headerMetricsA = await winA.webContents.executeJavaScript(`(() => {
    const h = document.querySelector('[data-miniapp-window-header="true"]');
    const rect = h ? h.getBoundingClientRect() : null;
    const iframeRect = document.querySelector('iframe')?.getBoundingClientRect() ?? null;
    return {
      mode: h?.getAttribute('data-miniapp-chrome-mode'),
      dragActive: h?.getAttribute('data-drag-active'),
      height: rect ? Math.round(rect.height) : -1,
      iframeTop: iframeRect ? Math.round(iframeRect.top) : -1,
    };
  })()`);
  assert.equal(headerMetricsA.mode, expectedChromeMode, `Expected unified chrome mode ${expectedChromeMode}, got ${JSON.stringify(headerMetricsA)}`);
  assert.equal(headerMetricsA.height, expectedHeaderHeight, `Expected single-row header height ${expectedHeaderHeight}px, got ${JSON.stringify(headerMetricsA)}`);
  assert.equal(headerMetricsA.iframeTop, expectedHeaderHeight, `Expected iframe to start directly at y=${expectedHeaderHeight}px without double header`);
  if (expectedChromeMode !== 'native') {
    assert.equal(headerMetricsA.dragActive, 'true', 'Unified header must enable drag region');
  }

  // Prove main window stays 100% unobstructed and interactive while MiniApp A is open!
  await mainWin.webContents.executeJavaScript(`document.getElementById('main-work-btn').click(); document.getElementById('main-work-btn').click();`);
  const mainClicks = await mainWin.webContents.executeJavaScript(`document.getElementById('click-count').textContent`);
  assert.equal(mainClicks, '2', 'Main window controls must remain fully interactive while MiniApp window is open');
  assert.equal(await mainWin.webContents.executeJavaScript(`document.querySelector('[aria-modal="true"]')`), null, 'Main window must have zero modal backdrop');

  // 1b. Resize MiniApp A in desktop mode (e.g. 860x620) -> switch to phone mode -> switch back to desktop mode:
  //     must restore the user's adjusted 860x620 size (never snap back to 1096x796 / 1396x936) and never reload iframe!
  await winA.webContents.executeJavaScript(`window.__iframeRefA = document.querySelector('iframe')`);
  winA.setBounds({ ...winA.getBounds(), width: 860, height: 620 });
  await waitFor(async () => {
    const b = winA.getBounds();
    return Math.abs(b.width - 860) <= 4 && Math.abs(b.height - 620) <= 4;
  }, 5_000);
  // Wait past resize debounce so user resize is recorded cleanly, then toggle Desktop -> Phone -> Desktop
  await new Promise(resolve => setTimeout(resolve, 320));
  const liveBeforePhone = await winA.webContents.executeJavaScript(`window.arkmeMiniApp.getBounds()`);
  assert.ok(liveBeforePhone && Math.abs(liveBeforePhone.width - 860) <= 4 && Math.abs(liveBeforePhone.height - 620) <= 4, `getBounds() must report 860x620, got ${JSON.stringify(liveBeforePhone)}`);
  await winA.webContents.executeJavaScript(`document.querySelector('[data-miniapp-size-btn="compact"]')?.click()`);
  await waitFor(async () => winA.getBounds().width <= 500, 5_000);
  await new Promise(resolve => setTimeout(resolve, 150));
  await winA.webContents.executeJavaScript(`document.querySelector('[data-miniapp-size-btn="wide"]')?.click()`);
  await waitFor(async () => {
    const b = winA.getBounds();
    return Math.abs(b.width - 860) <= 4 && Math.abs(b.height - 620) <= 4;
  }, 5_000);
  assert.equal(await winA.webContents.executeJavaScript(`document.querySelector('iframe') === window.__iframeRefA`), true, 'Desktop -> Phone -> Desktop toggle must preserve iframe node');

  // 2. Wait for warm standby window to pre-warm in background, record its native BrowserWindow id,
  //    then open MiniApp B and assert it deterministically CLAIMS the warm standby window (zero cold BrowserWindow spawn)!
  await waitFor(async () => miniAppWindows.hasStandby, 5_000);
  const hiddenStandbyWin = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && !w.isVisible() && w.id !== mainWin.id && w.id !== winA.id);
  assert.ok(hiddenStandbyWin, 'A hidden warm standby BrowserWindow must exist once hasStandby is true');
  const expectedWarmId = hiddenStandbyWin.id;

  const warmOpenT0 = Date.now();
  await mainWin.webContents.executeJavaScript(`window.arkmeMiniApp.open(${JSON.stringify({
    accountKey: 'prod:11',
    windowKey: 'cloud:prod:11:mp-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:',
    sessionId: sessionB.sessionId,
    extensionId: sessionB.extensionId,
    title: sessionB.name,
    shareUrl: 'https://jotmo.cc/share/e2e-compact',
    session: sessionB,
    initialBounds: { width: 436, height: 856, maximized: false },
    preferredChrome: 'unified-v1',
  })})`);
  const warmOpenMs = Date.now() - warmOpenT0;
  assert.equal(visibleWindows().length, 3, 'Multiple MiniApps must be able to run simultaneously in independent windows');
  const winB = visibleWindows().find(w => w.id !== mainWin.id && w.id !== winA.id);
  assert.ok(winB, 'MiniApp B window must exist');
  assert.equal(winB.id, expectedWarmId, `MiniApp B must deterministically claim warm standby window #${expectedWarmId} (got #${winB.id})`);
  console.log(`E2E warm standby hit verified: claimed BrowserWindow #${winB.id} in ${warmOpenMs}ms`);

  await waitFor(async () => winB.getTitle().includes('饮水打卡助手 · 运行中'), 12_000);

  // Verify narrow compact window stays strictly single-row (36px, NEVER wraps!)
  const headerMetricsB = await winB.webContents.executeJavaScript(`(() => {
    const h = document.querySelector('[data-miniapp-window-header="true"]');
    const rect = h ? h.getBoundingClientRect() : null;
    return {
      mode: h?.getAttribute('data-miniapp-chrome-mode'),
      density: h?.getAttribute('data-miniapp-header-density'),
      height: rect ? Math.round(rect.height) : -1,
    };
  })()`);
  assert.equal(headerMetricsB.mode, expectedChromeMode);
  assert.equal(headerMetricsB.density, 'narrow');
  assert.equal(headerMetricsB.height, expectedHeaderHeight, `Compact 436px window header must never wrap; got ${JSON.stringify(headerMetricsB)}`);

  // Focus dedup check: focusExisting for MiniApp A returns true without spawning a 4th visible window
  const focusedA = await mainWin.webContents.executeJavaScript(`window.arkmeMiniApp.focusExisting('prod:11', 'cloud:prod:11:mp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:')`);
  assert.equal(focusedA, true);
  assert.equal(visibleWindows().length, 3);

  // Capture screenshots for visual verification if requested
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 400));
    const imgMain = await mainWin.webContents.capturePage();
    const imgA = await winA.webContents.capturePage();
    const imgB = await winB.webContents.capturePage();
    await writeFile(path.join(screenshotDir, 'e2e-main-window.png'), imgMain.toPNG());
    await writeFile(path.join(screenshotDir, 'e2e-miniapp-a-wide.png'), imgA.toPNG());
    await writeFile(path.join(screenshotDir, 'e2e-miniapp-b-compact.png'), imgB.toPNG());

    // Also capture overflow menu open on wide window & close it afterwards
    await winA.webContents.executeJavaScript(`document.querySelector('[data-miniapp-more-menu-trigger="true"]')?.click()`);
    await new Promise(resolve => setTimeout(resolve, 200));
    const imgMenu = await winA.webContents.capturePage();
    await writeFile(path.join(screenshotDir, 'e2e-miniapp-a-menu.png'), imgMenu.toPNG());
    await winA.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await new Promise(resolve => setTimeout(resolve, 150));
  }

  // 3. Test lossless resize in MiniApp B (compact -> try wide): OS window widens, exact same iframe node preserved!
  const widthBefore = winB.getBounds().width;
  await winB.webContents.executeJavaScript(`(() => {
    window.__iframeRefBefore = document.querySelector('iframe');
    const btn = document.querySelector('[data-miniapp-size-btn="wide"]');
    if (!btn) throw new Error('Missing try-wide button');
    btn.click();
  })()`);
  await waitFor(async () => winB.getBounds().width > widthBefore + 100, 5_000);
  const iframePreserved = await winB.webContents.executeJavaScript(`document.querySelector('iframe') === window.__iframeRefBefore`);
  assert.equal(iframePreserved, true, 'Switching from compact to wide in native window must NEVER reload iframe');

  // 4. Test Arko upgrade prefill from MiniApp B -> mainWindow receives prefill & MiniApp B closes cleanly!
  await winB.webContents.executeJavaScript(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent && b.textContent.includes('升级宽屏'));
    if (!btn) throw new Error('Missing upgrade-wide button');
    btn.click();
  })()`);
  await waitFor(async () => {
    const prefills = await mainWin.webContents.executeJavaScript(`window.__prefills`);
    return Array.isArray(prefills) && prefills.length === 1 && prefills[0].prompt.includes('responsive_layout_v1');
  }, 5_000);
  await waitFor(async () => winB.isDestroyed() && visibleWindows().length === 2, 5_000);
  await waitFor(async () => {
    const closedEvents = await mainWin.webContents.executeJavaScript(`window.__closedEvents`);
    return closedEvents.some(e => e.sessionId === sessionB.sessionId && typeof e.visitId === 'string');
  }, 5_000);

  // 5. Test security guards: device-lock blocks opening new windows, blocks child prefill-arko, AND suppresses managed shortcuts
  const primaryModifier = process.platform === 'darwin' ? 'meta' : 'control';
  // 5a. Before lock: real before-input-event shortcuts (Cmd/Ctrl+, and Cmd/Ctrl+R) work cleanly without reloading outer host page
  await winA.webContents.executeJavaScript(`window.__outerBootMarker = 'alive-v1'`);
  winA.focus();
  winA.webContents.sendInputEvent({ type: 'keyDown', keyCode: ',', modifiers: [primaryModifier] });
  winA.webContents.sendInputEvent({ type: 'keyUp', keyCode: ',', modifiers: [primaryModifier] });
  await waitFor(async () => await winA.webContents.executeJavaScript(`Boolean(document.querySelector('[data-miniapp-settings-panel="true"]'))`), 5_000);
  // Close settings via same shortcut
  winA.webContents.sendInputEvent({ type: 'keyDown', keyCode: ',', modifiers: [primaryModifier] });
  winA.webContents.sendInputEvent({ type: 'keyUp', keyCode: ',', modifiers: [primaryModifier] });
  await waitFor(async () => await winA.webContents.executeJavaScript(`!document.querySelector('[data-miniapp-settings-panel="true"]')`), 5_000);

  // Cmd/Ctrl+R reloads ONLY the sandboxed iframe (outer page marker survives!)
  const iframeSrcBeforeShortcutReload = await winA.webContents.executeJavaScript(`document.querySelector('iframe')?.getAttribute('src')`);
  winA.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'R', modifiers: [primaryModifier] });
  winA.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'R', modifiers: [primaryModifier] });
  await waitFor(async () => {
    const srcNow = await winA.webContents.executeJavaScript(`document.querySelector('iframe')?.getAttribute('src')`);
    return Boolean(srcNow && srcNow !== iframeSrcBeforeShortcutReload);
  }, 5_000);
  assert.equal(await winA.webContents.executeJavaScript(`window.__outerBootMarker`), 'alive-v1', 'Cmd/Ctrl+R must reload only sandboxed iframe, never outer shell document');

  // 5a-2. Old-plugin compatibility quadrant: opening without preferredChrome must fall back to native chrome (34px) and NOT intercept Cmd/Ctrl+,
  await mainWin.webContents.executeJavaScript(`window.arkmeMiniApp.open(${JSON.stringify({
    accountKey: 'prod:11',
    windowKey: 'cloud:prod:11:mp-legacy-no-chrome:',
    sessionId: sessionB.sessionId,
    extensionId: sessionB.extensionId,
    title: '旧插件兼容窗',
    session: sessionB,
    initialBounds: { width: 436, height: 856, maximized: false },
  })})`);
  const winLegacy = visibleWindows().find(w => w.id !== mainWin.id && w.id !== winA.id);
  assert.ok(winLegacy, 'Legacy compatibility window must open');
  await waitFor(async () => await winLegacy.webContents.executeJavaScript(`Boolean(document.querySelector('[data-miniapp-window-header="true"]'))`), 8_000);
  const legacyMetrics = await winLegacy.webContents.executeJavaScript(`(() => {
    const h = document.querySelector('[data-miniapp-window-header="true"]');
    return { mode: h?.getAttribute('data-miniapp-chrome-mode'), dragActive: h?.getAttribute('data-drag-active'), height: Math.round(h?.getBoundingClientRect().height ?? -1) };
  })()`);
  assert.equal(legacyMetrics.mode, 'native', `Omitting preferredChrome must keep native window chrome, got ${JSON.stringify(legacyMetrics)}`);
  assert.equal(legacyMetrics.dragActive, 'false');
  assert.equal(legacyMetrics.height, 34);
  winLegacy.close();
  await waitFor(async () => winLegacy.isDestroyed() && visibleWindows().length === 2, 5_000);

  guardBlocked = '设备已锁定，请解锁后再打开小程序';
  const lockBlockedErr = await mainWin.webContents.executeJavaScript(`window.arkmeMiniApp.open(${JSON.stringify({
    accountKey: 'prod:11',
    windowKey: 'cloud:prod:11:mp-locked:',
    sessionId: sessionB.sessionId,
    extensionId: sessionB.extensionId,
    title: sessionB.name,
    session: sessionB,
  })}).then(() => null, e => String(e.message || e))`);
  assert.ok(lockBlockedErr && lockBlockedErr.includes('设备已锁定'), `Expected device lock rejection, got: ${lockBlockedErr}`);
  const prefillWhileLocked = await winA.webContents.executeJavaScript(`window.arkmeMiniApp.prefillArko('should-be-blocked-while-locked')`);
  assert.equal(prefillWhileLocked, false, 'Child prefillArko must be rejected while device is locked');
  // While locked: Cmd/Ctrl+,, Cmd/Ctrl+R, and Cmd/Ctrl+Shift+R must all be suppressed (neither opens settings nor reloads iframe/outer host)
  const iframeSrcWhileLocked = await winA.webContents.executeJavaScript(`document.querySelector('iframe')?.getAttribute('src')`);
  winA.webContents.sendInputEvent({ type: 'keyDown', keyCode: ',', modifiers: [primaryModifier] });
  winA.webContents.sendInputEvent({ type: 'keyUp', keyCode: ',', modifiers: [primaryModifier] });
  winA.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'R', modifiers: [primaryModifier] });
  winA.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'R', modifiers: [primaryModifier] });
  winA.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'R', modifiers: [primaryModifier, 'shift'] });
  winA.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'R', modifiers: [primaryModifier, 'shift'] });
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(await winA.webContents.executeJavaScript(`Boolean(document.querySelector('[data-miniapp-settings-panel="true"]'))`), false, 'Locked window must not open settings via Cmd/Ctrl+,');
  assert.equal(await winA.webContents.executeJavaScript(`document.querySelector('iframe')?.getAttribute('src')`), iframeSrcWhileLocked, 'Locked window must not reload iframe via Cmd/Ctrl+R or Shift+R');
  assert.equal(await winA.webContents.executeJavaScript(`window.__outerBootMarker`), 'alive-v1', 'Locked window must not bypass guard via native reload or forceReload');
  guardBlocked = null;

  // 5b. Negative IPC sender-authority checks: child window must NEVER call main-only account() or opener-only open()
  const childSetAccount = await winA.webContents.executeJavaScript(`window.arkmeMiniApp.account('prod:99')`);
  assert.equal(childSetAccount, false, 'Child miniapp window must be denied calling account()');
  const childOpenErr = await winA.webContents.executeJavaScript(`window.arkmeMiniApp.open(${JSON.stringify({
    accountKey: 'prod:11',
    windowKey: 'cloud:prod:11:mp-untrusted:',
    sessionId: sessionB.sessionId,
    extensionId: sessionB.extensionId,
    title: sessionB.name,
    session: sessionB,
  })}).then(() => null, e => String(e.message || e))`);
  assert.ok(childOpenErr && childOpenErr.includes('Untrusted miniapp opener'), `Child miniapp window must be rejected from open(), got: ${childOpenErr}`);

  // 6. Test account switch automatically invalidates and closes MiniApp A + any hidden standby window + emits closed event
  assert.equal(miniAppWindows.size, 1);
  await mainWin.webContents.executeJavaScript(`window.arkmeMiniApp.account('prod:99')`);
  await waitFor(async () => winA.isDestroyed() && visibleWindows().length === 1 && miniAppWindows.size === 0 && !miniAppWindows.hasStandby, 5_000);
  await waitFor(async () => {
    const closedEvents = await mainWin.webContents.executeJavaScript(`window.__closedEvents`);
    return closedEvents.some(e => e.sessionId === sessionA.sessionId);
  }, 5_000);

  assert.deepEqual(preloadErrors, []);
  console.log('PASS: real Electron independent MiniApp windows (multi-window, non-blocking main window, sandbox iframe + CSP + mp.ui.setTitle, lossless OS resize, Arko prefill roundtrip, device-lock guard, account switch invalidation)');
})().then(() => cleanup(0), error => {
  console.error(error instanceof Error ? error.stack : error);
  cleanup(1);
});

async function cleanup(code) {
  for (const w of BrowserWindow.getAllWindows()) {
    try { if (!w.isDestroyed()) w.destroy(); } catch {}
  }
  for (const s of servers) {
    try {
      s.closeAllConnections();
      await new Promise(resolve => s.close(resolve));
    } catch {}
  }
  if (tempDir) {
    try { await rm(tempDir, { recursive: true, force: true }); } catch {}
  }
  app.exit(code);
}
