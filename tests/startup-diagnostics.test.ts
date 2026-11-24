import {afterEach,expect,test,vi} from 'vitest';
import {mkdtemp,readFile,readdir,rm,writeFile,utimes} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {StartupDiagnostics,scrubStartupDiagnostic,startupLifecycleTail} from '../src/startup-diagnostics.js';
const roots:string[]=[];
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});
async function fixture(fetcher: typeof fetch = vi.fn(async()=>new Response(null,{status:503})) as typeof fetch) {
 const directory=await mkdtemp(path.join(os.tmpdir(),'startup-report-'));roots.push(directory);
 const reporter=new StartupDiagnostics({directory,serviceOrigin:'https://jotmo.senguo.me',fetcher,metadata:()=>({version:'3.0.13',build:291,platform:'windows',architecture:'x64',osVersion:'10.0.22631',harnessVersion:'0.1.5-rc.2',pluginVersion:'3.0.11'})});
 return {directory,reporter,fetcher};
}
test('matches shared installer redaction fixtures before truncation and protects extended credentials',async()=>{
 const f=JSON.parse(await readFile('tests/fixtures/installer-diagnostics/path-redaction.json','utf8'));
 const text=scrubStartupDiagnostic(f.input,16000);
 for(const keep of f.keep)expect(text).toContain(keep);
 for(const hide of f.hide)expect(text).not.toContain(hide);
 const extended=scrubStartupDiagnostic('accessToken="super-private" refresh_token=secret-refresh\n-----BEGIN PRIVATE KEY-----\nsecret-key\n-----END PRIVATE KEY-----');
 for(const secret of ['super-private','secret-refresh','secret-key'])expect(extended).not.toContain(secret);
 expect(Buffer.byteLength(scrubStartupDiagnostic('中'.repeat(5000)))).toBeLessThanOrEqual(4096);
});
test('deduplicates supervisor and failure-page events and persists only scrubbed reports',async()=>{
 const {reporter,directory}=await fixture();
 reporter.begin();reporter.starting();
 reporter.fail('plugin tree failed to load: C:\\Users\\alice\\app.js token=private');
 reporter.fail('same failure');await reporter.settled();
 const files=await readdir(directory);expect(files).toHaveLength(1);
 const text=await readFile(path.join(directory,files[0]!),'utf8');expect(text).not.toContain('alice');expect(text).not.toContain('private');
 expect(JSON.parse(text)).toMatchObject({stage:'plugin-load',harness_version:'0.1.5-rc.2',plugin_version:'3.0.11',error_code:'STARTUP_FAILED'});
});
test('startup and retry return immediately while network is pending; normal cancellation never reports',async()=>{
 let finish!:()=>void;
 const fetcher=vi.fn(()=>new Promise<Response>(resolve=>{finish=()=>resolve(new Response(null,{status:202}));})) as unknown as typeof fetch;
 const {reporter}=await fixture(fetcher);
 reporter.begin();reporter.starting();reporter.cancel();reporter.fail('This operation was aborted');
 await reporter.settled();expect(fetcher).not.toHaveBeenCalled();
 reporter.starting();expect(reporter.fail('real failure')).toBeUndefined();
 await vi.waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(1));
 expect(reporter.begin()).toBeUndefined(); // no network wait on retry
 finish();await reporter.settled();
});
test('does not suppress real aborted errors without explicit cancellation',async()=>{
 const {reporter,directory}=await fixture();reporter.begin();reporter.fail('This operation was aborted');await reporter.settled();
 expect(await readdir(directory)).toHaveLength(1);
});
test('retries across reporter instances using same event id and removes only acknowledged reports',async()=>{
 const f=await fixture();f.reporter.begin();f.reporter.fail('error');await f.reporter.settled();
 const filename=(await readdir(f.directory))[0]!;
 const send=vi.fn(async(_url:unknown,init?:RequestInit)=>{
  expect(JSON.parse(init!.body as string).event_id+'.json').toBe(filename);
  expect(init).toMatchObject({redirect:'error',credentials:'omit'});return new Response(null,{status:202});
 });
 const next=new StartupDiagnostics({directory:f.directory,serviceOrigin:'https://jotmo.senguo.me',fetcher:send as typeof fetch,metadata:()=>{throw Error('not needed');}});
 next.begin();await next.settled();expect(send).toHaveBeenCalledOnce();expect(await readdir(f.directory)).toEqual([]);
});
test('bounds offline queue, expires old entries, and ignores unrelated files',async()=>{
 const {reporter,directory}=await fixture();
 await writeFile(path.join(directory,'unrelated.txt'),'keep');
 for(let i=0;i<23;i++){reporter.begin();reporter.fail('error');await reporter.settled();}
 let files=(await readdir(directory)).filter(n=>n.endsWith('.json'));expect(files).toHaveLength(20);
 const old=path.join(directory,files[0]!);await utimes(old,0,0);
 reporter.begin();await reporter.settled();files=(await readdir(directory)).filter(n=>n.endsWith('.json'));expect(files).toHaveLength(19);
 expect(await readFile(path.join(directory,'unrelated.txt'),'utf8')).toBe('keep');
});
test('uploads only allowed supervisor lifecycle fields, never business or historical lines',async()=>{
 const {directory}=await fixture();const log=path.join(directory,'harness.log');
 await writeFile(log,'[supervisor] spawned {"timeoutMs":1}\n[supervisor] startup-timeout {"timeoutMs":1}\n[supervisor] spawned {"timeoutMs":90000,"workspacePath":"/Users/alice/private"}\nchat: private conversation\n[supervisor] health-waiting {"url":"http://private"}\n[supervisor] process-exit {"code":1,"cookie":"private"}\n');
 const text=await startupLifecycleTail(log);expect(text).toContain('90000');expect(text).toContain('"code":1');expect(text).not.toContain('private');expect(text).not.toContain('alice');expect(text).not.toContain('startup-timeout');
 expect(await startupLifecycleTail(log,Date.now()+10000)).toBe('');
});
test('disabled development channel and shutdown do not send or block',async()=>{
 const {directory}=await fixture();const fetcher=vi.fn();
 const reporter=new StartupDiagnostics({directory,serviceOrigin:'https://jotmo.senguo.me',enabled:false,fetcher,metadata:()=>{throw Error('must not read');}});
 reporter.begin();reporter.fail('error');await reporter.settled();expect(fetcher).not.toHaveBeenCalled();
 reporter.shutdown();reporter.begin();expect(reporter.fail('error')).toBeUndefined();
});
test('disk errors and metadata errors never escape into application startup',async()=>{
 const {reporter,directory}=await fixture();await rm(directory,{recursive:true});await writeFile(directory,'not a directory');
 reporter.begin();expect(reporter.fail('error')).toBeUndefined();await expect(reporter.settled()).resolves.toBeUndefined();
 const broken=new StartupDiagnostics({directory,serviceOrigin:'https://jotmo.senguo.me',metadata:()=>{throw Error('metadata unavailable');}});
 broken.begin();expect(()=>broken.fail('error')).not.toThrow();await broken.settled();
});

