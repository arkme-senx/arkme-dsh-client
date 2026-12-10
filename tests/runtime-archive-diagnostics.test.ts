import { Writable } from 'node:stream';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pack } from 'tar-stream';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, expect, test, vi } from 'vitest';
import { extractTarZstd } from '../src/runtime/archive.js';
import { StartupDiagnostics } from '../src/startup-diagnostics.js';
vi.mock('node:fs', { spy: true });
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function archive() {
  const tar = pack(); const chunks: Buffer[] = [];
  tar.entry({ name: 'harness/node_modules/sherpa-onnx-win-x64/onnxruntime.dll' }, 'sample'); tar.finalize();
  for await (const chunk of tar) chunks.push(chunk);
  return zstdCompressSync(Buffer.concat(chunks));
}
test('EPERM preserves original error and sends bounded safe diagnostics through offline retry', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'archive-diagnostics-')); roots.push(root);
  const original = Object.assign(new Error('private error ' + 'x'.repeat(12000)), { code: 'EPERM', syscall: 'open', errno: -4048 });
  const spy = vi.mocked(createWriteStream).mockImplementation(() => { throw original; });
  await expect(extractTarZstd(await archive(), root)).rejects.toBe(original);
  expect(spy).toHaveBeenCalledTimes(1); // No diagnostic retries of the write.
  expect(original.message).toHaveLength(12014);
  const line = original.stack!.split('\n')[0]!;
  expect(line).toMatch(/^\[runtime-archive\] /);
  const diagnostic = JSON.parse(line.slice('[runtime-archive] '.length));
  expect(diagnostic).toMatchObject({ schema: 1, operation: 'entry-write', code: 'EPERM', syscall: 'open', nodeErrno: -4048, opened: false, bytesWritten: 0, entryIndex: 1, entryBytes: 6, fileKind: 'dll', flags: 'wx', targetAfter: { kind: 'missing' }, parentAfter: { kind: 'directory' } });
  expect(line).not.toContain(root); expect(line).not.toContain('onnxruntime'); expect(line).not.toContain('private');
  expect(Buffer.byteLength(line)).toBeLessThan(2000);
  vi.restoreAllMocks();
  const directory = path.join(root, 'reports');
  const options = { directory, serviceOrigin: 'https://jotmo.senguo.me', metadata: () => ({version:'3.0.44',build:322,platform:'windows',osVersion:'10.0.22631',architecture:'x64'}) };
  const offline = new StartupDiagnostics({ ...options, fetcher: vi.fn(async () => new Response(null, { status:503 })) as typeof fetch });
  offline.begin(); offline.fail(original.stack!); await offline.settled();
  const queued = JSON.parse(await readFile(path.join(directory, (await readdir(directory))[0]!), 'utf8'));
  expect(queued.log).toContain(line); expect(queued.details).toContain(line);
  const sent: string[] = [];
  const online = new StartupDiagnostics({ ...options, fetcher: vi.fn(async (_url: unknown, init?: RequestInit) => { sent.push(init!.body as string); return new Response(null, {status:202}); }) as typeof fetch });
  online.begin(); await online.settled();
  expect(sent).toHaveLength(1); expect(JSON.parse(sent[0]!).log).toContain(line);
  expect(JSON.parse(sent[0]!).event_id).toBe(queued.event_id);
});

test('write failure after open records partial bytes while retaining EPERM identity', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'archive-write-failure-')); roots.push(root);
  const error = Object.assign(new Error('write failed'), {code:'EPERM',syscall:'write',errno:-4048});
  const writer = Object.assign(new Writable({write(_chunk, _encoding, callback) {
    this.emit('open', 42); callback(error);
  }}), {bytesWritten:3});
  vi.mocked(createWriteStream).mockReturnValue(writer as unknown as ReturnType<typeof createWriteStream>);
  await expect(extractTarZstd(await archive(),root)).rejects.toBe(error);
  const diagnostic = JSON.parse(error.stack!.split('\n')[0]!.slice('[runtime-archive] '.length));
  expect(diagnostic).toMatchObject({operation:'entry-write',code:'EPERM',syscall:'write',opened:true,bytesWritten:3});
});
