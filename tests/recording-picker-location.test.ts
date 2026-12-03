import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { readRecordingPickerDirectory, rememberRecordingPickerDirectory } from '../src/recording-picker-location.js';
import { NativeRecordingPicker } from '../src/recording-file-picker.js';
const roots: string[] = [];
async function fixture() { const root = await mkdtemp(path.join(tmpdir(), 'arkme-picker-')); roots.push(root); const folder = path.join(root, 'audio', 'nested'); await mkdir(folder, { recursive: true }); return { root, folder, account: path.join(root, 'account-a') }; }
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
it('remembers a successful folder across picker instances, cancel does not replace it, and accounts stay separate', async () => {
  const { root, folder, account } = await fixture();
  const owner = Object.assign(new EventEmitter(), { id: 1, webContents: new EventEmitter(), isDestroyed: () => false, isVisible: () => true, isFocused: () => true, isMinimized: () => false, isFullScreen: () => false, getBounds: () => ({}) }) as unknown as BrowserWindow;
  const show = vi.fn().mockResolvedValueOnce({ canceled: false, filePaths: [path.join(folder, 'a.wav')] }).mockResolvedValue({ canceled: true, filePaths: [] });
  await new NativeRecordingPicker(show, () => {}).pick(owner, () => true, account);
  await new NativeRecordingPicker(show, () => {}).pick(owner, () => true, account);
  expect(show.mock.calls[1]?.[1]).toBe(folder); expect(await readRecordingPickerDirectory(account)).toBe(folder);
  expect(await readRecordingPickerDirectory(path.join(root, 'account-b'))).toBeUndefined();
});
it('falls back to an existing parent and ignores malformed or oversized location hints', async () => {
  const { folder, account } = await fixture(); await rememberRecordingPickerDirectory(account, path.join(folder, 'a.wav')); await rm(folder, { recursive: true });
  expect(await readRecordingPickerDirectory(account)).toBe(path.dirname(folder));
  const file = path.join(account, 'recording-picker-location.json');
  for (const raw of ['null', '{bad', JSON.stringify({ version: 1, directory: 'relative' }), ' '.repeat(16385)]) { await writeFile(file, raw); expect(await readRecordingPickerDirectory(account)).toBeUndefined(); }
});
it('rejects a selection after account changes before persisting its folder', async () => {
  const { folder, account } = await fixture(); let valid = true;
  const owner = Object.assign(new EventEmitter(), { id: 1, webContents: new EventEmitter(), isDestroyed: () => false }) as unknown as BrowserWindow;
  const picker = new NativeRecordingPicker(async () => { valid = false; return { canceled: false, filePaths: [path.join(folder, 'a.wav')] }; }, () => {});
  await expect(picker.pick(owner, () => valid, account)).rejects.toThrow('账号'); expect(await readRecordingPickerDirectory(account)).toBeUndefined();
});
