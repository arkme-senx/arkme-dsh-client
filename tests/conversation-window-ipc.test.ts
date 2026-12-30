import {beforeEach, expect, it, vi} from 'vitest';
import {EventEmitter} from 'node:events';
vi.mock('electron', async () => {
 const {EventEmitter}=await import('node:events');
 class MockBrowserWindow extends EventEmitter {
  static getAllWindows=vi.fn(()=>[]);
  static lastCreated:any=null;
  static nextId=100;
  webContents:any;
  destroyed=false;
  constructor(){
   super();
   const frame={url:'http://127.0.0.1:1111/?arkmeConversation=1'};
   this.webContents=Object.assign(new EventEmitter(),{
    id:MockBrowserWindow.nextId++,
    mainFrame:frame,
    getURL:()=>frame.url,
    send:vi.fn(),
    setWindowOpenHandler:vi.fn(),
    isDestroyed:()=>this.destroyed,
    isCrashed:()=>false,
   });
   MockBrowserWindow.lastCreated=this;
  }
  loadURL=vi.fn(async()=>{});
  show=vi.fn();
  focus=vi.fn();
  restore=vi.fn();
  isMinimized=()=>false;
  isDestroyed=()=>this.destroyed;
  close=vi.fn(()=>{const ev={preventDefault:vi.fn()};this.emit('close',ev);if(!ev.preventDefault.mock.calls.length){this.destroyed=true;this.emit('closed');}});
  destroy=vi.fn(()=>{this.destroyed=true;this.emit('closed');});
 }
 return {ipcMain:Object.assign(new EventEmitter(),{handle:vi.fn()}),BrowserWindow:MockBrowserWindow,dialog:{showErrorBox:vi.fn()},shell:{openExternal:vi.fn()}};
});
import {ipcMain, BrowserWindow} from 'electron';
import {ConversationDraftSaveError, installConversationWindowIpc} from '../src/conversation-window-ipc.js';
beforeEach(()=>{ipcMain.removeAllListeners();vi.clearAllMocks();});
function setup() {
 const frame={url:'http://127.0.0.1:1111/'};
 const contents=Object.assign(new EventEmitter(),{id:7,mainFrame:frame,getURL:()=>frame.url,send:vi.fn()});
 const main={webContents:contents,isDestroyed:()=>false};
 vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([main as any]);
 const manager=installConversationWindowIpc({main:()=>main as any,origin:()=> 'http://127.0.0.1:1111',scope:()=> 'profile',preload:()=> 'unused'});
 const event={sender:contents,senderFrame:frame};
 const ready=(value:boolean)=>ipcMain.emit('arkme-conversation:flush-ready',event,value);
 const acknowledge=(ok:boolean)=>ipcMain.emit('arkme-conversation:flushed',event,contents.send.mock.calls.at(-1)![1],ok);
 return {contents,manager,event,ready,acknowledge};
}
it('keeps one destruction listener across repeated module mounts and releases close-barrier listeners',async()=>{
 const {contents,manager,ready,acknowledge}=setup();
 for(let i=0;i<30;i++){ready(true);ready(false);}
 expect(contents.listenerCount('destroyed')).toBe(1);
 ready(true);const closing=manager.prepareToClose();expect(contents.send).toHaveBeenCalledWith('arkme-conversation:flush',expect.any(String));
 acknowledge(true);await closing;expect(ipcMain.listenerCount('arkme-conversation:flushed')).toBe(0);
 contents.emit('destroyed');contents.send.mockClear();await manager.prepareToClose();expect(contents.send).not.toHaveBeenCalled();
});
it('rejects failed flushes without consuming the window and permits a later successful retry',async()=>{
 const {contents,manager,event,ready,acknowledge}=setup();ready(true);
 const failed=manager.prepareToClose();acknowledge(false);await expect(failed).rejects.toBeInstanceOf(ConversationDraftSaveError);
 expect(ipcMain.listenerCount('arkme-conversation:flushed')).toBe(0);
 const retried=manager.prepareToClose();let completed=false;void retried.then(()=>{completed=true});
 // A same-origin child frame must not acknowledge its main frame's pending write.
 ipcMain.emit('arkme-conversation:flushed',{...event,senderFrame:{url:event.senderFrame.url}},contents.send.mock.calls.at(-1)![1],true);
 await Promise.resolve();expect(completed).toBe(false);
 acknowledge(true);await retried;expect(ipcMain.listenerCount('arkme-conversation:flushed')).toBe(0);
});