test('request timeout aborts delivery without deleting pending report',async()=>{
 let aborted=false;
 const send=vi.fn(async(_url:unknown,init?:RequestInit)=>await new Promise<Response>((_resolve,reject)=>{
  init!.signal!.addEventListener('abort',()=>{aborted=true;reject(new Error('aborted'));},{once:true});
 }));
 const {reporter,directory}=await fixture(send as typeof fetch);
 reporter.begin();reporter.fail('failure');
 await reporter.settled();expect(aborted).toBe(true);expect(await readdir(directory)).toHaveLength(1);
},5000);

test('shutdown aborts in-flight delivery, retains report and rejects subsequent attempts',async()=>{
 const send=vi.fn(async(_url:unknown,init?:RequestInit)=>await new Promise<Response>((_resolve,reject)=>{
  init!.signal!.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
 }));
 const {reporter,directory}=await fixture(send as typeof fetch);
 reporter.begin();reporter.fail('failure');await vi.waitFor(()=>expect(send).toHaveBeenCalledOnce());
 expect(reporter.shutdown()).toBeUndefined();await reporter.settled();
 reporter.begin();reporter.fail('should not send');await reporter.settled();
 expect(send).toHaveBeenCalledOnce();expect(await readdir(directory)).toHaveLength(1);
});

test('discard corrupt queue records without blocking a subsequent valid failure',async()=>{
 const {reporter,directory}=await fixture();
 await writeFile(path.join(directory,'a'.repeat(32)+'.json'),'null');
 await writeFile(path.join(directory,'b'.repeat(32)+'.json'),'{broken');
 reporter.begin();reporter.fail('valid');await reporter.settled();expect(await readdir(directory)).toHaveLength(1);
});


