import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { RuntimeDataTransactionStore } from '../src/runtime-data-transaction.js';
vi.mock('node:fs/promises', { spy: true });
test('snapshot failure retains original identity and safe operation context', async () => {
 const root=await mkdtemp(join(tmpdir(),'snapshot-diagnostic-'));
 try {
  const home=join(root,'private-home'); await mkdir(home);
  const error=Object.assign(new Error('private path'),{code:'EPERM',syscall:'symlink',errno:-4048});
  vi.mocked(cp).mockRejectedValueOnce(error);
  const store=new RuntimeDataTransactionStore({userDataPath:root,environment:'test'});
  await expect(store.begin({dshHome:home,releaseId:'r',harnessIdentity:'h'})).rejects.toBe(error);
  const line=error.stack!.split('\n')[0]!;
  expect(line).toContain('[runtime-snapshot]');expect(line).toContain('"code":"EPERM"');
  expect(line).not.toMatch(/private|snapshot-diagnostic-/);
  expect(error.message).toBe('private path');
 } finally { vi.restoreAllMocks(); await rm(root,{recursive:true,force:true}); }
});
