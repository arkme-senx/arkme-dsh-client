const { app, BrowserWindow, ipcMain, nativeImage } = require("electron");
const path = require("node:path");
const { mkdtempSync } = require("node:fs");
const os = require("node:os");
const isolatedPreloadProfile = mkdtempSync(path.join(os.tmpdir(), "arkme-preload-smoke-"));
app.setPath("userData", isolatedPreloadProfile);
app.setPath("sessionData", path.join(isolatedPreloadProfile, "session"));
const { pathToFileURL } = require("node:url");
const { inflateSync } = require("node:zlib");

const preloadPath = process.argv[2];

if (!preloadPath) {
  throw new Error("Usage: electron scripts/preload-smoke.cjs <preload-path>");
}

app.whenReady().then(async () => {
  let window;
  let exitCode = 0;
  try {
    const { createWindowsBadgeDotImage } = await import(pathToFileURL(path.join(
      path.dirname(preloadPath),
      "windows-badge-icon.js"
    )).href);
    const badgeDot = createWindowsBadgeDotImage(nativeImage);
    const badgeDotSize = badgeDot.getSize();
    if (badgeDot.isEmpty() || badgeDotSize.width !== 16 || badgeDotSize.height !== 16) {
      throw new Error(`Windows badge dot is invalid: ${JSON.stringify(badgeDotSize)}`);
    }
    const decodedBadgeDot = decodeRgbaPng(badgeDot.toPNG());
    if (
      decodedBadgeDot.alphaAt(0, 0) !== 0
      || decodedBadgeDot.alphaAt(15, 15) !== 0
      || decodedBadgeDot.alphaAt(8, 8) === 0
    ) {
      throw new Error("Windows badge dot must decode as a red circle on a transparent canvas");
    }
    // This data: document is not an armed Harness trial. Its readiness bridge
    // must be present but must not receive a main-owned document nonce.
    ipcMain.on("arkme-session-selection:bootstrap", event => { event.returnValue = null; });
    ipcMain.on("arkme-runtime:page-ready-nonce", event => { event.returnValue = null; });
    ipcMain.on("arkme-desktop:branding-snapshot", event => { event.returnValue = null; });
    ipcMain.on("arkme-device-lock:available", event => { event.returnValue = false; });
    ipcMain.on("arkme-runtime:harness-version", event => {
      event.returnValue = "preload-smoke";
    });
    ipcMain.on("arkme-app-update:app-version", event => {
      event.returnValue = "1.2.3-smoke";
    });
    ipcMain.on("arkme-app-update:app-version-code", event => {
      event.returnValue = 277;
    });
    ipcMain.on("arkme-desktop:attention-capabilities", event => {
      event.returnValue = {
        schemaVersion: 1,
        notificationShow: true,
        notificationPermission: "granted",
        badgeMode: "count"
      };
    });
    ipcMain.on("arkme:desktop-notification:permission-state", event => {
      event.returnValue = true;
    });
    ipcMain.on("arkme-desktop-engine:get-state", event => {
      event.returnValue = {
        upright: true,
        status: "idle",
        lazy: false,
        warmupScheduled: true
      };
    });
    ipcMain.handle("arkme:runtime-update-notice:snapshot", () => null);
    const manualUpdate = process.env.ARKME_TEST_MANUAL_UPDATE === "1";
    const updateActions = [];
    if (manualUpdate) {
      for (const action of ["open-website", "collapse"]) {
        ipcMain.handle(`arkme-app-update:${action}`, () => { updateActions.push(action); return true; });
      }
    }
    ipcMain.handle("arkme-app-update:notice", () => ({
      schemaVersion: 1,
      revision: 1,
      expanded: manualUpdate,
      state: {
        status: manualUpdate ? "available" : "current",
        ...(manualUpdate ? { latestVersion: "3.0.26", latestVersionCode: 304, error: "当前安装需要使用完整安装包更新。请前往官网下载后运行安装程序。" } : {}),
        currentVersion: "1.2.3-smoke",
        currentVersionCode: 1,
        canAutoInstall: false
      },
      websiteOpening: false
    }));
    window = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: preloadPath,
        sandbox: true,
        webSecurity: true,
      },
    });

    const preloadErrors = [];
    window.webContents.on("preload-error", (_event, path, error) => {
      preloadErrors.push(`${path}: ${error.stack ?? error.message}`);
    });
    await window.loadURL("data:text/html,<title>Arkme preload smoke</title>");

    const result = await window.webContents.executeJavaScript(`({
      present: window.arkmeDesktop?.startupAuthGate === true,
      readinessBridgeAvailable: typeof window.arkmeDesktop?.notifyHarnessReady === "function",
      frozen: Object.isFrozen(window.arkmeDesktop),
      attentionFrozen: Object.isFrozen(window.arkmeDesktop?.attention),
      notificationFacadeFrozen: Object.isFrozen(window.arkmeDesktopNotifications),
      notificationPermission: window.arkmeDesktopNotifications?.permission?.(),
      notificationPermissionRequestAvailable: typeof window.arkmeDesktopNotifications?.requestPermission === "function",
      notificationPermissionRefreshAvailable: typeof window.arkmeDesktopNotifications?.refreshPermission === "function",
      notificationSettingsAvailable: typeof window.arkmeDesktopNotifications?.openSettings === "function",
      notificationPermissionSubscriptionAvailable: typeof window.arkmeDesktopNotifications?.onPermissionChanged === "function",
      badgeMode: window.arkmeDesktop?.attention?.badgeMode,
      harnessVersion: window.arkmeDesktop?.harnessVersion,
      appUpdateUi: window.arkmeDesktop?.appUpdateUi,
      appVersion: window.arkmeDesktop?.appVersion,
      appUpdateBridgeFrozen: Object.isFrozen(window.arkmeDesktop?.update),
      appUpdateOpenAvailable: typeof window.arkmeDesktop?.update?.open === "function",
      appUpdateSubscriptionAvailable: typeof window.arkmeDesktop?.update?.onChanged === "function",
      appUpdateShowInFolderAbsent: !("showInFolder" in (window.arkmeDesktop?.update ?? {})),
      desktopEngineFrozen: Object.isFrozen(window.arkmeDesktopEngine),
      desktopEngineState: window.arkmeDesktopEngine?.getState?.(),
      desktopEngineControlsAvailable: typeof window.arkmeDesktopEngine?.onState === "function"
        && typeof window.arkmeDesktopEngine?.start === "function"
        && typeof window.arkmeDesktopEngine?.restart === "function"
        && typeof window.arkmeDesktopEngine?.repairSafeMode === "function"
        && typeof window.arkmeDesktopEngine?.setLazy === "function",
      miniAppBridgeFrozen: Object.isFrozen(window.arkmeMiniApp),
      miniAppBridgeVersion: window.arkmeMiniApp?.version,
      miniAppBridgeControlsAvailable: typeof window.arkmeMiniApp?.open === "function"
        && typeof window.arkmeMiniApp?.focusExisting === "function"
        && typeof window.arkmeMiniApp?.context === "function"
        && typeof window.arkmeMiniApp?.setBounds === "function"
        && typeof window.arkmeMiniApp?.prefillArko === "function"
        && typeof window.arkmeMiniApp?.onChromeState === "function"
        && typeof window.arkmeMiniApp?.onCommand === "function",
    })`);
    if (
      !result.present
      || !result.readinessBridgeAvailable
      || !result.frozen
      || !result.attentionFrozen
      || !result.notificationFacadeFrozen
      || !["default", "granted", "denied", "unavailable"].includes(result.notificationPermission)
      || !result.notificationPermissionRequestAvailable
      || !result.notificationPermissionRefreshAvailable
      || !result.notificationSettingsAvailable
      || !result.notificationPermissionSubscriptionAvailable
      || result.badgeMode !== "count"
      || result.harnessVersion !== "preload-smoke"
      || result.appUpdateUi !== true
      || result.appVersion !== "1.2.3-smoke"
      || !result.appUpdateBridgeFrozen
      || !result.appUpdateOpenAvailable
      || !result.appUpdateSubscriptionAvailable
      || !result.appUpdateShowInFolderAbsent
      || !result.desktopEngineFrozen
      || result.desktopEngineState?.upright !== true
      || result.desktopEngineState?.status !== "idle"
      || !result.desktopEngineControlsAvailable
      || !result.miniAppBridgeFrozen
      || result.miniAppBridgeVersion !== 1
      || !result.miniAppBridgeControlsAvailable
    ) {
      const details = preloadErrors.length > 0 ? `\n${preloadErrors.join("\n")}` : "";
      throw new Error(`Arkme desktop capability was not exposed: ${JSON.stringify(result)}${details}`);
    }

    if (manualUpdate) {
      const { APP_UPDATE_NOTICE_CSS } = await import(pathToFileURL(path.join(path.dirname(preloadPath), "app-update-notice.js")).href);
      await window.webContents.insertCSS(APP_UPDATE_NOTICE_CSS);
      await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        let attempts = 0;
        const poll = () => document.querySelector('#arkme-app-update-notice button') ? resolve() : ++attempts > 100 ? reject(new Error('manual notice missing')) : setTimeout(poll, 20);
        poll();
      })`);
      const notice = await window.webContents.executeJavaScript(`({
        text: document.getElementById('arkme-app-update-notice').textContent,
        buttons: [...document.querySelectorAll('#arkme-app-update-notice button')].map(b => b.textContent)
      })`);
      if (!notice.text.includes("完整安装包") || JSON.stringify(notice.buttons) !== JSON.stringify(["稍后处理", "前往官网下载"])) {
        throw new Error(`Manual installer notice mismatch: ${JSON.stringify(notice)}`);
      }
      await window.webContents.executeJavaScript(`document.querySelectorAll('#arkme-app-update-notice button')[1].click(); document.querySelectorAll('#arkme-app-update-notice button')[0].click()`);
      for (let i=0; i<100 && updateActions.length<2; i++) await new Promise(resolve => setTimeout(resolve, 20));
      if (updateActions.join(',') !== 'open-website,collapse') throw new Error('Manual notice actions did not reach their existing IPC routes');
      console.log('manual installer notice passed: '+JSON.stringify(notice));
    }
    console.log(`preload smoke passed: ${JSON.stringify(result)}`);
  } catch (error) {
    exitCode = 1;
    console.error(error instanceof Error ? error.stack : error);
  } finally {
    window?.destroy();
    app.exit(exitCode);
  }
});

function decodeRgbaPng(bytes) {
  if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error("Badge dot is not a PNG");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (bytes[24] !== 8 || bytes[25] !== 6 || bytes[28] !== 0) {
    throw new Error("Badge dot PNG must decode to non-interlaced 8-bit RGBA");
  }
  const idat = [];
  let chunkOffset = 8;
  while (chunkOffset < bytes.length) {
    const length = bytes.readUInt32BE(chunkOffset);
    const type = bytes.subarray(chunkOffset + 4, chunkOffset + 8).toString("ascii");
    if (type === "IDAT") idat.push(bytes.subarray(chunkOffset + 8, chunkOffset + 8 + length));
    chunkOffset += length + 12;
  }
  const filtered = inflateSync(Buffer.concat(idat));
  const bytesPerPixel = 4;
  const stride = width * bytesPerPixel;
  const rgba = Buffer.alloc(stride * height);
  let sourceOffset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = filtered[sourceOffset++];
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bytesPerPixel ? rgba[y * stride + x - bytesPerPixel] : 0;
      const above = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const upperLeft = y > 0 && x >= bytesPerPixel
        ? rgba[(y - 1) * stride + x - bytesPerPixel]
        : 0;
      const predictor = filter === 0
        ? 0
        : filter === 1
          ? left
          : filter === 2
            ? above
            : filter === 3
              ? Math.floor((left + above) / 2)
              : filter === 4
                ? paeth(left, above, upperLeft)
                : undefined;
      if (predictor === undefined) throw new Error(`Unsupported PNG filter ${filter}`);
      rgba[y * stride + x] = (filtered[sourceOffset++] + predictor) & 0xff;
    }
  }
  return {
    alphaAt(x, y) {
      return rgba[(y * width + x) * bytesPerPixel + 3];
    }
  };
}

function paeth(left, above, upperLeft) {
  const estimate = left + above - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const aboveDistance = Math.abs(estimate - above);
  const upperLeftDistance = Math.abs(estimate - upperLeft);
  if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left;
  return aboveDistance <= upperLeftDistance ? above : upperLeft;
}
