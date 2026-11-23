// Run alongside compiled dist/. Uses an owned temporary directory and a fake uploader.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';
import {StartupDiagnostics} from './dist/startup-diagnostics.js';
const root=await mkdtemp(path.join(os.tmpdir(),'arkme-owned-tail-'));
const directory=path.join(root,'queue');const log=path.join(root,'harness.log');
const reporter=new StartupDiagnostics({directory,serviceOrigin:'https://jotmo.senguo.me',fetcher:async()=>{throw Error('offline fixture');},metadata:()=>({version:'3.0.36',build:314,platform:'windows',osVersion:'10.0.26200',architecture:'x64'})});
reporter.begin('harness-start');const now=Date.now();
await writeFile(log,'[supervisor] spawned {}\n'+'x'.repeat(70000)+'\n'+
`[supervisor] startup-operation-failed {"atMs":${now},"operation":"register-new","diagnosticReason":"query-timeout","elapsedMs":30001,"commandLine":"private"}\n`+
`[supervisor] process-signal-result {"atMs":${now},"signal":"SIGKILL","signalResult":"failed","commandExitCode":5,"stderr":"private"}\n`+
`[supervisor] process-exit-wait {"atMs":${now},"signal":"SIGKILL","exited":false,"timeoutMs":1000}\n`);
reporter.fail('owned fixture',log);await reporter.settled();
const files=await readdir(directory);assert.equal(files.length,1);
const report=JSON.parse(await readFile(path.join(directory,files[0]),'utf8'));
assert.match(report.log,/register-new/);assert.match(report.log,/query-timeout/);assert.match(report.log,/"commandExitCode":5/);assert.match(report.log,/"exited":false/);assert.doesNotMatch(report.log,/private/);
console.log(JSON.stringify({pass:true,log:report.log}));