test('keeps the error stack beyond the short summary in the bounded log field',async()=>{
 const {reporter,directory}=await fixture();
 reporter.begin();reporter.fail('Error: '+ 'stack-frame\n'.repeat(400)+'Caused by: original failure');await reporter.settled();
 const report=JSON.parse(await readFile(path.join(directory,(await readdir(directory))[0]!), 'utf8'));
 expect(report.details).not.toContain('Caused by: original failure');
 expect(report.log).toContain('Caused by: original failure');
 expect(Buffer.byteLength(report.log)).toBeLessThanOrEqual(12000);
});


test('preserves bounded diagnostic enums and timestamps but drops arbitrary diagnostic values', async () => {
 const {directory}=await fixture();const log=path.join(directory,'harness.log');
 await writeFile(log, '[supervisor] spawned {"timeoutMs":90000,"atMs":1794499200000}\n[supervisor] authentication-ready {"atMs":1794499200100}\n[supervisor] startup-timeout {"pollCount":358,"healthChecks":12,"phase":"health-check","lastHealthReason":"http-status","lastHealthStatus":503,"lastHealthErrorCode":"ECONNREFUSED","atMs":1794499290000}\n[supervisor] startup-timeout {"phase":"private message","lastHealthReason":"private reason","lastHealthErrorCode":"PRIVATE_SECRET","lastHealthStatus":"private","atMs":"private"}\n');
 const text=await startupLifecycleTail(log);
 expect(text).toContain('"healthChecks":12');expect(text).toContain('"pollCount":358');
 expect(text).toContain('authentication-ready');expect(text).toContain('"phase":"health-check"');
 expect(text).toContain('"lastHealthReason":"http-status"');expect(text).toContain('"lastHealthStatus":503');
 expect(text).toContain('"atMs":1794499290000');expect(text).toContain('ECONNREFUSED');
 expect(text).not.toContain('private');expect(text).not.toContain('PRIVATE_SECRET');
});

test('persists original failure time through an offline retry using existing log contract',async()=>{
 const f=await fixture(); f.reporter.begin(); f.reporter.fail('failed'); await f.reporter.settled();
 const filename=(await readdir(f.directory))[0]!;
 const original=JSON.parse(await readFile(path.join(f.directory,filename),'utf8'));
 expect(original.log).toMatch(/\[startup-report\] timing \{"attemptStartedAtMs":\d+,"failureOccurredAtMs":\d+\}/);
 const send=vi.fn(async(_url:unknown,init?:RequestInit)=>{expect(JSON.parse(init!.body as string).log).toBe(original.log);return new Response(null,{status:202});});
 const next=new StartupDiagnostics({directory:f.directory,serviceOrigin:'https://jotmo.senguo.me',fetcher:send as typeof fetch,metadata:()=>{throw Error('unused');}});
 next.begin();await next.settled();expect(send).toHaveBeenCalledOnce();
});

test('retains timeout evidence after a maximum-size failure message', async()=>{
 const {reporter,directory}=await fixture();const log=path.join(directory,'harness.log');
 reporter.begin('harness-start');
 await writeFile(log,'[supervisor] spawned {"atMs":1794499200000}\n[supervisor] authentication-ready {"atMs":1794499200100}\n[supervisor] startup-timeout {"phase":"health-check","lastHealthReason":"http-status","lastHealthStatus":503,"healthChecks":12,"pollCount":358,"atMs":1794499290000}\n');
 reporter.fail('中'.repeat(6000),log);await reporter.settled();
 const filename=(await readdir(directory)).find(name=>name.endsWith('.json'))!;
 const report=JSON.parse(await readFile(path.join(directory,filename),'utf8'));
 expect(report.log).toContain('failureOccurredAtMs');expect(report.log).toContain('startup-timeout');expect(report.log).toContain('"lastHealthStatus":503');
 expect(Buffer.byteLength(report.log)).toBeLessThanOrEqual(12000);
});

test('keeps safe process/auth diagnosis through telemetry tail and rejects raw identity',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'startup-diagnostic-'));roots.push(dir);
 const file=path.join(dir,'harness.log');
 await writeFile(file, '[supervisor] spawned {}\n'+
  '[supervisor] startup-operation-failed {"operation":"register-new","diagnosticReason":"query-timeout","elapsedMs":5005,"commandLine":"private secret"}\n'+
  '[supervisor] authentication-failed {"authPhase":"authenticated-page","diagnosticReason":"network-error","errorCode":"ECONNRESET","status":303,"url":"private secret"}\n');
 const tail=await startupLifecycleTail(file);
 expect(tail).toContain('register-new');expect(tail).toContain('query-timeout');expect(tail).toContain('authenticated-page');expect(tail).toContain('ECONNRESET');expect(tail).not.toContain('private');
});

