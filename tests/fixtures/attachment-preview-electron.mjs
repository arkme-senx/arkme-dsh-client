import { app, BrowserWindow, ipcMain } from 'electron';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { installAttachmentPreviewNative } from '../../dist/attachment-preview-native.js';
const bundle = process.argv[2];
const output = process.argv[3] || '/private/tmp/arkme-attachment-preview-results';
app.setPath('userData', path.join(output, 'profile'));
const errors = [];
let videoBytes;
let imageBytes;
let narrowPortraitBytes;
let wideLandscapeBytes;
const result = { checks: [], screenshots: [], metrics: {} };
for (const name of [
  'arkme-session-selection:bootstrap',
  'arkme-runtime:harness-version',
  'arkme-desktop:attention-capabilities',
  'arkme-runtime:page-ready-nonce',
  'arkme-desktop:presentation-preferences',
  'arkme-desktop:branding-snapshot',
  'arkme-device-lock:available',
  'arkme-app-update:app-version',
  'arkme-app-update:app-version-code',
  'arkme:desktop-notification:permission-state',
  'arkme:desktop-notification:window-foreground',
  'arkme-desktop-engine:get-state',
]) ipcMain.on(name, event => { event.returnValue = null; });
for (const name of ['arkme-app-update:notice','arkme:runtime-update-notice:snapshot']) ipcMain.handle(name, () => null);
const server = createServer(async (req,res) => {
 try {
  const url = new URL(req.url,'http://localhost');
  if (url.pathname === '/arkme-self/api') { for await (const _ of req) {} res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ok:true,data:{state:'missing',receivedBytes:0,totalBytes:300}})); return; }
  if (url.pathname.includes('/media') && url.searchParams.get('ref') === 'video' && videoBytes) { res.setHeader('Content-Type','video/webm'); res.end(videoBytes); return; }
  if (url.pathname.includes('/media') && url.searchParams.get('ref') === 'narrow-portrait' && narrowPortraitBytes) { res.setHeader('Content-Type','image/png'); res.end(narrowPortraitBytes); return; }
  if (url.pathname.includes('/media') && url.searchParams.get('ref') === 'wide-landscape' && wideLandscapeBytes) { res.setHeader('Content-Type','image/png'); res.end(wideLandscapeBytes); return; }
  if (url.pathname.includes('/media')) { res.setHeader('Content-Type','image/png'); res.end(imageBytes); return; }
  const file = url.pathname === '/' ? '/tests/fixtures/attachment-preview.html' : url.pathname;
  res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(await readFile(path.join(bundle, file)));
 } catch { res.statusCode=404; res.end(); }
});
const wait = async (fn,label) => { for(let i=0;i<200;i++){if(await fn())return;await new Promise(r=>setTimeout(r,25))}throw Error('Timeout '+label) };
const js=(win,code)=>win.webContents.executeJavaScript(code,true);
const step = label => console.error(`[smoke-step] ${label}`);
let main;
async function run() {
const watchdog = setTimeout(() => { console.error('[smoke-timeout] exceeded 45s'); app.exit(2); }, 45000);
try {
 step('ready');
 await mkdir(output,{recursive:true}); await app.whenReady(); await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 main=new BrowserWindow({show:true,width:1100,height:800,webPreferences:{preload:path.resolve('dist/preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
 main.webContents.on('console-message', details=>{if(details.level==='error')errors.push(details.message)});
 const manager=installAttachmentPreviewNative(main,()=>origin);
 main.webContents.setWindowOpenHandler(details=>manager.handle(details)??{action:'deny'});
 step('loadURL');
 await main.loadURL(origin); await wait(()=>js(main,'typeof smokeOpen === "function"'),'fixture loaded');
 step('generate-assets');
 imageBytes = Buffer.from(await js(main, `(() => {const canvas=document.createElement('canvas');canvas.width=800;canvas.height=600;const ctx=canvas.getContext('2d');ctx.fillStyle='#4858d8';ctx.fillRect(0,0,800,600);ctx.fillStyle='white';ctx.font='48px sans-serif';ctx.fillText('Arkme preview',240,310);return canvas.toDataURL('image/png').split(',')[1]})()`), 'base64');
 narrowPortraitBytes = Buffer.from(await js(main, `(() => {const canvas=document.createElement('canvas');canvas.width=360;canvas.height=1280;const ctx=canvas.getContext('2d');const g=ctx.createLinearGradient(0,0,0,1280);g.addColorStop(0,'#1f3b73');g.addColorStop(1,'#0e7490');ctx.fillStyle=g;ctx.fillRect(0,0,360,1280);ctx.fillStyle='#ffffff';ctx.font='bold 28px sans-serif';for(let y=80;y<1240;y+=120){ctx.fillStyle='rgba(255,255,255,0.18)';ctx.fillRect(24,y-36,312,84);ctx.fillStyle='#ffffff';ctx.fillText('手机长截图 #' + y,42,y+12)}return canvas.toDataURL('image/png').split(',')[1]})()`), 'base64');
 wideLandscapeBytes = Buffer.from(await js(main, `(() => {const canvas=document.createElement('canvas');canvas.width=1200;canvas.height=480;const ctx=canvas.getContext('2d');const g=ctx.createLinearGradient(0,0,1200,0);g.addColorStop(0,'#065f46');g.addColorStop(1,'#1d4ed8');ctx.fillStyle=g;ctx.fillRect(0,0,1200,480);ctx.fillStyle='#ffffff';ctx.font='bold 56px sans-serif';ctx.fillText('Wide Landscape 1200x480',240,260);return canvas.toDataURL('image/png').split(',')[1]})()`), 'base64');
 videoBytes = Buffer.from(await js(main, `(async () => {
   const canvas=document.createElement('canvas');canvas.width=320;canvas.height=200;
   const context=canvas.getContext('2d');context.fillStyle='blue';context.fillRect(0,0,320,200);
   const stream=canvas.captureStream(20);const recorder=new MediaRecorder(stream,{mimeType:'video/webm'});const parts=[];
   recorder.ondataavailable=e=>parts.push(e.data);const done=new Promise(resolve=>recorder.onstop=resolve);
   recorder.start();const draw=setInterval(()=>{context.fillStyle='red';context.fillRect(0,0,Math.random()*320,200)},50);
   await new Promise(resolve=>setTimeout(resolve,500));recorder.stop();await done;clearInterval(draw);stream.getTracks().forEach(track=>track.stop());
   return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()));
 })()`));

 step('open-file-card');
 // === Existing baseline checks ===
 await js(main,'document.querySelector("[data-arkme-file-card]").click()');
 const child=BrowserWindow.getAllWindows().find(w=>w!==main); assert(child);
 await wait(()=>js(child,'document.body.textContent.includes("方案.pdf")'),'file content');
 assert.equal(await js(main,'!!document.querySelector("[role=dialog]")'),false);
 assert.equal(await js(child,'document.title'),'方案.pdf');
 assert.equal(await js(child,'getComputedStyle(document.querySelector("[role=dialog]")).outlineStyle'),'none');
 assert.equal(await js(child,'!!document.querySelector("[aria-label=关闭文件预览]")'),false);
 assert.equal(await js(main,'document.body.style.overflow'), '');
 await js(main,'document.querySelector("input").focus(); document.querySelector("input").value="继续聊天"');
 assert.equal(await js(main,'document.querySelector("input").value'),'继续聊天'); result.checks.push('cached file opens preview; chat input remains usable');
 await js(main, 'window.showSaveFilePicker=async()=>{throw Error("wrong opener picker")};void 0');
 await js(child, 'window.showSaveFilePicker=async function(){ window.pickerOwner=this===window; throw new DOMException("cancelled","AbortError") };document.querySelector("[aria-label=另存为文件]").click()');
 await wait(()=>js(child,'window.pickerOwner===true'),'child save picker');
 assert.equal(await js(child,'document.body.textContent.includes("保存失败") || document.body.textContent.includes("cancelled")'),false);result.checks.push('save picker belongs to child; cancellation is not an error');
 await js(main,'smokeOpen(1)'); await wait(()=>js(child,'!!document.querySelector("[data-arkme-image-preview-viewport]")'),'image');
 assert.equal(BrowserWindow.getAllWindows().length,2); assert.equal(child.isModal(),false); main.minimize(); assert(!child.isMinimized()); main.restore(); result.checks.push('single native window for file and image');
 assert.equal(await js(child,'document.title'),'图片.png');
 assert.equal(await js(child,'getComputedStyle(document.querySelector("[role=dialog]")).outlineStyle'),'none');
 assert.equal(await js(child,'!!document.querySelector("[data-arkme-preview-close]")'),false);
 result.checks.push('filename title, no container focus outline or duplicate close button');
 await js(main, 'Object.defineProperty(navigator,"clipboard",{configurable:true,value:{write:async()=>{throw Error("wrong opener clipboard")}}});void 0');
 await js(child, 'Object.defineProperty(navigator,"clipboard",{configurable:true,value:{write:async function(items){window.copyCalled=true;try{await items[0].getType("image/png")}catch(error){window.copyError=String(error);throw error}window.copyOwner=this===navigator.clipboard}}});document.querySelector("[aria-label=复制图片]").click()');
 await wait(()=>js(child,'window.copyOwner===true'),'child clipboard'); result.checks.push('copy uses child clipboard and image conversion');
 await js(child,'document.body.click()'); assert(!child.isDestroyed()); result.checks.push('outside click retains preview');
 await js(child,'document.querySelector("[role=dialog]").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}))');
 await wait(()=>js(child,'document.body.textContent.includes("方案.pdf")'),'keyboard navigation'); result.checks.push('keyboard paging');
 child.minimize(); await js(main,'smokeOpen(0)'); await wait(()=>!child.isMinimized(),'restore minimized');
 child.setSize(700,500); await new Promise(r=>setTimeout(r,150));
 await writeFile(path.join(output,'preview-file-macos.png'),(await child.webContents.capturePage()).toPNG());result.screenshots.push('preview-file-macos.png');
 await writeFile(path.join(output,'chat-macos.png'),(await main.webContents.capturePage()).toPNG());result.screenshots.push('chat-macos.png');
 await js(main,'smokeOpen(1)'); await wait(()=>js(child,'!!document.querySelector("img")'),'image again');
 await writeFile(path.join(output,'preview-image-macos.png'),(await child.webContents.capturePage()).toPNG());result.screenshots.push('preview-image-macos.png');
 await js(main,'smokeOpen(2)'); await wait(()=>js(child,'!!document.querySelector("video")'),'video controls'); result.checks.push('video mounts in child');
 await js(child,'window.oldVideo=document.querySelector("video"); oldVideo.loop=true; oldVideo.play()');
 await wait(()=>js(child,'!oldVideo.paused'),'real video playing');
 await js(main,'smokeOpen(1)'); await wait(()=>js(child,'oldVideo.paused && !oldVideo.hasAttribute("src")'),'old video stopped');result.checks.push('switching attachments stops real video playback');
 child.close(); await wait(()=>BrowserWindow.getAllWindows().length===1,'native close');
 await js(main,'smokeSingle()'); const second=BrowserWindow.getAllWindows().find(w=>w!==main); assert(second);
 await wait(()=>js(second,'document.body.textContent.includes("方案.pdf")'),'reopen');
 assert.equal(await js(second,'!!document.querySelector("[aria-label=上一个文件]")'),false);
 assert.equal(second.getBounds().width,700);
 second.setSize(560,400); await new Promise(r=>setTimeout(r,150));
 assert.equal(await js(second,'Array.from(document.querySelectorAll("[aria-label=打开文件],[aria-label=另存为文件],[aria-label=打开文件夹]")).every(button=>{const rect=button.getBoundingClientRect();return rect.top>=0 && rect.bottom<=innerHeight && rect.left>=0 && rect.right<=innerWidth})'),true);
 await writeFile(path.join(output,'preview-small-macos.png'),(await second.webContents.capturePage()).toPNG());result.screenshots.push('preview-small-macos.png');
 result.checks.push('close/reopen, remembered size, hidden single-item navigation');
 second.close(); await wait(()=>BrowserWindow.getAllWindows().length===1,'close second before image UX tests');

 step('image-ux-checks');
 // === New Image Preview UX checks ===
 // 1. Narrow portrait image tightly wraps width (much narrower than legacy 800px) with sender & caption visible
 await js(main,'document.querySelector("button[aria-label=\\"预览图片 手机长截图.png\\"]").click()');
 const imgWin=BrowserWindow.getAllWindows().find(w=>w!==main); assert(imgWin);
 await wait(()=>js(imgWin,'(() => { const img = document.querySelector("[data-arkme-image-preview-viewport] img"); return !!img && img.complete && img.naturalWidth === 360; })()'),'narrow portrait loaded');
 await new Promise(r=>setTimeout(r,200));
 const portraitBounds = imgWin.getBounds();
 result.metrics.portraitBounds = portraitBounds;
 assert(portraitBounds.width <= 420, `expected narrow portrait window width <= 420, got ${portraitBounds.width}`);
 assert(portraitBounds.height > portraitBounds.width, `expected portrait window taller than wide, got ${portraitBounds.width}x${portraitBounds.height}`);
 assert.equal(await js(imgWin,'document.querySelector("[data-arkme-preview-sender]")?.textContent'),'林小满');
 assert.equal(await js(imgWin,'document.querySelector("[data-arkme-preview-counter]")?.textContent'),'1 / 2');
 assert.equal(await js(imgWin,'document.querySelector("[data-arkme-preview-caption]")?.getAttribute("data-arkme-preview-caption-expanded")'),'false');
 assert.equal(await js(imgWin,'Array.from(document.querySelectorAll("[data-arkme-media-preview-actions] button,[data-arkme-image-zoom-slider],[data-arkme-preview-locate]")).every(el=>{const r=el.getBoundingClientRect();return r.width>0 && r.height>0 && r.left>=0 && r.right<=innerWidth+1 && r.top>=0 && r.bottom<=innerHeight+1})'),true);
 await writeFile(path.join(output,'preview-narrow-portrait-macos.png'),(await imgWin.webContents.capturePage()).toPNG());result.screenshots.push('preview-narrow-portrait-macos.png');
 result.checks.push(`narrow portrait wraps tightly (${portraitBounds.width}x${portraitBounds.height}) with sender, caption, locate, and visible controls`);

 // 2. Expand caption & verify it stays within viewport without enlarging window
 const boundsBeforeExpand = imgWin.getBounds();
 await js(imgWin,'document.querySelector("[data-arkme-preview-caption-toggle]")?.click()');
 await wait(()=>js(imgWin,'document.querySelector("[data-arkme-preview-caption]")?.getAttribute("data-arkme-preview-caption-expanded")==="true"'),'caption expanded');
 const boundsAfterExpand = imgWin.getBounds();
 assert.deepEqual(boundsAfterExpand, boundsBeforeExpand, 'expanding caption must not resize host window');
 assert.equal(await js(imgWin,'(() => { const r = document.querySelector("[data-arkme-preview-caption]").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 1; })()'), true);
 await writeFile(path.join(output,'preview-caption-expanded-macos.png'),(await imgWin.webContents.capturePage()).toPNG());result.screenshots.push('preview-caption-expanded-macos.png');

 // 3. Zoom via trackpad pinch (ctrl+wheel), mouse wheel, and slider
 const initialScale = await js(imgWin,'Number(document.querySelector("[data-arkme-image-preview-viewport]").getAttribute("data-arkme-image-preview-scale"))');
 await js(imgWin,'document.querySelector("[data-arkme-image-preview-viewport]").dispatchEvent(new WheelEvent("wheel",{deltaY:-60,ctrlKey:true,clientX:160,clientY:260,bubbles:true,cancelable:true}))');
 const afterPinch = await js(imgWin,'Number(document.querySelector("[data-arkme-image-preview-viewport]").getAttribute("data-arkme-image-preview-scale"))');
 assert(afterPinch > initialScale, `expected pinch zoom in: ${afterPinch} > ${initialScale}`);
 await js(imgWin,'(() => { const s=document.querySelector("[data-arkme-image-zoom-slider]"); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set; set.call(s,"850"); s.dispatchEvent(new Event("input",{bubbles:true})); s.dispatchEvent(new Event("change",{bubbles:true})); })()');
 const afterSlider = await js(imgWin,'Number(document.querySelector("[data-arkme-image-preview-viewport]").getAttribute("data-arkme-image-preview-scale"))');
 assert(afterSlider > afterPinch, `expected slider zoom increase: ${afterSlider} > ${afterPinch}`);
 result.metrics.zoomScales = { initialScale, afterPinch, afterSlider };
 result.checks.push('trackpad pinch and zoom slider smoothly adjust image scale');

 // 4. Rotate 90 degrees and verify window adapts horizontally AND rotated image stays centered inside viewport
 await js(imgWin,'document.querySelector("[data-arkme-image-rotate-cw]").click()');
 await wait(()=>js(imgWin,'document.querySelector("[data-arkme-image-preview-viewport]").getAttribute("data-arkme-image-preview-rotation")==="90"'),'rotated 90');
 await new Promise(r=>setTimeout(r,200));
 const rotatedBounds = imgWin.getBounds();
 result.metrics.rotatedBounds = rotatedBounds;
 assert(rotatedBounds.width > portraitBounds.width + 200, `expected rotated narrow portrait window to widen, got ${rotatedBounds.width} vs ${portraitBounds.width}`);
 const rotatedImageVis = await js(imgWin, `(() => {
   const vp = document.querySelector("[data-arkme-image-preview-viewport]").getBoundingClientRect();
   const img = document.querySelector("[data-arkme-image-preview-viewport] img").getBoundingClientRect();
   const overlapW = Math.max(0, Math.min(vp.right, img.right) - Math.max(vp.left, img.left));
   const overlapH = Math.max(0, Math.min(vp.bottom, img.bottom) - Math.max(vp.top, img.top));
   return { vpW: vp.width, vpH: vp.height, imgW: img.width, imgH: img.height, overlapW, overlapH, cxDiff: Math.abs((vp.left + vp.width/2) - (img.left + img.width/2)), cyDiff: Math.abs((vp.top + vp.height/2) - (img.top + img.height/2)) };
 })()`);
 result.metrics.rotatedImageVis = rotatedImageVis;
 assert(rotatedImageVis.imgW > rotatedImageVis.imgH, `expected rotated image wider than tall: ${JSON.stringify(rotatedImageVis)}`);
 assert(rotatedImageVis.overlapW > 200 && rotatedImageVis.overlapH > 100, `expected rotated image visible inside viewport: ${JSON.stringify(rotatedImageVis)}`);
 assert(rotatedImageVis.cxDiff < 4 && rotatedImageVis.cyDiff < 4, `expected rotated image centered in viewport: ${JSON.stringify(rotatedImageVis)}`);
 await writeFile(path.join(output,'preview-rotated-macos.png'),(await imgWin.webContents.capturePage()).toPNG());result.screenshots.push('preview-rotated-macos.png');
 result.checks.push(`rotation adapts window (${rotatedBounds.width}x${rotatedBounds.height}) and keeps rotated image centered`);

 // 5. Navigate to next image (wide landscape) and click Locate Original Message
 await js(imgWin,'document.querySelector("button[aria-label=\\"下一个媒体\\"]").click()');
 await wait(()=>js(imgWin,'document.querySelector("[data-arkme-preview-sender]")?.textContent==="产品评审群"'),'next image wide landscape');
 await new Promise(r=>setTimeout(r,200));
 const landscapeBounds = imgWin.getBounds();
 result.metrics.landscapeBounds = landscapeBounds;
 assert(landscapeBounds.width > landscapeBounds.height, `expected wide landscape window wider than tall, got ${landscapeBounds.width}x${landscapeBounds.height}`);
 await writeFile(path.join(output,'preview-wide-landscape-macos.png'),(await imgWin.webContents.capturePage()).toPNG());result.screenshots.push('preview-wide-landscape-macos.png');

 main.minimize();
 await wait(()=>main.isMinimized(),'main minimized before locate');
 await js(imgWin,'document.querySelector("[data-arkme-preview-locate]").click()');
 await wait(()=>js(main,'JSON.stringify(smokeLocatedIds())===JSON.stringify(["msg-landscape"])'),'located current message');
 await wait(()=>!main.isMinimized(),'revealOpener restores minimized main window');
 assert(!imgWin.isDestroyed(), 'preview window stays open after locating');
 result.checks.push('cross-message navigation updates sender/caption/bounds and locates current message with revealOpener');

 // 6. Narrow portrait -> PDF directly restores remembered document reading size >= 560x400
 await js(imgWin,'document.querySelector("button[aria-label=\\"上一个媒体\\"]").click()');
 await wait(()=>js(imgWin,'document.querySelector("[data-arkme-preview-sender]")?.textContent==="林小满"'),'back to narrow portrait');
 await new Promise(r=>setTimeout(r,200));
 assert(imgWin.getBounds().width <= 420, `expected narrow portrait width <= 420 before PDF switch, got ${imgWin.getBounds().width}`);
 await js(main,'smokeOpen(0)');
 await wait(()=>js(imgWin,'document.body.textContent.includes("方案.pdf")'),'switch back to pdf');
 await new Promise(r=>setTimeout(r,200));
 const pdfBounds = imgWin.getBounds();
 result.metrics.pdfBounds = pdfBounds;
 assert(pdfBounds.width >= 560 && pdfBounds.height >= 400, `expected PDF window >= 560x400, got ${pdfBounds.width}x${pdfBounds.height}`);
 result.checks.push(`switching from narrow portrait to PDF restores reading bounds (${pdfBounds.width}x${pdfBounds.height})`);

 await js(main,'smokeLogout()'); await wait(()=>BrowserWindow.getAllWindows().length===1,'logout');result.checks.push('logout clears native child');
 assert.deepEqual(errors,[]); result.status='passed';
} catch(error) {result.status='failed';result.error=String(error.stack||error);result.errors=errors; const child=BrowserWindow.getAllWindows().find(w=>w!==main);if(child)result.debug=await js(child,'({text:document.body.textContent,called:window.copyCalled,error:window.copyError,owner:window.copyOwner})');process.exitCode=1;}
clearTimeout(watchdog);
await writeFile(path.join(output,'result.json'),JSON.stringify(result,null,2));
console.log(JSON.stringify(result,null,2)); server.close();app.exit(result.status==='passed'?0:1);

}
void run();
