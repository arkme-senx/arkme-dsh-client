// Run from an isolated directory containing dist/ and mock-dsh.mjs. No installed profile is used.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {HarnessProcessSupervisor} from './dist/harness-supervisor.js';
import {startupLifecycleTail} from './dist/startup-diagnostics.js';
import {writeHarnessProcessReceipt,assertPreviousHarnessExited,clearExitedHarnessProcessReceipt} from './dist/harness-process-lifetime.js';
import {mkdtemp,readFile} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
const root=await mkdtemp(path.join(os.tmpdir(),'arkme-owned-stop-'));
const results=[];
for(let i=0;i<10;i++){
 const logPath=path.join(root,`${i}.log`);
 const s=new HarnessProcessSupervisor({execPath:process.execPath,dshBinPath:path.resolve('mock-dsh.mjs'),dshHome:path.join(root,`home${i}`),logPath,packageManagerBinPath:root,packageManagerCliPath:path.join(root,'unused.cjs')});
 const begin=Date.now();
 try{await s.start(root,{timeoutMs:10000,pollIntervalMs:50});const state=s.getState()?.kind;if(state!=='ready')throw Error('not ready '+state);await s.stop('quit');results.push({iteration:i,ready:true,stopped:true,elapsedMs:Date.now()-begin,log:await startupLifecycleTail(logPath)});}catch(e){results.push({iteration:i,error:String(e),log:await startupLifecycleTail(logPath).catch(()=>'' )});await s.stop('quit').catch(()=>{});break;}
}
assert.equal(results.length,10);assert.ok(results.every(r=>r.stopped));
for(let i=0;i<10;i++){
 const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
 const exited=once(child,'exit');await once(child,'spawn');const receipt=path.join(root,`receipt${i}.json`);const started=Date.now();
 try {
  await writeHarnessProcessReceipt(receipt,{schemaVersion:1,pid:child.pid,generation:'owned-test'});
  await assert.rejects(assertPreviousHarnessExited(receipt)); // known live owned process must remain protected
  child.kill();await exited;
  await clearExitedHarnessProcessReceipt(receipt,'owned-test');
  results.push({identityIteration:i,pass:true,elapsedMs:Date.now()-started});
 } finally {if(child.exitCode===null){child.kill();await exited;}}
}
console.log(JSON.stringify({results},null,2));
