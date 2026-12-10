import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, rm, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { annotateArchiveFailure, archiveFailureDiagnostic } from '../src/runtime/archive-diagnostics.js';
import { withStagingCleanup } from '../src/runtime/cleanup-diagnostics.js';
vi.mock('node:fs/promises', { spy: true });
const context = {operation:'entry-write' as const, entryIndex:1,entryBytes:10,totalEntryBytes:10,opened:true,bytesWritten:3,elapsedMs:2};
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
test('unavailable probes time out, never substitute primary error, and leak no untrusted strings', async () => {
  vi.useFakeTimers(); vi.mocked(lstat).mockImplementation(() => new Promise(() => {}));
  const error = Object.assign(new Error('original'), {code:'private',syscall:'private',errno:'private'});
  const task = annotateArchiveFailure(error, '/Users/private/file.dll', context);
  await vi.advanceTimersByTimeAsync(250); await task;
  const line = archiveFailureDiagnostic(error);
  expect(line).toContain('"probe":"timed-out"'); expect(line).not.toContain('private');
  expect(line).toContain('"opened":true'); expect(line).toContain('"bytesWritten":3');
  expect(line).toContain('"nodeErrno":null'); expect(error.message).toBe('original');
});
test('cleanup error keeps archive primary diagnostic without changing thrown error', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'archive-cleanup-'));
  try {
    const primary = Object.assign(new Error('original'), {code:'EPERM',syscall:'open'});
    await annotateArchiveFailure(primary, path.join(root,'file.dll'), context);
    const cleanup = Object.assign(new Error('cleanup'), {code:'ENOTEMPTY',syscall:'rmdir'});
    await expect(withStagingCleanup(async()=>{throw primary;}, async()=>{throw cleanup;})).rejects.toBe(cleanup);
    expect(cleanup.stack!.split('\n')[0]).toBe(archiveFailureDiagnostic(primary));
    expect(cleanup.stack).toContain('[runtime-cleanup]');
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('immutable errors and non-errors never make diagnostics fail', async () => {
  const error = Object.freeze(Object.assign(new Error('fixed'),{code:'EPERM'}));
  await expect(annotateArchiveFailure(error, '/missing/file.dll', context)).resolves.toBeUndefined();
  await expect(annotateArchiveFailure(null, '/missing/file.dll', context)).resolves.toBeUndefined();
});