test.each(['recovered','not-applicable','cancelled','failed'] as const)('correlates Web recovery %s without intermediate duplicate failures',async outcome=>{
 const {reporter,directory}=await fixture();
 const run=reporter.reportWebBootRecovery('web boot: 1 entry did not activate\nexample: failed',async()=>{
  reporter.cancel();reporter.starting();reporter.fail('intermediate supervisor error');
  if(outcome==='failed')throw Error('retry failed token=private');
  return outcome;
 });
 if(outcome==='failed')await expect(run).rejects.toThrow('retry failed');else await run;
 await reporter.settled();
 const reports=await Promise.all((await readdir(directory)).map(async f=>JSON.parse(await readFile(path.join(directory,f),'utf8'))));
 expect(reports).toHaveLength(2);
 const markers=reports.map(r=>JSON.parse(r.log.match(/\[startup-report\] web-recovery (\{[^\n]+\})/)[1]));
 expect(new Set(markers.map(m=>m.attemptId)).size).toBe(1);
 const result=reports.find(r=>r.log.includes('"phase":"outcome"'));
 expect(result.recovery).toBe(outcome==='recovered'?'completed':outcome==='failed'?'failed':'unknown');
 expect(result.log).toContain('"outcome":"'+outcome+'"');
 expect(JSON.stringify(reports)).not.toContain('token=private');
 reporter.starting();reporter.fail('independent later failure');await reporter.settled();
 expect(await readdir(directory)).toHaveLength(3);
});

test('keeps correlation and completed recovery on offline resend',async()=>{
 const f=await fixture();await f.reporter.reportWebBootRecovery('plugin failed',async()=> 'recovered');await f.reporter.settled();
 const saved=await Promise.all((await readdir(f.directory)).map(async file=>JSON.parse(await readFile(path.join(f.directory,file),'utf8'))));
 const sent:any[]=[];
 const reporter=new StartupDiagnostics({directory:f.directory,serviceOrigin:'https://jotmo.senguo.me',metadata:()=>{throw Error('unused');},fetcher:async(_u,o)=>{sent.push(JSON.parse(o!.body as string));return new Response(null,{status:202});}});
 reporter.begin();await reporter.settled();expect(sent).toHaveLength(2);
 expect(sent.find(r=>r.recovery==='completed')).toEqual(saved.find(r=>r.recovery==='completed'));
});

test('retains current timed stop evidence when child output pushes spawn outside tail', async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'startup-tail-'));roots.push(dir);
 const file=path.join(dir,'harness.log');const since=Date.now()-1000;
 await writeFile(file,'[supervisor] spawned {}\n'+'x'.repeat(70000)+'\n'+
  `[supervisor] process-signal-result {"atMs":${since-1},"signal":"SIGTERM","signalResult":"sent"}\n`+
  `[supervisor] process-signal-result {"atMs":${since+1},"signal":"SIGKILL","signalResult":"failed","commandExitCode":5,"stderr":"secret username"}\n`+
  `[supervisor] process-exit-wait {"atMs":${since+2},"signal":"SIGKILL","exited":false,"timeoutMs":5000}\n`);
 const tail=await startupLifecycleTail(file,since);
 expect(tail).toContain('"commandExitCode":5');expect(tail).toContain('"exited":false');
 expect(tail).not.toContain('SIGTERM');expect(tail).not.toContain('secret');
 expect(await startupLifecycleTail(file)).toBe('');
});

test('runtime cleanup primary code survives offline queue and upload sanitization',async()=>{
 const {withStagingCleanup}=await import('../src/runtime/cleanup-diagnostics.js');
 const {reporter,directory,fetcher}=await fixture();
 reporter.begin();
 try {await withStagingCleanup(async()=>{throw Object.assign(new Error('private-primary'),{code:'ENOSPC',syscall:'open'})},async()=>{throw Object.assign(new Error('cleanup'),{code:'ENOTEMPTY',syscall:'rmdir'})});}
 catch(error){reporter.fail((error as Error).stack!);}
 await reporter.settled();
 const files=await readdir(directory);expect(files).toHaveLength(1);
 const report=JSON.parse(await readFile(path.join(directory,files[0]!),'utf8'));
 expect(report.log).toContain('[runtime-cleanup]');expect(report.log).toContain('ENOSPC');
 expect(report.log).not.toContain('private-primary');
 expect(fetcher).toHaveBeenCalled();
 expect(String(vi.mocked(fetcher).mock.calls[0]![1]!.body)).toContain('ENOSPC');
});
