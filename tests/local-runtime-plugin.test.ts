import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  assertRuntimePluginReady,
  prepareRuntimePluginTransaction,
  stageLocalRuntimePlugin,
  validatePackagedPluginMetadata,
  verifyRuntimePlugin,
  verifyRuntimePluginProvenance,
  writePluginProvenance,
} from '../scripts/local-runtime-plugin.mjs';

test('refuses packaging an old plugin declaration into a newer Harness release set', () => {
  const manifest = {
    name: '@senguoyun/dsh-arkme', version: '3.0.18',
    arkme: { desktopHarnessReady: { version: 1 } },
    peerDependencies: { '@deepseek-ai/dsh-llm': '^0.1.5-rc.2' },
  };
  expect(() => assertRuntimePluginReady(manifest, '0.2.1-rc.2')).toThrow('does not declare compatibility');
  expect(() => assertRuntimePluginReady(manifest, '0.1.5-rc.2')).not.toThrow();
  expect(() => assertRuntimePluginReady({ ...manifest, engines: { dsh: '0.2.1-rc.2' } }, '0.2.1-rc.2')).not.toThrow();
});

test('readiness gate rejects plugin without the desktopHarnessReady capability', () => {
  expect(() => assertRuntimePluginReady({ name: '@senguoyun/dsh-arkme', version: '0.1.52' })).toThrow('desktopHarnessReady');
  expect(() => assertRuntimePluginReady({ arkme: { desktopHarnessReady: { version: 1 } } })).not.toThrow();
});

test('local candidate preserves real version and bytes, records content provenance, and rejects forged metadata', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arkme-local-plugin-'));
  try {
    const localPluginDir = path.join(root, 'source');
    const runtimeRoot = path.join(root, 'runtime');
    const pluginDir = path.join(runtimeRoot, 'node_modules', '@senguoyun', 'dsh-arkme');
    await mkdir(path.join(localPluginDir, 'lib'), { recursive: true });
    const manifest = {
      name: '@senguoyun/dsh-arkme',
      version: '3.0.80',
      files: ['lib', 'cordis.patch.yml'],
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      arkme: { desktopHarnessReady: { version: 1 } },
    };
    await writeFile(path.join(localPluginDir, 'package.json'), JSON.stringify(manifest));
    await writeFile(path.join(localPluginDir, 'cordis.patch.yml'), '[]\n');
    await writeFile(path.join(localPluginDir, 'lib/index.js'), 'export const ok = true;\n');
    await writeFile(path.join(localPluginDir, 'lib/client.js'), 'window.arkmeDesktop?.notifyHarnessReady?.();');

    const source = await stageLocalRuntimePlugin({ localPluginDir, pluginDir });
    expect(source.packageVersion).toBe('3.0.80');
    expect(source.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(path.join(pluginDir, 'lib/client.js'), 'utf8')).toBe('window.arkmeDesktop?.notifyHarnessReady?.();');

    await writePluginProvenance({ pluginDir, source, packageVersion: '3.0.80' });
    const provenance = JSON.parse(await readFile(path.join(pluginDir, 'PLUGIN_PROVENANCE.json'), 'utf8'));
    expect(provenance).toMatchObject({ source: 'local', releaseEligible: false, contentSha256: source.contentSha256 });
    expect(provenance.commit).toBeUndefined();
    expect(() => validatePackagedPluginMetadata({ manifest, provenance, expectedSource: source })).not.toThrow();
    expect(() => validatePackagedPluginMetadata({
      manifest,
      provenance: { ...provenance, contentSha256: '0'.repeat(64) },
      expectedSource: source,
    })).toThrow();
    await expect(verifyRuntimePluginProvenance({ pluginDir, runtimeRoot, source })).resolves.toEqual({
      packageName: '@senguoyun/dsh-arkme',
      packageVersion: '3.0.80',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prepareRuntimePluginTransaction rejects symlinks and rolls back provenance on failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arkme-local-plugin-tx-'));
  try {
    const runtimeRoot = path.join(root, 'runtime');
    const pluginDir = path.join(runtimeRoot, 'node_modules', '@senguoyun', 'dsh-arkme');
    await mkdir(path.join(pluginDir, 'lib'), { recursive: true });
    const manifest = {
      name: '@senguoyun/dsh-arkme',
      version: '3.0.80',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    };
    await writeFile(path.join(pluginDir, 'package.json'), JSON.stringify(manifest));
    await writeFile(path.join(pluginDir, 'cordis.patch.yml'), '[]\n');
    await writeFile(path.join(pluginDir, 'lib/index.js'), 'export {};\n');
    await writeFile(path.join(pluginDir, 'lib/client.js'), 'export {};\n');
    const source = {
      kind: 'local' as const,
      packageName: '@senguoyun/dsh-arkme',
      packageVersion: '3.0.80',
      contentSha256: 'a'.repeat(64),
    };

    await expect(prepareRuntimePluginTransaction({
      pluginDir,
      runtimeRoot,
      source,
      importPlugin: async () => {},
      finalizeRuntime: async () => { throw new Error('finalize failed'); },
    })).rejects.toThrow('finalize failed');

    await expect(access(path.join(pluginDir, 'PLUGIN_PROVENANCE.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const entries = await readdir(pluginDir);
    expect(entries.some(name => name.startsWith('.PLUGIN_PROVENANCE.json.'))).toBe(false);

    await symlink(path.join(root, 'outside'), path.join(pluginDir, 'lib', 'escape.js'));
    await expect(verifyRuntimePlugin({ pluginDir, runtimeRoot, source })).rejects.toThrow('symbolic links');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
