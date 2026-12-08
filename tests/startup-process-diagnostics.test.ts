import { expect, test } from 'vitest';
import { StartupProcessDiagnostics } from '../src/startup-process-diagnostics.js';

test('retains safe missing-module evidence across chunks without paths or tokens', () => {
 let now=100; const d=new StartupProcessDiagnostics(()=>now);
 d.output('stderr', "Error: Cannot find package 'C:\\Users\\private\\node_modules\\ali-");
 now=110; d.output('stderr', "oss\\index.js' imported from private\ncode: 'ERR_MODULE_NOT_FOUND' token=secret");
 now=120; d.output('stdout','private business output');
 now=130; const s=d.snapshot();
 expect(s).toMatchObject({elapsedMs:30,stdoutBytes:23,firstOutputMs:0,lastOutputAgoMs:10,moduleError:'ERR_MODULE_NOT_FOUND',missingDependency:'ali-oss'});
 expect(JSON.stringify(s)).not.toMatch(/private|secret|Users/);
});

test('silent children remain distinguishable from unrecognized output', () => {
 const d=new StartupProcessDiagnostics(()=>100);
 expect(d.snapshot()).toMatchObject({stdoutBytes:0,stderrBytes:0,firstOutputMs:null,lastOutputAgoMs:null,moduleError:'none',missingDependency:'none'});
 d.output('stderr', "Cannot find package 'unknown-private-package' ERR_MODULE_NOT_FOUND");
 expect(d.snapshot()).toMatchObject({moduleError:'ERR_MODULE_NOT_FOUND',missingDependency:'none'});
});
