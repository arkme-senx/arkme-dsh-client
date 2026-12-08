import { mkdtemp, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { StandaloneCoreSupervisor } from '../src/standalone-core-supervisor.js';
import { StartupDiagnostics } from '../src/startup-diagnostics.js';

test('real silent child timeout diagnostics survive offline report retry without changing message', async () => {
 const root=await mkdtemp(path.join(tmpdir(),'core-diag-'));const entry=path.join(root,'silent.mjs');
 await writeFile(entry,'setInterval(()=>{},1000)');
 const sup=new StandaloneCoreSupervisor({execPath:process.execPath,entryPath:entry,environment:'test',dshHome:root,logPath:path.join(root,'core.log'),startupTimeoutMs:150});
 try {
  const error=await sup.start().catch(e=>e);
  expect(error.message).toBe('Arkme standalone core startup timed out after 150ms');
  const line=error.stack.split('\n')[0]; const d=JSON.parse(line.slice('[standalone-startup] '.length));
  expect(d).toMatchObject({schema:1,spawned:true,stdoutBytes:0,stderrBytes:0,timeoutMs:150,moduleError:'none'});
  const directory=path.join(root,'reports');const options={directory,serviceOrigin:'https://jotmo.senguo.me',metadata:()=>({version:'3.0.44',build:322,platform:'windows',osVersion:'10.0.26200',architecture:'x64'})};
  const offline=new StartupDiagnostics({...options,fetcher:(async()=>new Response(null,{status:503})) as typeof fetch});
  offline.begin();offline.fail(error.stack);await offline.settled();
  const queued=JSON.parse(await readFile(path.join(directory,(await readdir(directory))[0]!),'utf8'));expect(queued.log).toContain(line);
  const sent:string[]=[];const online=new StartupDiagnostics({...options,fetcher:(async(_u,init)=>{sent.push(String(init?.body));return new Response(null,{status:202})}) as typeof fetch});
  online.begin();await online.settled();expect(sent).toHaveLength(1);expect(JSON.parse(sent[0]!).event_id).toBe(queued.event_id);expect(JSON.parse(sent[0]!).log).toContain(line);
 } finally {await sup.stop();await rm(root,{recursive:true,force:true});}
});
