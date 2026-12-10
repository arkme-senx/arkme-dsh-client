import { constants } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import path from 'node:path';

const diagnostics = new WeakMap<Error, string>();
const codes = new Set(['EPERM', 'EACCES', 'EEXIST', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'EBUSY', 'ENAMETOOLONG']);
function safeCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && codes.has(code) ? code : 'other';
}
async function snapshot(file: string): Promise<object> {
  try {
    const info = await lstat(file);
    // access(W_OK) is an advisory probe, not a Windows ACL or sharing-lock check.
    const writeAccess = await access(file, constants.W_OK).then(() => 'passed', error => safeCode(error));
    return { kind: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
      size: info.size, modeBits: info.mode & 0o777, writeAccess };
  } catch (error) {
    const code = safeCode(error);
    return { kind: code === 'ENOENT' ? 'missing' : 'unknown', code };
  }
}
export function archiveFailureDiagnostic(error: unknown): string {
  return error instanceof Error ? diagnostics.get(error) ?? '' : '';
}

/** Error-only, bounded read-only probes. No filenames, archive names or file contents. */
export async function annotateArchiveFailure(error: unknown, target: string, context: {
  operation: 'directory-create' | 'parent-create' | 'entry-write';
  entryIndex: number; entryBytes: number; totalEntryBytes: number;
  opened: boolean; bytesWritten: number; elapsedMs: number;
}): Promise<void> {
  if (!(error instanceof Error)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const system = error as NodeJS.ErrnoException;
    const state = await Promise.race([
      Promise.all([snapshot(target), snapshot(path.dirname(target))]).then(([targetAfter, parentAfter]) => ({ probe: 'completed', targetAfter, parentAfter })),
      new Promise<{probe: string}>(resolve => { timer = setTimeout(() => resolve({ probe: 'timed-out' }), 250); })
    ]);
    const extension = path.extname(target).toLowerCase();
    const diagnostic = {
      schema: 1, ...context, code: safeCode(error),
      syscall: ['open', 'write', 'mkdir', 'close'].includes(system.syscall ?? '') ? system.syscall : 'other',
      // libuv/Node errno is NOT a native Win32 GetLastError code.
      nodeErrno: Number.isSafeInteger(system.errno) ? system.errno : null,
      platform: process.platform, flags: context.operation === 'entry-write' ? 'wx' : null,
      fileKind: ['.dll', '.exe', '.node'].includes(extension) ? extension.slice(1) : 'other',
      absolutePathChars: path.resolve(target).length,
      maxComponentChars: Math.max(...path.resolve(target).split(/[\\/]/).map(part => part.length)),
      ...state
    };
    const line = `[runtime-archive] ${JSON.stringify(diagnostic)}`;
    diagnostics.set(error, line);
    // Put before long paths/messages so existing startup report truncation retains it.
    error.stack = `${line}\n${error.stack ?? `${error.name}: ${error.message}`}`;
  } catch { /* Diagnostics must never replace the original error. */ }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
