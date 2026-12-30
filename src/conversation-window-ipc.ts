import { installGameWindowNative } from './game-window-native.js';
import { BrowserWindow, ipcMain } from 'electron';
import { openExternalBrowser, showRecordingLinkError } from './external-browser.js';
import { installDayReviewConfirmationWindow } from './day-review-confirmation-window.js';
import { ConversationWindows, type ConversationEvent } from './conversation-windows.js';
import { installAttachmentPreviewNative } from './attachment-preview-native.js';
import { ConversationDraftStorage } from './conversation-draft-storage.js';
import { randomUUID } from 'node:crypto';
const prefix = 'arkme-conversation:';
export class ConversationDraftSaveError extends Error {
 readonly timedOut: boolean;
 constructor(cause: unknown, timedOut = false) {
  super('草稿尚未保存，窗口已保留，请稍后重试。', {cause});
  this.name = 'ConversationDraftSaveError';
  this.timedOut = timedOut;
 }
}
export function installConversationWindowIpc(options: {
 main(): BrowserWindow | null; origin(): string | null; scope(): string; preload(): string; draftsDirectory?(): string | null;
 onDraftSaveError?(error: unknown): void;
 canOpen?(): boolean;
}) {
 const sameOrigin = (url: string) => { try { return new URL(url).origin === options.origin(); } catch { return false; } };
 const isWindowLive = (window: BrowserWindow | null | undefined): window is BrowserWindow =>
  Boolean(window && !window.isDestroyed()
   && window.webContents.isDestroyed?.() !== true
   && window.webContents.isCrashed?.() !== true
   && window.webContents.mainFrame != null);
 const safeSend = (window: BrowserWindow | null | undefined, channel: string, ...args: unknown[]): boolean => {
  if (!isWindowLive(window)) return false;
  try { window.webContents.send(channel, ...args); return true; } catch { return false; }
 };
 const closePrepared = new Set<number>();
 const knownWindowIds = new Set<number>();
 const manager = new ConversationWindows({scope: options.scope,
  ...(options.canOpen === undefined ? {} : { canOpen: options.canOpen }),
  persistence: account => {
   if (!options.draftsDirectory) return undefined;
   const root = options.draftsDirectory();
   if (!root) throw new Error('Conversation draft Profile is unavailable');
   return new ConversationDraftStorage(root, account);
  },
  notify: event => { safeSend(options.main(), prefix + 'event', event); },
  create: target => {
   const main = options.main(); if (!main || main.isDestroyed() || !sameOrigin(main.webContents.getURL())) throw new Error('Arkme 尚未就绪');
   const url = new URL(main.webContents.getURL()); url.search = '?arkmeConversation=1'; url.hash = '';
   const window = new BrowserWindow({width: 900, height: 780, minWidth: 640, minHeight: 520, show: false,
    title: target.source.displayName, backgroundColor: '#ffffff', autoHideMenuBar: true,
    webPreferences: {session: main.webContents.session, preload: options.preload(), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true}});
   const windowId = window.webContents.id;
   knownWindowIds.add(windowId);
   const gameWindow = installGameWindowNative(window, options.origin);
   const preview = installAttachmentPreviewNative(window, options.origin);
   const confirmation = installDayReviewConfirmationWindow(window, options.origin, (child, expired) => {
    void showRecordingLinkError(child, expired).then(() => {
     if (child !== window && !child.isDestroyed()) child.close();
    });
   });
   window.webContents.on('will-navigate', (event, destination) => { if (destination !== url.href) event.preventDefault(); });
   window.webContents.on('will-redirect', event => event.preventDefault());
   window.webContents.on('will-attach-webview', event => event.preventDefault());
   window.webContents.setWindowOpenHandler(details => {
    const game = gameWindow.handle(details); if (game) return game;
    const plan = confirmation.handle(details); if (plan) return plan;
    const allowed = preview.handle(details); if (allowed) return allowed;
    try { if (['http:', 'https:'].includes(new URL(details.url).protocol)) void openExternalBrowser(window, details.url); } catch {}
    return {action: 'deny'};
   });
   window.on('close', event => {
    const id = window.webContents.id;
    if (manager.deferClose(id)) { event.preventDefault(); return; }
    if (closePrepared.has(id)) return;
    event.preventDefault();
    void prepareToClose().then(() => { if (!window.isDestroyed()) { closePrepared.add(id); window.close(); } })
     .catch(error => options.onDraftSaveError?.(error));
   });
   window.on('closed', () => { closePrepared.delete(windowId); knownWindowIds.delete(windowId); });
   window.webContents.on('render-process-gone', () => window.destroy());
   return { id: window.webContents.id, show: () => window.show(), focus: () => window.focus(), restore: () => window.restore(),
    isMinimized: () => window.isMinimized(), close: () => window.close(), destroy: () => window.destroy(), load: () => window.loadURL(url.href),
    send: (event, value) => { safeSend(window, prefix + event, value); },
    on: (event, listener) => { window.on(event, listener); }};
  }});
 const sender = (event: Electron.IpcMainInvokeEvent): number | undefined => {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !sameOrigin(event.senderFrame.url)) return;
  if (event.sender.id === options.main()?.webContents.id) return 0;
  if (manager.isActive(event.sender.id)) return event.sender.id;
 };
 const keyValid = (key: unknown): key is string => typeof key === 'string' && key.length > 0 && key.length < 16384;
 ipcMain.handle(prefix + 'account', async (event, account: unknown) => {
  if (sender(event) !== 0 || (account !== null && (typeof account !== 'string' || account.length > 256))) return false;
  await manager.setAccount(account as string | null); return true;
 });
 ipcMain.handle(prefix + 'open', async (event, target: unknown, bootstrap: unknown) => { if (sender(event) === undefined) throw new Error('Untrusted conversation opener'); await manager.open(target, bootstrap); return true; });
 ipcMain.handle(prefix + 'context', event => sender(event) === undefined ? null : manager.context(event.sender.id) ?? null);
 ipcMain.handle(prefix + 'active', event => sender(event) !== undefined);
 ipcMain.handle(prefix + 'close', event => { if (sender(event)) manager.close(event.sender.id); });
 ipcMain.handle(prefix + 'snapshot', async (event, account: unknown) => {
  await manager.flush();
  return sender(event) === undefined || !manager.matchesAccount(account) ? [] : manager.snapshot();
 });
 ipcMain.handle(prefix + 'publish', async (event, value: unknown, account: unknown) => {
  await manager.flush();
  if (!manager.matchesAccount(account)) return false;
  const id = sender(event); if (id === undefined || !value || typeof value !== 'object') return false;
  const message = value as ConversationEvent;
  if (message.kind !== 'changed' && ((message.kind !== 'draft' && message.kind !== 'article') || !keyValid(message.key) || JSON.stringify(message).length > 2000000)) return false;
  await manager.publish(id, message); return true;
 });
 ipcMain.handle(prefix + 'acquire', (event, key: unknown, account: unknown, token: unknown) => { const id = sender(event); return manager.matchesAccount(account) && id !== undefined && keyValid(key) && keyValid(token) && manager.acquire(id, key, token); });
 ipcMain.handle(prefix + 'consumed', (event, key: unknown, account: unknown, token: unknown) => { const id = sender(event); if (manager.matchesAccount(account) && id !== undefined && keyValid(key) && keyValid(token)) manager.consumed(id, key, token); });
 ipcMain.handle(prefix + 'release', (event, key: unknown, account: unknown, token: unknown) => { const id = sender(event); if (manager.matchesAccount(account) && id !== undefined && keyValid(key) && keyValid(token)) manager.release(id, key, token); });
 ipcMain.handle(prefix + 'call', (event, mediaType: unknown) => {
  const id = sender(event); if (!id || (mediaType !== 'audio' && mediaType !== 'video')) return false;
  const context = manager.context(id); if (context?.source.kind !== 'private_chat') return false;
  manager.publish(id, {kind: 'call', source: context.source, mediaType});
  const main = options.main(); if (main?.isMinimized()) main.restore(); main?.show(); main?.focus(); return true;
 });
 ipcMain.handle(prefix + 'focus-main', (event, target: unknown) => {
  const id = sender(event); if (!id) return false;
  const context = manager.context(id); if (!context) return false;
  const destination = target === undefined ? context : manager.validateTarget(target);
  const main = options.main(); if (!main || main.isDestroyed()) return false;
  manager.publish(id, {kind: 'activate', source: destination.source});
  if (main.isMinimized()) main.restore(); main.show(); main.focus(); return true;
 });
 const flushReady = new Set<number>();
 const observedFlushSenders = new WeakSet<Electron.WebContents>();
 ipcMain.on(prefix + 'flush-ready', (event, ready: unknown) => {
  // Reuse the main-frame/origin gate used by all conversation IPC.
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !sameOrigin(event.senderFrame.url)) return;
  if (event.sender.id !== options.main()?.webContents.id && !manager.isActive(event.sender.id)) return;
  if (ready === true) {
   if (!observedFlushSenders.has(event.sender)) {
    observedFlushSenders.add(event.sender);
    const id = event.sender.id;
    event.sender.once('destroyed', () => flushReady.delete(id));
    event.sender.on('render-process-gone', () => flushReady.delete(id));
    // Readiness belongs to the document, not the WebContents lifetime. Native
    // status pages and a reloaded editor cannot acknowledge the old handler.
    event.sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
     if (mainFrame && !inPlace) flushReady.delete(id);
    });
   }
   flushReady.add(event.sender.id);
  } else flushReady.delete(event.sender.id);
 });
 let closing: Promise<void> | undefined;
 const prepareToClose = (): Promise<void> => closing ??= (async () => {
  let flushTimedOut = false;
  try {
   const windows = BrowserWindow.getAllWindows().filter(window => isWindowLive(window)
    && flushReady.has(window.webContents.id) && sameOrigin(window.webContents.getURL())
    && (window === options.main() || manager.isActive(window.webContents.id)));
   const requestId = randomUUID();
   await new Promise<void>((resolve, reject) => {
    const waiting = new Set(windows.map(window => window.webContents.id));
    const detachGoneListeners: Array<() => void> = [];
    let settled = false;
    const finish = (error?: Error) => {
     if (settled) return;
     settled = true;
     clearTimeout(timer);
     ipcMain.removeListener(prefix + 'flushed', acknowledged);
     for (const detach of detachGoneListeners) detach();
     detachGoneListeners.length = 0;
     error ? reject(error) : resolve();
    };
    const retire = (id: number) => {
     flushReady.delete(id);
     waiting.delete(id);
     if (waiting.size === 0) finish();
    };
    const acknowledged = (event: Electron.IpcMainEvent, id: unknown, ok: unknown) => {
     if (id !== requestId || !waiting.has(event.sender.id) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame || !sameOrigin(event.senderFrame.url)) return;
     if (ok !== true) { finish(new Error('草稿保存失败，请保留窗口并重试')); return; }
     waiting.delete(event.sender.id); if (waiting.size === 0) finish();
    };
    const timer = setTimeout(() => { flushTimedOut = true; finish(new Error('草稿尚未保存，请稍后重试退出')); }, 5000);
    ipcMain.on(prefix + 'flushed', acknowledged);
    for (const window of windows) {
     const contents = window.webContents;
     const id = contents.id;
     const onGone = () => { retire(id); };
     const onNav = (_event: unknown, _url: unknown, inPlace: unknown, mainFrame: unknown) => {
      if (mainFrame && !inPlace) retire(id);
     };
     contents.on('render-process-gone', onGone);
     contents.on('destroyed', onGone);
     contents.on('did-start-navigation', onNav);
     detachGoneListeners.push(() => {
      try {
       contents.removeListener('render-process-gone', onGone);
       contents.removeListener('destroyed', onGone);
       contents.removeListener('did-start-navigation', onNav);
      } catch {}
     });
    }
    if (waiting.size === 0) { finish(); return; }
    for (const window of windows) {
     if (settled) break;
     if (!safeSend(window, prefix + 'flush', requestId)) retire(window.webContents.id);
    }
   });
   await manager.flush();
  } catch (error) {
   throw new ConversationDraftSaveError(error, flushTimedOut);
  }
 })().finally(() => { closing = undefined; });
 const baseCloseAll = manager.closeAll.bind(manager);
 const closeAll = (): void => {
  for (const id of knownWindowIds) closePrepared.add(id);
  baseCloseAll();
 };
 return Object.assign(manager, {prepareToClose, closeAll});
}