it('does not wait for an editor that navigated to the native starting page', async()=>{
 const {contents,manager,event,ready}=setup();ready(true);
 event.senderFrame.url='file:///status.html';
 contents.emit('did-start-navigation',{},event.senderFrame.url,false,true);
 await manager.prepareToClose();
 expect(contents.send).not.toHaveBeenCalled();
 expect(ipcMain.listenerCount('arkme-conversation:flushed')).toBe(0);
});
it('requires a new editor handshake after a same-origin document reload',async()=>{
 const {contents,manager,event,ready,acknowledge}=setup();ready(true);
 contents.emit('did-start-navigation',{},event.senderFrame.url,false,true);
 await manager.prepareToClose();expect(contents.send).not.toHaveBeenCalled();
 ready(true);const saving=manager.prepareToClose();acknowledge(true);await saving;
 expect(contents.send).toHaveBeenCalledOnce();
 expect(contents.listenerCount('did-start-navigation')).toBe(1);
});
it('retires a crashed editor without waiting for its missing flush callback',async()=>{
 const {contents,manager,ready}=setup();ready(true);
 contents.emit('render-process-gone',{}, {reason:'crashed'});
 await manager.prepareToClose();expect(contents.send).not.toHaveBeenCalled();
});
it('resolves an in-flight prepareToClose immediately when render-process-gone or destroyed fires mid-flush',async()=>{
 const {contents,manager,ready}=setup();
 ready(true);
 const closing=manager.prepareToClose();
 expect(contents.send).toHaveBeenCalledWith('arkme-conversation:flush',expect.any(String));
 contents.emit('render-process-gone',{},{reason:'clean-exit',exitCode:1});
 await expect(closing).resolves.toBeUndefined();
 expect(ipcMain.listenerCount('arkme-conversation:flushed')).toBe(0);
 expect(contents.listenerCount('render-process-gone')).toBe(1);
 expect(contents.listenerCount('destroyed')).toBe(1);
 expect(contents.listenerCount('did-start-navigation')).toBe(1);

 // Also verify mid-flush destroyed event resolves without waiting for 5s timeout.
 ready(true);
 const closing2=manager.prepareToClose();
 contents.emit('destroyed');
 await expect(closing2).resolves.toBeUndefined();
 expect(ipcMain.listenerCount('arkme-conversation:flushed')).toBe(0);
});
it('skips webContents.send when mainFrame is null or webContents is crashed or send throws',async()=>{
 const {contents,manager,ready}=setup();
 ready(true);
 (contents as any).mainFrame=null;
 await expect(manager.prepareToClose()).resolves.toBeUndefined();
 expect(contents.send).not.toHaveBeenCalled();

 const frame={url:'http://127.0.0.1:1111/'};
 (contents as any).mainFrame=frame;
 (contents as any).isCrashed=()=>true;
 await expect(manager.prepareToClose()).resolves.toBeUndefined();
 expect(contents.send).not.toHaveBeenCalled();

 (contents as any).isCrashed=()=>false;
 contents.send.mockImplementationOnce(()=>{throw new Error('disposed frame');});
 await expect(manager.prepareToClose()).resolves.toBeUndefined();
 expect(ipcMain.listenerCount('arkme-conversation:flushed')).toBe(0);
});
it('skips a dead main renderer while still flushing a live independent conversation window',async()=>{
 const mainFrame={url:'http://127.0.0.1:1111/'};
 const mainContents=Object.assign(new EventEmitter(),{id:7,mainFrame,getURL:()=>mainFrame.url,send:vi.fn()});
 const main={webContents:mainContents,isDestroyed:()=>false};
 const childFrame={url:'http://127.0.0.1:1111/?arkmeConversation=1'};
 const childContents=Object.assign(new EventEmitter(),{id:8,mainFrame:childFrame,getURL:()=>childFrame.url,send:vi.fn()});
 const child={webContents:childContents,isDestroyed:()=>false};
 vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([main as any,child as any]);
 const manager=installConversationWindowIpc({main:()=>main as any,origin:()=> 'http://127.0.0.1:1111',scope:()=> 'profile',preload:()=> 'unused'});
 // Mark main ready, then crash main with clean-exit (isCrashed stays false).
 ipcMain.emit('arkme-conversation:flush-ready',{sender:mainContents,senderFrame:mainFrame},true);
 mainContents.emit('render-process-gone',{},{reason:'clean-exit',exitCode:1});
 // Register child as an active conversation window by faking manager.isActive via spy? Even cleaner: check main is skipped while another ready window is waited on!
 const origIsActive=manager.isActive.bind(manager);
 vi.spyOn(manager,'isActive').mockImplementation(id=>id===8||origIsActive(id));
 ipcMain.emit('arkme-conversation:flush-ready',{sender:childContents,senderFrame:childFrame},true);

 let settled=false;
 const closing=manager.prepareToClose().then(()=>{settled=true;});
 expect(mainContents.send).not.toHaveBeenCalled();
 expect(childContents.send).toHaveBeenCalledWith('arkme-conversation:flush',expect.any(String));
 await Promise.resolve();
 expect(settled).toBe(false);
 ipcMain.emit('arkme-conversation:flushed',{sender:childContents,senderFrame:childFrame},childContents.send.mock.calls.at(-1)![1],true);
 await closing;
 expect(settled).toBe(true);
});
it('rejects unconfigured native persistence rather than acknowledging memory-only drafts',async()=>{
 const {event}=setup();
 // Reinstall with a runtime that has not selected its Profile directory yet.
 const manager=installConversationWindowIpc({main:()=>({webContents:event.sender,isDestroyed:()=>false}) as any,origin:()=>event.senderFrame.url.slice(0,-1),scope:()=> 'profile',preload:()=> 'unused',draftsDirectory:()=>null});
 await expect(manager.setAccount('test:7')).rejects.toThrow();
});
it('marks conversation windows close-prepared and clears deferred submissions on closeAll()',async()=>{
 const {manager}=setup();
 await manager.setAccount('prod:7');
 await manager.open({accountKey:'prod:7',sourceKey:'chat:1',source:{kind:'private_chat',sourceRef:'chat:1',displayName:'Alice'}});
 const child=(BrowserWindow as any).lastCreated;
 expect(child).toBeTruthy();
 manager.acquire(child.webContents.id,'draft:1','tok:1');
 const closeEvent={preventDefault:vi.fn()};
 child.emit('close',closeEvent);
 expect(closeEvent.preventDefault).toHaveBeenCalledOnce();

 // Simulate a window that fires 'close' synchronously before 'closed' during teardown.
 let closeInterceptedDuringCloseAll=false;
 child.destroy.mockImplementationOnce(()=>{
  const ev={preventDefault:()=>{closeInterceptedDuringCloseAll=true;}};
  child.emit('close',ev);
  child.destroyed=true;
  child.emit('closed');
 });
 manager.closeAll();
 expect(child.destroy).toHaveBeenCalledOnce();
 expect(closeInterceptedDuringCloseAll).toBe(false);
});
it('distinguishes explicit draft save failure from flush timeout',async()=>{
 const {manager,ready,acknowledge}=setup();
 ready(true);
 const explicitFailure=manager.prepareToClose();
 acknowledge(false);
 await expect(explicitFailure).rejects.toMatchObject({name:'ConversationDraftSaveError',timedOut:false});

 vi.useFakeTimers();
 try {
  ready(true);
  const timeoutFailure=manager.prepareToClose();
  const assertion=expect(timeoutFailure).rejects.toMatchObject({name:'ConversationDraftSaveError',timedOut:true});
  await vi.advanceTimersByTimeAsync(5001);
  await assertion;
 } finally {
  vi.useRealTimers();
 }
});
it('exposes hasActiveSubmissions and blocks opening new conversation windows when canOpen is false',async()=>{
 const {event}=setup();
 let allowOpen=true;
 const manager=installConversationWindowIpc({
  main:()=>({webContents:event.sender,isDestroyed:()=>false}) as any,
  origin:()=>event.senderFrame.url.slice(0,-1),
  scope:()=> 'profile',
  preload:()=> 'unused',
  canOpen:()=>allowOpen,
 });
 await manager.setAccount('prod:7');
 expect(manager.hasActiveSubmissions()).toBe(false);
 await manager.open({accountKey:'prod:7',sourceKey:'chat:1',source:{kind:'private_chat',sourceRef:'chat:1',displayName:'Alice'}});
 const child=(BrowserWindow as any).lastCreated;
 manager.acquire(child.webContents.id,'draft:1','tok:1');
 expect(manager.hasActiveSubmissions()).toBe(true);
 manager.release(child.webContents.id,'draft:1','tok:1');
 expect(manager.hasActiveSubmissions()).toBe(false);

 allowOpen=false;
 await expect(manager.open({accountKey:'prod:7',sourceKey:'chat:2',source:{kind:'private_chat',sourceRef:'chat:2',displayName:'Bob'}})).rejects.toThrow('正在退出');
 expect(manager.acquire(child.webContents.id,'draft:2','tok:2')).toBe(false);
 allowOpen=true;
 expect(manager.acquire(child.webContents.id,'draft:2','tok:2')).toBe(true);
 manager.release(child.webContents.id,'draft:2','tok:2');
});
