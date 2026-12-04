// Bundle for Windows; all writes stay in an owned temporary directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { extractTarZstd } from '../../src/runtime/archive.js';
import { StartupDiagnostics } from '../../src/startup-diagnostics.js';
async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'arkme-archive-diag-'));
  const relative = 'harness/node_modules/sherpa-onnx-win-x64/onnxruntime.dll';
  const tar = pack(); tar.entry({name:relative}, 'fixture-not-a-real-dll'); tar.finalize();
  const chunks: Buffer[] = []; for await (const chunk of tar) chunks.push(chunk);
  const archive = zstdCompressSync(Buffer.concat(chunks));
  const results: object[] = [];
  try {
    const healthy = path.join(root,'healthy');
    await extractTarZstd(archive,healthy);
    assert.equal(await readFile(path.join(healthy,relative),'utf8'),'fixture-not-a-real-dll');
    results.push({case:'healthy',passed:true});
    for (const kind of ['existing','readonly','parent-file','injected-eperm']) {
      const destination = path.join(root,kind); const target=path.join(destination,relative);
      if(kind==='parent-file') { await mkdir(destination,{recursive:true}); await writeFile(path.join(destination,'harness'),'block'); }
      else if(kind!=='injected-eperm') { await mkdir(path.dirname(target),{recursive:true}); await writeFile(target,'keep'); if(kind==='readonly') await chmod(target,0o444); }
      const originalWriter = fs.createWriteStream;
      const injected = Object.assign(new Error('fixture injected EPERM'),{code:'EPERM',syscall:'open',errno:-4048});
      if(kind==='injected-eperm') {fs.createWriteStream=()=>{throw injected;};syncBuiltinESMExports();}
      let failure: unknown;
      try { await extractTarZstd(archive,destination); } catch(error) {failure=error;}
      finally {fs.createWriteStream=originalWriter;syncBuiltinESMExports();}
      if(kind==='injected-eperm') assert.equal(failure,injected);
      assert.ok(failure instanceof Error);
      const line = failure.stack!.split('\n')[0]!;
      assert.ok(line.startsWith('[runtime-archive] '));
      const diagnostic=JSON.parse(line.slice('[runtime-archive] '.length));
      assert.equal(diagnostic.operation,kind==='parent-file'?'parent-create':'entry-write');
      assert.equal(diagnostic.opened,false);
      assert.equal(diagnostic.bytesWritten,0);
      assert.ok(!line.includes(root));
      if(kind!=='parent-file' && kind!=='injected-eperm') assert.equal(await readFile(target,'utf8'),'keep');
      const sent: string[]=[]; const directory=path.join(root,kind+'-reports');
      const options={directory,serviceOrigin:'https://jotmo.senguo.me',metadata:()=>({version:'3.0.44',build:322,platform:process.platform==='win32'?'windows':'macos',osVersion:'10.0.22631',architecture:'x64'})};
      const offline=new StartupDiagnostics({...options,fetcher:async()=>new Response(null,{status:503})});
      offline.begin();offline.fail(failure.stack!);await offline.settled();
      const report=JSON.parse(await readFile(path.join(directory,(await readdir(directory))[0]!), 'utf8'));
      assert.ok(report.log.includes(line));
      const reporter=new StartupDiagnostics({...options,fetcher:async(_url,init)=>{sent.push(init!.body as string);return new Response(null,{status:202});}});
      reporter.begin(); await reporter.settled();
      assert.equal(sent.length,1);assert.ok(JSON.parse(sent[0]!).log.includes(line));
      reporter.begin();reporter.cancel();reporter.fail('cancelled');await reporter.settled();assert.equal(sent.length,1);
      results.push({case:kind,passed:true,diagnostic,offlineAndRetryPassed:true,cancellationPassed:true});
      if(kind==='readonly') await chmod(target,0o644);
    }
    console.log(JSON.stringify({platform:process.platform,node:process.version,results},null,2));
  } finally {await rm(root,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
