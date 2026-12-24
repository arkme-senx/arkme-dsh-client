import { it, expect } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyMasHelperEntitlements } from '../../scripts/mas/verify-dev.mjs';

it('verifies MAS Helpers exist and carry app-sandbox + inherit entitlements', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mas-helper-verify-'));
  const app = path.join(root, 'Arkme.app');
  const frameworks = path.join(app, 'Contents/Frameworks');
  try {
    await mkdir(frameworks, { recursive: true });
    await expect(
      verifyMasHelperEntitlements(app, async () => ({
        'com.apple.security.app-sandbox': true,
        'com.apple.security.inherit': true,
      })),
    ).rejects.toThrow(/missing Helper bundles/i);

    await mkdir(path.join(frameworks, 'Arkme Helper.app'), { recursive: true });
    await expect(
      verifyMasHelperEntitlements(app, async () => ({
        'com.apple.security.app-sandbox': true,
        'com.apple.security.inherit': true,
      })),
    ).resolves.toEqual(['Arkme Helper.app']);

    await expect(
      verifyMasHelperEntitlements(app, async () => ({
        'com.apple.security.app-sandbox': true,
      })),
    ).rejects.toThrow(/com\.apple\.security\.inherit/);

    await expect(
      verifyMasHelperEntitlements(app, async () => ({
        'com.apple.security.inherit': true,
      })),
    ).rejects.toThrow(/com\.apple\.security\.app-sandbox/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
