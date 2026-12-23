const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');

app.on('window-all-closed', event => event.preventDefault());

app.whenReady().then(async () => {
  // Consume live production options computed from source by the vitest harness (zero dist/ coupling).
  const chromeOptions = JSON.parse(process.env.ARKME_TEST_QUICK_CHROME || 'null');
  const darkBg = process.env.ARKME_TEST_QUICK_BG_DARK;
  const defaultWidth = Number(process.env.ARKME_TEST_QUICK_WIDTH);
  const defaultHeight = Number(process.env.ARKME_TEST_QUICK_HEIGHT);
  assert.deepEqual(chromeOptions, { frame: false });
  assert.equal(darkBg, '#17191d');
  assert.equal(defaultWidth, 460);
  assert.equal(defaultHeight, 640);

  // Shared modal-interactions contract CSS (matching arkme-dsh-plugin src/client/modal-interactions.css)
  const modalCss = `
    :is([role="dialog"], [role="alertdialog"]),
    :is([role="dialog"], [role="alertdialog"]) * {
      -webkit-app-region: no-drag !important;
    }
    :root:has(:is([role="dialog"], [role="alertdialog"]):not([hidden]):not([aria-hidden="true"]):not([data-arkme-drag-safe-floating="true"])) [data-arkme-window-drag-region] {
      -webkit-app-region: no-drag !important;
    }
    :root:has(:is([role="dialog"], [role="alertdialog"]):not([hidden]):not([aria-hidden="true"]):not([data-arkme-drag-safe-floating="true"])) #arkme-mac-window-drag-region {
      display: none !important;
      -webkit-app-region: no-drag !important;
    }
  `;

  // 1. Verify Arko Quick Window pure frameless layout fills 100% height (<= 1px bottom delta),
  //    keeps native header drag active normally, AND locks header drag when a Lightbox modal opens.
  const quickWin = new BrowserWindow({
    width: defaultWidth,
    height: defaultHeight,
    minWidth: 380,
    minHeight: 460,
    show: false,
    ...chromeOptions,
    resizable: true,
    backgroundColor: darkBg,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });

  const quickHtml = `<!doctype html><html><head><style>
    html, body, #arkme-standalone-root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #ffffff; }
    ${modalCss}
  </style></head><body>
    <div id="arkme-standalone-root">
      <div data-arko-companion="true" data-arko-surface="quick-window" style="position:fixed;inset:0;width:100%;height:100%;overflow:hidden;">
        <section role="region" data-arko-floating-panel="true" style="width:100%;height:100%;min-height:0;box-sizing:border-box;overflow:hidden;display:flex;flex-direction:column;background:#f8fafc;">
          <header data-arko-floating-header="true" data-arkme-window-drag-region="quick-window" style="flex-shrink:0;min-height:44px;box-sizing:border-box;padding:10px 14px;display:flex;align-items:center;justify-content:space-between;user-select:none;-webkit-user-select:none;-webkit-app-region:drag;">
            <span id="quick-title">Arko 随身快捷窗</span>
            <div data-arko-no-drag="true" style="display:flex;gap:6px;-webkit-app-region:no-drag;">
              <button id="quick-open-main" type="button" style="-webkit-app-region:no-drag;">完整对话 ↗</button>
              <button id="quick-close" type="button" style="-webkit-app-region:no-drag;">×</button>
            </div>
          </header>
          <div data-arko-messages-scroll="true" style="flex:1;min-height:0;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:10px;">
            <div>随时随地调用你的 Arko</div>
            <button type="button">✦ 结合我最近的记忆，帮我梳理一下今天最重要的事</button>
          </div>
          <form data-arko-composer-form="true" style="flex-shrink:0;padding:8px 12px 10px;display:flex;flex-direction:column;gap:6px;background:#f8fafc;">
            <div style="display:flex;align-items:flex-end;gap:6px;">
              <button type="button" style="width:30px;height:32px;flex-shrink:0;">图</button>
              <button type="button" style="width:30px;height:32px;flex-shrink:0;">夹</button>
              <textarea id="quick-input" rows="1" placeholder="问 Arko，支持粘贴链接或截图" style="flex:1;height:34px;min-height:34px;max-height:112px;overflow-y:hidden;resize:none;padding:7px 10px;font-size:13px;line-height:1.45;box-sizing:border-box;"></textarea>
              <button type="button" style="height:34px;padding:0 13px;flex-shrink:0;">发送</button>
            </div>
          </form>
        </section>
      </div>
    </div>
  </body></html>`;

  await quickWin.loadURL(`data:text/html,${encodeURIComponent(quickHtml)}`);

  for (const [w, h] of [[460, 640], [540, 780], [380, 460]]) {
    quickWin.setContentSize(w, h);
    await new Promise(resolve => setTimeout(resolve, 40));
    const metrics = await quickWin.webContents.executeJavaScript(`(() => {
      const panel = document.querySelector('[data-arko-floating-panel="true"]').getBoundingClientRect();
      const form = document.querySelector('[data-arko-composer-form="true"]').getBoundingClientRect();
      const header = document.querySelector('[data-arko-floating-header="true"]');
      const closeBtn = document.getElementById('quick-close');
      const input = document.getElementById('quick-input');
      return {
        innerHeight: window.innerHeight,
        panelBottom: panel.bottom,
        formBottom: form.bottom,
        headerHeight: header.getBoundingClientRect().height,
        headerDrag: getComputedStyle(header).webkitAppRegion,
        closeDrag: getComputedStyle(closeBtn).webkitAppRegion,
        inputHeight: input.getBoundingClientRect().height,
        inputOverflowY: getComputedStyle(input).overflowY,
      };
    })()`);
    assert.ok(Math.abs(metrics.panelBottom - metrics.innerHeight) <= 1, `panel bottom (${metrics.panelBottom}) must match viewport height (${metrics.innerHeight})`);
    assert.ok(Math.abs(metrics.formBottom - metrics.innerHeight) <= 1, `composer bottom (${metrics.formBottom}) must stick to bottom (${metrics.innerHeight})`);
    assert.ok(metrics.headerHeight >= 36, `quick header must be >=36px, got ${metrics.headerHeight}`);
    assert.equal(metrics.headerDrag, 'drag', 'quick window header must be draggable');
    assert.equal(metrics.closeDrag, 'no-drag', 'quick window buttons must be no-drag');
    assert.equal(metrics.inputHeight, 34);
    assert.equal(metrics.inputOverflowY, 'hidden');
  }

  // Opening full-screen screenshot Lightbox inside quick-window MUST lock header drag region
  const quickLightboxState = await quickWin.webContents.executeJavaScript(`(() => {
    const lb = document.createElement('div');
    lb.id = 'quick-lightbox';
    lb.setAttribute('role', 'dialog');
    lb.setAttribute('aria-modal', 'true');
    document.body.appendChild(lb);
    const during = getComputedStyle(document.querySelector('[data-arko-floating-header="true"]')).webkitAppRegion;
    lb.remove();
    const after = getComputedStyle(document.querySelector('[data-arko-floating-header="true"]')).webkitAppRegion;
    return { during, after };
  })()`);
  assert.equal(quickLightboxState.during, 'no-drag', 'quick-window Lightbox must disable native header drag');
  assert.equal(quickLightboxState.after, 'drag', 'closing Lightbox must restore quick-window header drag');

  quickWin.destroy();

  // 2. Verify main-window production mac-window-drag script under BOTH adapted mode and unadapted fallback mode
  const mainScript = process.env.ARKME_TEST_DRAG_SCRIPT;
  assert.ok(mainScript, 'ARKME_TEST_DRAG_SCRIPT is required');
  const mainWin = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });

  const mainHtml = `<!doctype html><html><head><style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
    ${modalCss}
  </style></head><body>
    <nav id="navigation"></nav>
    <header id="main-header" data-arkme-window-drag-region="conversation" style="height:64px;width:100%;"></header>
    <section id="arko-float" role="dialog" data-arkme-drag-safe-floating="true" style="position:fixed;left:854px;top:84px;width:410px;height:580px;">
      <header id="float-header">Arko</header>
      <button id="float-close">×</button>
    </section>
  </body></html>`;

  await mainWin.loadURL(`data:text/html,${encodeURIComponent(mainHtml)}`);
  await mainWin.webContents.executeJavaScript(mainScript);

  // 2a. Unadapted fallback mode: #arkme-mac-window-drag-region stays visible/drag with safe float,
  //     hides when real modal opens, and restores when real modal closes.
  const fallbackCheck = await mainWin.webContents.executeJavaScript(`(() => {
    const region = document.getElementById('arkme-mac-window-drag-region');
    const safeOnly = { display: getComputedStyle(region).display, drag: getComputedStyle(region).webkitAppRegion };
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    const withModal = { display: getComputedStyle(region).display, drag: getComputedStyle(region).webkitAppRegion };
    modal.remove();
    const afterClose = { display: getComputedStyle(region).display, drag: getComputedStyle(region).webkitAppRegion };
    return { safeOnly, withModal, afterClose };
  })()`);
  assert.notEqual(fallbackCheck.safeOnly.display, 'none', 'fallback drag strip must remain visible when only safe float is open');
  assert.equal(fallbackCheck.safeOnly.drag, 'drag');
  assert.equal(fallbackCheck.withModal.display, 'none', 'fallback drag strip must hide when real modal opens');
  assert.equal(fallbackCheck.withModal.drag, 'no-drag');
  assert.notEqual(fallbackCheck.afterClose.display, 'none', 'fallback drag strip must restore when real modal closes');
  assert.equal(fallbackCheck.afterClose.drag, 'drag');

  // 2b. Adapted conversation mode: main header stays draggable with safe float, locks on real modal, restores on close.
  const adaptedCheck = await mainWin.webContents.executeJavaScript(`(() => {
    document.getElementById('navigation').setAttribute('data-arkme-window-drag-mode', 'conversation');
    const drag = sel => getComputedStyle(document.querySelector(sel)).webkitAppRegion;
    const safeOnly = {
      mainHeader: drag('#main-header'),
      floatPanel: drag('#arko-float'),
      floatHeader: drag('#float-header'),
      floatClose: drag('#float-close'),
      floatTop: document.getElementById('arko-float').getBoundingClientRect().top,
      headerBottom: document.getElementById('main-header').getBoundingClientRect().bottom,
    };
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    const withModal = drag('#main-header');
    modal.remove();
    const afterClose = drag('#main-header');
    return { safeOnly, withModal, afterClose };
  })()`);
  assert.equal(adaptedCheck.safeOnly.mainHeader, 'drag');
  assert.equal(adaptedCheck.safeOnly.floatPanel, 'no-drag');
  assert.equal(adaptedCheck.safeOnly.floatHeader, 'no-drag');
  assert.equal(adaptedCheck.safeOnly.floatClose, 'no-drag');
  assert.ok(adaptedCheck.safeOnly.floatTop >= adaptedCheck.safeOnly.headerBottom + 20);
  assert.equal(adaptedCheck.withModal, 'no-drag');
  assert.equal(adaptedCheck.afterClose, 'drag');

  mainWin.destroy();
  console.log('arko-quick-window-electron passed');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
