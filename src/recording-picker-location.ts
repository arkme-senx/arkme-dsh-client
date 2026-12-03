import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Native-only, account-scoped directory hint; never grants filesystem access. */
export async function readRecordingPickerDirectory(directory: string): Promise<string | undefined> {
  try {
    const file = path.join(directory, 'recording-picker-location.json');
    if ((await stat(file)).size > 16_384) return;
    const raw = JSON.parse(await readFile(file, 'utf8'));
    if (raw.version !== 1 || typeof raw.directory !== 'string' || raw.directory.length > 4096 || !path.isAbsolute(raw.directory)) return;
    let candidate = raw.directory;
    for (;;) {
      try { if ((await stat(candidate)).isDirectory()) { await access(candidate, constants.R_OK); return candidate; } } catch { /* Missing/unmounted/unreadable: try the parent. */ }
      const parent = path.dirname(candidate);
      if (parent === candidate) return;
      candidate = parent;
    }
  } catch { return; }
}
export async function rememberRecordingPickerDirectory(directory: string, selectedFile: string): Promise<void> {
  if (!path.isAbsolute(selectedFile)) throw new Error('录音文件位置无效');
  const file = path.join(directory, 'recording-picker-location.json'), temporary = `${file}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, directory: path.dirname(selectedFile) }) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
