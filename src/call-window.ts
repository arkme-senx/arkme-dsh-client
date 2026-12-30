// PARITY_SPEC: docs/feature-parity/desktop-video-call-resilience.md (跨端对齐必读：产品红线、已下线项与实测避坑清单)
// PARITY_SPEC: docs/feature-parity/call-screen-keep-awake.md (跨端对齐必读：视频通话防息屏保活与纯语音听筒贴耳熄屏契约)
import { BrowserWindow, ipcMain, powerSaveBlocker, systemPreferences, WebContentsView, type Rectangle, type WebContents } from 'electron';

const callBackground = '#101216';

export interface NativeMediaPermissionsRequest {
  camera?: boolean;
  microphone?: boolean;
}

export interface NativeMediaPermissionsResponse {
  supported: boolean;
  platform: NodeJS.Platform;
  cameraStatus?: string;
  microphoneStatus?: string;
  cameraGranted?: boolean;
  microphoneGranted?: boolean;
}

export interface MacMediaAccessAdapter {
  getMediaAccessStatus(mediaType: 'camera' | 'microphone'): string;
  askForMediaAccess(mediaType: 'camera' | 'microphone'): Promise<boolean>;
}

export interface DisplaySleepBlockerAdapter {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

type DesktopCallMediaKind = 'audio' | 'video' | 'unknown';

const ACTIVE_CALL_EVENT_TYPES = new Set(['incoming', 'calling', 'begin']);
const TERMINAL_CALL_EVENT_TYPES = new Set([
  'end',
  'user_reject',
  'user_no_response',
  'user_line_busy',
  'not_connected',
  'permission_denied',
  'fatal_error',
]);

interface CallSession {
  id: string;
  view: WebContentsView;
  basePath: string;
  window?: BrowserWindow;
  regularBounds?: Rectangle;
  compact: boolean;
  shellReady: boolean;
  wantsVisible: boolean;
  error: string;
  mediaType: DesktopCallMediaKind;
  callActive: boolean;
}

function sanitizeCallConsoleMessage(value: string, maxLength = 1_000): string {
  const bounded = value.length > 4_096 ? value.slice(0, 4_096) : value;
  return bounded
    .replace(/data:image\/[a-zA-Z0-9.+-]+(?:;[^;,\s"'}\]]*)*,[^\s"'}\]]+/gi, '[redacted-data-url]')
    .replace(/(["']authorization["']\s*:\s*["'])(?!\[redacted\])(?:\\.|[^"'\r\n])*(["'])/gi, '$1[redacted]$2')
    .replace(/\bAuthorization\s*[:=]\s*(?!\[redacted\])(?:[A-Za-z][A-Za-z0-9._-]{0,24}\s+)?(?:[A-Za-z0-9_.-]+=(?:"[^"\r\n]*"|[^\s,}\]\r\n]+)(?:\s*,\s*[A-Za-z0-9_.-]+=(?:"[^"\r\n]*"|[^\s,}\]\r\n]+))*|[^\s"'&,}\]\r\n]+)/gi, 'Authorization: [redacted]')
    .replace(/\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:userSig|access_?token|refresh_?token|token|secret|password|credential|sig)=)(?!\[redacted\])[^&#\s"'}\]]+/gi, '$1[redacted]')
    .replace(/(["']?(?:userSig|access_?token|refresh_?token|token|secret|password|credential|authorization)["']?\s*[:=]\s*["']?)(?:[A-Za-z][A-Za-z0-9._-]{0,24}\s+)?(?!\[redacted\])[^"',}\s&\]]+/gi, '$1[redacted]')
    .slice(0, maxLength);
}

function sanitizeSourceUrl(sourceId: string): string {
  if (!sourceId) return '';
  if (/^data:/i.test(sourceId)) return '[redacted-source]';
  try {
    const parsed = new URL(sourceId);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`.slice(0, 256);
    }
    if (parsed.protocol === 'file:') {
      return `file://${parsed.pathname}`.slice(0, 256);
    }
    return '[redacted-source]';
  } catch {
    const stripped = sourceId.split(/[?#]/, 1)[0] ?? '';
    return sanitizeCallConsoleMessage(stripped, 256);
  }
}

export async function resolveNativeCallMediaPermissions(
  request: NativeMediaPermissionsRequest,
  options: {
    platform?: NodeJS.Platform;
    mediaAccess?: MacMediaAccessAdapter;
    isStillTrusted?: () => boolean;
  } = {},
): Promise<NativeMediaPermissionsResponse> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { supported: false, platform };
  }
  const stillTrusted = () => options.isStillTrusted ? options.isStillTrusted() : true;
  if (!stillTrusted()) {
    return { supported: false, platform };
  }
  const mediaAccess: MacMediaAccessAdapter = options.mediaAccess ?? systemPreferences;
  const resolveKind = async (kind: 'camera' | 'microphone', requested: boolean): Promise<{ status: string; granted: boolean; aborted?: boolean }> => {
    if (!requested) {
      return { status: 'not-requested', granted: true };
    }
    if (!stillTrusted()) {
      return { status: 'aborted', granted: false, aborted: true };
    }
    let status = mediaAccess.getMediaAccessStatus(kind);
    if (status === 'not-determined') {
      if (!stillTrusted()) {
        return { status: 'aborted', granted: false, aborted: true };
      }
      try {
        await mediaAccess.askForMediaAccess(kind);
      } catch {
        // Fall through to re-read status from systemPreferences.
      }
      if (!stillTrusted()) {
        return { status: 'aborted', granted: false, aborted: true };
      }
      status = mediaAccess.getMediaAccessStatus(kind);
    }
    return { status, granted: status === 'granted' };
  };
  // Prompt sequentially so macOS TCC permission alerts never collide on screen.
  const microphone = await resolveKind('microphone', request.microphone === true);
  if (microphone.aborted || !stillTrusted()) {
    return { supported: false, platform };
  }
  const camera = await resolveKind('camera', request.camera === true);
  if (camera.aborted || !stillTrusted()) {
    return { supported: false, platform };
  }
  return {
    supported: true,
    platform,
    microphoneStatus: microphone.status,
    microphoneGranted: microphone.granted,
    cameraStatus: camera.status,
    cameraGranted: camera.granted,
  };
}

// The receiver needs a live SDK document, but no native window until a call is visible.
// Attach that same view for incoming calls so its pending SDK invitation survives.
export function installCallWindow(options: {
  main: () => BrowserWindow | null;
  origin: () => string | null;
  preload: string;
  onDiagnostic?: (message: string, details?: unknown) => void;
  mediaAccess?: MacMediaAccessAdapter;
  powerSaveBlocker?: DisplaySleepBlockerAdapter;
}) {
  let active: CallSession | undefined;
  let mediaPermissionQueue: Promise<void> = Promise.resolve();
  let lifecycleGeneration = 0;
  let displaySleepBlockerId: number | null = null;
  const sleepBlocker: DisplaySleepBlockerAdapter = options.powerSaveBlocker ?? powerSaveBlocker;
  function stopDisplaySleepBlocker() {
    if (displaySleepBlockerId === null) return;
    const id = displaySleepBlockerId;
    displaySleepBlockerId = null;
    try {
      if (sleepBlocker.isStarted(id)) {
        sleepBlocker.stop(id);
      }
    } catch {
      // Best-effort cleanup during teardown.
    }
  }
  function shouldBlockDisplaySleep(call: CallSession | undefined): boolean {
    if (!call || !call.wantsVisible || !call.callActive || call.mediaType !== 'video') {
      return false;
    }
    const win = call.window;
    if (!win) return false;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false;
    if (typeof win.isVisible === 'function' && !win.isVisible()) return false;
    if (typeof win.isMinimized === 'function' && win.isMinimized()) return false;
    return true;
  }
  function syncDisplaySleepBlocker() {
    if (shouldBlockDisplaySleep(active)) {
      if (displaySleepBlockerId === null || !sleepBlocker.isStarted(displaySleepBlockerId)) {
        displaySleepBlockerId = sleepBlocker.start('prevent-display-sleep');
      }
    } else {
      stopDisplaySleepBlocker();
    }
  }
  function parseMediaKind(value: unknown): DesktopCallMediaKind | undefined {
    if (value === 'video') return 'video';
    if (value === 'audio') return 'audio';
    return undefined;
  }
  function parseCallCommandMediaKind(record: Record<string, unknown>): DesktopCallMediaKind | undefined {
    const explicit = parseMediaKind(record.mediaType ?? record.media_type);
    if (explicit) return explicit;
    if (record.video === true) return 'video';
    if (record.video === false) return 'audio';
    return undefined;
  }
  const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, expectedOrigin?: string) => {
    const origin = options.origin();
    const main = options.main();
    return !!origin && (expectedOrigin === undefined || origin === expectedOrigin) &&
      !!main && !main.isDestroyed() && event.sender === main.webContents &&
      (!('isDestroyed' in event.sender) || typeof event.sender.isDestroyed !== 'function' || !event.sender.isDestroyed()) &&
      !!event.senderFrame && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame.url.startsWith(origin + '/');
  };
  function enqueueMediaPermissionTask<T>(task: () => Promise<T>): Promise<T> {
    const next = mediaPermissionQueue.then(task, task);
    mediaPermissionQueue = next.then(() => undefined, () => undefined);
    return next;
  }
  function notify(call: CallSession, kind: string, value = '') {
    const main = options.main();
    if (call === active && main && !main.isDestroyed()) main.webContents.send('arkme-call:event', call.id, kind, value);
  }
  function dispose() {
    lifecycleGeneration += 1;
    const previous = active;
    active = undefined;
    stopDisplaySleepBlocker();
    if (!previous) return;
    if (previous.window && !previous.window.isDestroyed()) previous.window.destroy();
    if (!previous.view.webContents.isDestroyed()) previous.view.webContents.close();
  }
  function create(id: string, owner: WebContents, origin: string, basePath: string) {
    dispose();
    const view = new WebContentsView({webPreferences: {
      session: owner.session, preload: options.preload, sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false
    }});
    view.setBackgroundColor(callBackground);
    const call: CallSession = {
      id,
      view,
      basePath,
      compact: false,
      shellReady: false,
      wantsVisible: false,
      error: '',
      mediaType: 'unknown',
      callActive: false,
    };
    active = call;
    const contents = view.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.on('will-attach-webview', event => event.preventDefault());
    // Single-argument listener uses Electron 43 Event<WebContentsConsoleMessageEventParams> without deprecation warning.
    contents.on('console-message', (event) => {
      const details = event as unknown as { level?: string | number; message?: unknown; lineNumber?: unknown; sourceId?: unknown };
      const level = details?.level;
      const message = typeof details?.message === 'string' ? details.message : '';
      if (!message) return;
      const isErrorOrWarn = level === 'error' || level === 'warning' || (typeof level === 'number' && level >= 2);
      const isCallDiag = message.includes('[DesktopCallDiag]') || message.includes('[DesktopCall]');
      if (!isErrorOrWarn && !isCallDiag) return;
      const line = typeof details?.lineNumber === 'number' ? details.lineNumber : 0;
      const sourceId = typeof details?.sourceId === 'string' ? sanitizeSourceUrl(details.sourceId) : '';
      options.onDiagnostic?.('call-window-console', {
        callId: call.id,
        level,
        message: sanitizeCallConsoleMessage(message),
        line,
        sourceId,
      });
    });
    contents.on('before-input-event', (event, input) => {
      if (call.window?.isVisible() && input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        notify(call, 'cancel');
      }
    });
    const failed = () => {
      if (active === call) {
        call.callActive = false;
        call.mediaType = 'unknown';
        syncDisplaySleepBlocker();
      }
      notify(call, 'message', JSON.stringify({ type: 'fatal_error', message: '通话界面加载失败，请重试' }));
    };
    contents.on('render-process-gone', failed);
    void contents.loadURL(origin + basePath + '/index.html?callRequestId=' + encodeURIComponent(id)).catch(failed);
    return call;
  }
  function open(call: CallSession) {
    const win = new BrowserWindow({
      width: 960, height: 640, frame: false, show: false, autoHideMenuBar: true,
      backgroundColor: callBackground, title: '通话', webPreferences: {sandbox: true, nodeIntegration: false, contextIsolation: true}
    });
    call.window = win;
    win.setMenu(null);
    win.contentView.addChildView(call.view);
    const layout = () => {
      const [width = 960, height = 640] = win.getContentSize();
      call.view.setBounds({ x: 0, y: 0, width, height });
    };
    win.on('resize', layout);
    win.on('show', () => syncDisplaySleepBlocker());
    win.on('restore', () => syncDisplaySleepBlocker());
    win.on('hide', () => syncDisplaySleepBlocker());
    win.on('minimize', () => syncDisplaySleepBlocker());
    win.on('closed', () => {
      if (active === call) {
        call.callActive = false;
        call.mediaType = 'unknown';
        syncDisplaySleepBlocker();
      }
    });
    win.on('close', event => {
      if (active !== call) return;
      event.preventDefault();
      notify(call, 'cancel');
    });
    layout();

    return win;
  }
  function reveal(call: CallSession) {
    if (!call.wantsVisible || !call.window || call.window.isVisible() || (!call.shellReady && !call.error)) return;
    call.window.show();
    call.view.webContents.focus();
    syncDisplaySleepBlocker();
  }
  function resize(call: CallSession, win: BrowserWindow, compact: boolean, fullscreen: boolean) {
    if (win.isFullScreen() !== fullscreen) win.setFullScreen(fullscreen);
    if (call.compact === compact) return;
    call.compact = compact;
    if (compact) {
      call.regularBounds = win.getNormalBounds();
      win.setSize(160, 280);
    } else if (call.regularBounds) {
      win.setBounds(call.regularBounds);
    }
  }

  ipcMain.handle('arkme-call:request-media-permissions', async (event, rawRequest: unknown) => {
    const initialOrigin = options.origin();
    if (!initialOrigin || !trusted(event, initialOrigin)) {
      return { supported: false, platform: process.platform };
    }
    const initialLifecycleGeneration = lifecycleGeneration;
    const sender = event.sender;
    let senderNavigatedOrGone = false;
    const onDidStartNavigation = (_navEvent: unknown, _url: unknown, isInPlace: unknown, isMainFrame: unknown) => {
      if (isMainFrame === true && isInPlace !== true) {
        senderNavigatedOrGone = true;
      }
    };
    const onSenderGone = () => {
      senderNavigatedOrGone = true;
    };
    const attachable = sender as unknown as {
      on?: (channel: string, listener: (...args: unknown[]) => void) => void;
      removeListener?: (channel: string, listener: (...args: unknown[]) => void) => void;
    };
    attachable.on?.('did-start-navigation', onDidStartNavigation);
    attachable.on?.('render-process-gone', onSenderGone);
    attachable.on?.('destroyed', onSenderGone);

    const request: NativeMediaPermissionsRequest = rawRequest !== null && typeof rawRequest === 'object'
      ? {
        camera: (rawRequest as { camera?: unknown }).camera === true,
        microphone: (rawRequest as { microphone?: unknown }).microphone === true,
      }
      : { camera: false, microphone: false };
    try {
      return await enqueueMediaPermissionTask(async () => {
        const checkTrusted = () => !senderNavigatedOrGone && lifecycleGeneration === initialLifecycleGeneration && trusted(event, initialOrigin);
        if (!checkTrusted()) {
          return { supported: false, platform: process.platform };
        }
        const result = await resolveNativeCallMediaPermissions(request, {
          ...(options.mediaAccess ? { mediaAccess: options.mediaAccess } : {}),
          isStillTrusted: checkTrusted,
        });
        options.onDiagnostic?.('call-window-media-permissions', {
          supported: result.supported,
          platform: result.platform,
          cameraRequested: request.camera === true,
          microphoneRequested: request.microphone === true,
          cameraStatus: result.cameraStatus,
          microphoneStatus: result.microphoneStatus,
        });
        return result;
      });
    } finally {
      attachable.removeListener?.('did-start-navigation', onDidStartNavigation);
      attachable.removeListener?.('render-process-gone', onSenderGone);
      attachable.removeListener?.('destroyed', onSenderGone);
    }
  });

  ipcMain.on('arkme-call:sync', (event, id, basePath, visible, compact, fullscreen, error) => {
    const origin = options.origin();
    if (!trusted(event) || !origin || typeof basePath !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*call$/.test(basePath) || typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) ||
        [visible, compact, fullscreen].some(flag => typeof flag !== 'boolean') || typeof error !== 'string') return;
    const call = active?.id === id && active.basePath === basePath ? active : create(id, event.sender, origin, basePath);
    call.wantsVisible = visible;
    if (visible) {
      const win = call.window ?? open(call);
      resize(call, win, compact, fullscreen);
    } else call.window?.hide();
    if (call.error !== error) {
      call.error = error.slice(0, 500);
      call.view.webContents.send('arkme-call:error', call.error);
    }
    reveal(call);
    syncDisplaySleepBlocker();
  });
  ipcMain.on('arkme-call:release', (event, id) => { if (trusted(event) && active?.id === id) dispose(); });
  const commands = new Set(['bootstrap','call','hangup','terminate','logout','media_permission_result']);
  ipcMain.on('arkme-call:command', (event, id, type, payload) => {
    if (!trusted(event) || !active || id !== active.id || !commands.has(type)) return;
    if (type === 'call') {
      active.callActive = true;
      active.mediaType = 'unknown';
      if (payload && typeof payload === 'object') {
        const parsed = parseCallCommandMediaKind(payload as Record<string, unknown>);
        if (parsed) active.mediaType = parsed;
      }
      syncDisplaySleepBlocker();
    } else if (type === 'hangup' || type === 'terminate' || type === 'logout') {
      active.callActive = false;
      active.mediaType = 'unknown';
      syncDisplaySleepBlocker();
    }
    active.view.webContents.send('arkme-call:deliver', JSON.stringify({ type, payload }));
  });
  const fromView = (event: Electron.IpcMainEvent) => active && event.sender === active.view.webContents &&
    event.senderFrame && event.senderFrame === event.sender.mainFrame;
  ipcMain.on('arkme-call:loaded', event => {
    if (!active || !fromView(event)) return;
    notify(active, 'loaded');
    if (active.error) active.view.webContents.send('arkme-call:error', active.error);
  });
  ipcMain.on('arkme-call:message', (event, value) => {
    if (!active || !fromView(event) || typeof value !== 'string' || value.length > 65536) return;
    let parsed: Record<string, unknown> | undefined;
    try {
      const candidate: unknown = JSON.parse(value);
      if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      if (!active.shellReady) return;
    }
    if (parsed) {
      const msgType = typeof parsed.type === 'string' ? parsed.type : '';
      if (!active.shellReady && msgType === 'state') {
        // The call UI emits state after mounting its existing loading screen, before SDK login.
        active.shellReady = true;
        reveal(active);
      }
      const mediaKind = parseMediaKind(parsed.mediaType ?? parsed.media_type);
      if (mediaKind) {
        active.mediaType = mediaKind;
      }
      if (ACTIVE_CALL_EVENT_TYPES.has(msgType)) {
        active.callActive = true;
      } else if (TERMINAL_CALL_EVENT_TYPES.has(msgType)) {
        active.callActive = false;
        active.mediaType = 'unknown';
      } else if (msgType === 'state' && typeof parsed.hasActiveCall === 'boolean') {
        active.callActive = parsed.hasActiveCall;
        if (!parsed.hasActiveCall) active.mediaType = 'unknown';
      }
      syncDisplaySleepBlocker();
    }
    notify(active, 'message', value);
  });
  ipcMain.on('arkme-call:dismiss', event => { if (active && fromView(event)) notify(active, 'cancel'); });
  function isVisible(): boolean {
    return Boolean(active && (active.wantsVisible || active.window?.isVisible()));
  }
  function isCallWebContents(id: number): boolean {
    return Boolean(active && !active.view.webContents.isDestroyed() && active.view.webContents.id === id);
  }
  return { dispose, isVisible, isCallWebContents };
}
