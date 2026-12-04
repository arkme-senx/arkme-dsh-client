import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import { pack } from "tar-stream";
import {
  installElectronHarnessIntoRelease,
  installElectronPluginOnly,
  installElectronRuntimeRelease,
  PLUGIN_ONLY_DIRECTORY,
  validateInstalledElectronPlugin,
  validateInstalledElectronRuntime
} from "../src/runtime/installer.js";
import { RuntimeArtifactValidationError } from "../src/runtime/errors.js";
import type { ElectronRuntimeManifest } from "../src/runtime/manifest.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function archive(entries: Array<{ name: string; body: string }>): Promise<Buffer> {
  const tar = pack();
  for (const entry of entries) tar.entry({ name: entry.name, mode: 0o755 }, entry.body);
  tar.finalize();
  const chunks: Buffer[] = [];
  await pipeline(tar, createZstdCompress(), new Writable({
    write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); }
  }));
  return Buffer.concat(chunks);
}

function artifact(bytes: Buffer, url: string) {
  return {
    url,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    unpackedSize: 1024
  };
}

describe("Electron runtime release installer", () => {
  test("combines an ABI-148 Harness artifact with the separately managed Arkme plugin", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-installer-"));
    temporaryDirectories.push(root);
    const metadata = JSON.stringify({
      schemaVersion: 1,
      component: "electron-harness",
      version: "0.1.0-rc.8",
      buildId: "electron-build-1",
      target: { os: "darwin", arch: "arm64" },
      runtime: { kind: "electron", electronVersion: "43.2.0", electronMajor: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0"
    });
    const harnessEntries = [
      { name: "harness/runtime-metadata.json", body: metadata },
      { name: "harness/node_modules/@deepseek-ai/dsh/package.json", body: JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.1.0-rc.8" }) },
      { name: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", body: "dsh" },
      { name: "harness/node_modules/pnpm/package.json", body: JSON.stringify({ name: "pnpm", version: "11.19.0" }) },
      { name: "harness/node_modules/pnpm/bin/pnpm.cjs", body: "pnpm" },
      { name: "harness/node_modules/.bin/pnpm", body: "pnpm" },
      { name: "harness/node_modules/.bin/node", body: "node" }
    ];
    const harness = await archive(harnessEntries);
    const plugin = await archive([
      { name: "package.json", body: JSON.stringify({ name: "@senguoyun/dsh-arkme", version: "0.1.18", dsh: { bundle: { patch: "./cordis.patch.yml" } } }) },
      { name: "cordis.patch.yml", body: "[]" },
      { name: "lib/index.js", body: "plugin" },
      { name: "lib/client.js", body: "client" }
    ]);
    const harnessArtifact = artifact(harness, "https://d.jiwo.cc/harness.tar.zst");
    const pluginArtifact = artifact(plugin, "https://d.jiwo.cc/plugin.tar.zst");
    const manifest: ElectronRuntimeManifest = {
      schemaVersion: 1,
      releaseId: "electron-runtime-v1-11111111111111111111111111111111",
      channel: "stable",
      publishedAt: "2026-08-27T00:00:00Z",
      target: { os: "darwin", arch: "arm64" },
      minShellVersion: "0.2.0",
      runtimeApiVersion: 1,
      dataSchemaVersion: 1,
      electron: { major: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0",
      artifacts: {
        harness: { version: "0.1.0-rc.8", versionCode: 1, modulesAbi: 148, entry: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", metadata: "harness/runtime-metadata.json", ...harnessArtifact },
        requiredPlugin: { version: "0.1.18", versionCode: 1, name: "@senguoyun/dsh-arkme", target: "harness/node_modules/@senguoyun/dsh-arkme", ...pluginArtifact }
      }
    };
    const bodies = new Map([[harnessArtifact.url, harness], [pluginArtifact.url, plugin]]);

    await installElectronRuntimeRelease(manifest, path.join(root, "staging"), {
      downloadsPath: path.join(root, "downloads"),
      fetcher: async input => {
        const body = bodies.get(String(input));
        return body === undefined
          ? new Response(null, { status: 404 })
          : new Response(new Uint8Array(body));
      }
    });

    await expect(readFile(path.join(root, "staging", manifest.artifacts.harness.entry), "utf8")).resolves.toBe("dsh");
    await expect(readFile(path.join(root, "staging", manifest.artifacts.requiredPlugin.target, "lib", "index.js"), "utf8")).resolves.toBe("plugin");
    // A restart can reconstruct a fresh staging directory from both verified
    // archives without contacting either artifact host.
    let offlineRequests = 0;
    await installElectronRuntimeRelease(manifest, path.join(root, "offline-staging"), {
      downloadsPath: path.join(root, "downloads"),
      fetcher: async () => { offlineRequests += 1; throw new TypeError("offline"); }
    });
    expect(offlineRequests).toBe(0);
    await validateInstalledElectronRuntime(manifest, path.join(root, "offline-staging"));
    await writeFile(path.join(root, "staging", manifest.artifacts.requiredPlugin.target, "lib", "index.js"), "tampered");
    const tamperedValidation = validateInstalledElectronRuntime(manifest, path.join(root, "staging"));
    await expect(tamperedValidation).rejects.toBeInstanceOf(RuntimeArtifactValidationError);
    await expect(tamperedValidation).rejects.toMatchObject({ code: "INTEGRITY_MISMATCH" });

    const harnessWithNode = await archive([...harnessEntries, { name: "node/bin/node", body: "standalone node" }]);
    const bundledNodeManifest = structuredClone(manifest);
    Object.assign(bundledNodeManifest.artifacts.harness, artifact(harnessWithNode, "https://d.jiwo.cc/harness-with-node.tar.zst"));
    const bundledBodies = new Map([[bundledNodeManifest.artifacts.harness.url, harnessWithNode], [pluginArtifact.url, plugin]]);
    await expect(installElectronRuntimeRelease(bundledNodeManifest, path.join(root, "staging-with-node"), {
      downloadsPath: path.join(root, "downloads-with-node"),
      fetcher: async input => {
        const body = bundledBodies.get(String(input));
        return body === undefined ? new Response(null, { status: 404 }) : new Response(new Uint8Array(body));
      }
    })).rejects.toThrow(/standalone Node/i);

    const reservedFileHarness = await archive([
      ...harnessEntries,
      { name: "runtime-environment.json", body: '{"environment":"prod"}' }
    ]);
    const reservedFileManifest = structuredClone(manifest);
    Object.assign(
      reservedFileManifest.artifacts.harness,
      artifact(reservedFileHarness, "https://d.jiwo.cc/harness-with-receipt.tar.zst")
    );
    const reservedBodies = new Map([
      [reservedFileManifest.artifacts.harness.url, reservedFileHarness],
      [pluginArtifact.url, plugin]
    ]);
    await expect(installElectronRuntimeRelease(
      reservedFileManifest,
      path.join(root, "staging-with-reserved-file"),
      {
        downloadsPath: path.join(root, "downloads-with-reserved-file"),
        fetcher: async input => {
          const body = reservedBodies.get(String(input));
          return body === undefined ? new Response(null, { status: 404 }) : new Response(new Uint8Array(body));
        }
      }
    )).rejects.toMatchObject({
      name: "RuntimeArtifactValidationError",
      code: "RESERVED_RUNTIME_FILE"
    });
  });
});


test("settles both downloads before exposing a failed installation for manual retry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-installer-cancel-"));
  temporaryDirectories.push(root);
  const manifest = { artifacts: {
    harness: { ...artifact(Buffer.from("harness"), "https://d.jiwo.cc/harness.tar.zst") },
    requiredPlugin: { ...artifact(Buffer.from("plugin"), "https://d.jiwo.cc/plugin.tar.zst") }
  } } as ElectronRuntimeManifest;
  let pending = false;
  let cancelled = false;
  await expect(installElectronRuntimeRelease(manifest, path.join(root, "staging"), {
    downloadsPath: path.join(root, "downloads"),
    fetcher: async (input, init) => {
      if (String(input).endsWith("plugin.tar.zst")) {
        // Let the other request start before delivering the permanent failure.
        while (!pending) await new Promise(resolve => setTimeout(resolve, 1));
        return new Response(null, {status: 403});
      }
      pending = true;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => { pending = false; cancelled = true; reject(new Error("cancelled")); }, {once:true});
      });
    }
  })).rejects.toThrow();
  expect(cancelled).toBe(true);
  expect(pending).toBe(false);
});

describe("Two-stage plugin-only + on-demand Harness installation", () => {
  test("installs only the standalone plugin without fetching Harness, then upgrades in place with Harness", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-installer-ondemand-"));
    temporaryDirectories.push(root);
    const metadata = JSON.stringify({
      schemaVersion: 1,
      component: "electron-harness",
      version: "0.1.0-rc.8",
      buildId: "electron-build-1",
      target: { os: "darwin", arch: "arm64" },
      runtime: { kind: "electron", electronVersion: "43.2.0", electronMajor: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0"
    });
    const harness = await archive([
      { name: "harness/runtime-metadata.json", body: metadata },
      { name: "harness/node_modules/@deepseek-ai/dsh/package.json", body: JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.1.0-rc.8" }) },
      { name: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", body: "dsh" },
      { name: "harness/node_modules/pnpm/package.json", body: JSON.stringify({ name: "pnpm", version: "11.19.0" }) },
      { name: "harness/node_modules/pnpm/bin/pnpm.cjs", body: "pnpm" },
      { name: "harness/node_modules/.bin/pnpm", body: "pnpm" },
      { name: "harness/node_modules/.bin/node", body: "node" }
    ]);
    const plugin = await archive([
      { name: "package.json", body: JSON.stringify({ name: "@senguoyun/dsh-arkme", version: "3.0.89", dsh: { bundle: { patch: "./cordis.patch.yml" } } }) },
      { name: "cordis.patch.yml", body: "[]" },
      { name: "lib/index.js", body: "plugin-entry" },
      { name: "lib/client.js", body: "client-entry" },
      { name: "lib/standalone-core.js", body: "standalone-core" },
      { name: "lib/standalone-shell.js", body: "standalone-shell" }
    ]);
    const harnessArtifact = artifact(harness, "https://d.jiwo.cc/harness.tar.zst");
    const pluginArtifact = artifact(plugin, "https://d.jiwo.cc/plugin.tar.zst");
    const manifest: ElectronRuntimeManifest = {
      schemaVersion: 1,
      releaseId: "electron-runtime-v1-22222222222222222222222222222222",
      channel: "stable",
      publishedAt: "2026-12-01T00:00:00Z",
      target: { os: "darwin", arch: "arm64" },
      minShellVersion: "0.2.0",
      runtimeApiVersion: 1,
      dataSchemaVersion: 1,
      electron: { major: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0",
      artifacts: {
        harness: { version: "0.1.0-rc.8", versionCode: 1, modulesAbi: 148, entry: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", metadata: "harness/runtime-metadata.json", ...harnessArtifact },
        requiredPlugin: { version: "3.0.89", versionCode: 1, name: "@senguoyun/dsh-arkme", target: "harness/node_modules/@senguoyun/dsh-arkme", ...pluginArtifact }
      }
    };

    const fetchedStageA: string[] = [];
    const progressStageA: Array<{ phase: string; scope?: string | undefined }> = [];
    const releaseDir = path.join(root, "release");
    await installElectronPluginOnly(manifest, releaseDir, {
      downloadsPath: path.join(root, "downloads"),
      fetcher: async input => {
        const url = String(input);
        fetchedStageA.push(url);
        if (url === pluginArtifact.url) return new Response(new Uint8Array(plugin));
        throw new Error(`Unexpected fetch during plugin-only install: ${url}`);
      },
      onProgress: state => { progressStageA.push({ phase: state.phase, scope: state.scope }); }
    });

    // Harness URL MUST NEVER be fetched during Stage A!
    expect(fetchedStageA).toEqual([pluginArtifact.url]);
    expect(progressStageA.some(p => p.scope === "plugin-only")).toBe(true);
    await validateInstalledElectronPlugin(manifest, releaseDir);
    await expect(readFile(path.join(releaseDir, PLUGIN_ONLY_DIRECTORY, "lib", "standalone-core.js"), "utf8")).resolves.toBe("standalone-core");
    await expect(validateInstalledElectronRuntime(manifest, releaseDir)).rejects.toBeInstanceOf(RuntimeArtifactValidationError);

    // Stage B: On-demand Harness install fetches ONLY Harness, keeps plugin/ intact, populates canonical harness/node_modules/@senguoyun/dsh-arkme.
    const fetchedStageB: string[] = [];
    const progressStageB: Array<{ phase: string; scope?: string | undefined }> = [];
    await installElectronHarnessIntoRelease(manifest, releaseDir, path.join(root, "harness-staging"), {
      downloadsPath: path.join(root, "downloads"),
      fetcher: async input => {
        const url = String(input);
        fetchedStageB.push(url);
        if (url === harnessArtifact.url) return new Response(new Uint8Array(harness));
        throw new Error(`Unexpected fetch during harness-only install: ${url}`);
      },
      onProgress: state => { progressStageB.push({ phase: state.phase, scope: state.scope }); }
    });

    expect(fetchedStageB).toEqual([harnessArtifact.url]);
    expect(progressStageB.some(p => p.scope === "harness-only")).toBe(true);
    await validateInstalledElectronRuntime(manifest, releaseDir);
    await expect(readFile(path.join(releaseDir, PLUGIN_ONLY_DIRECTORY, "lib", "standalone-core.js"), "utf8")).resolves.toBe("standalone-core");
    await expect(readFile(path.join(releaseDir, manifest.artifacts.requiredPlugin.target, "lib", "index.js"), "utf8")).resolves.toBe("plugin-entry");
    await expect(readFile(path.join(releaseDir, manifest.artifacts.harness.entry), "utf8")).resolves.toBe("dsh");

    // Stage B cancellation aborts download cleanly without corrupting the plugin-only release.
    const releaseCancelDir = path.join(root, "release-cancel");
    await installElectronPluginOnly(manifest, releaseCancelDir, {
      downloadsPath: path.join(root, "downloads-cancel"),
      fetcher: async () => new Response(new Uint8Array(plugin))
    });
    const abortController = new AbortController();
    const cancelTask = installElectronHarnessIntoRelease(manifest, releaseCancelDir, path.join(root, "harness-cancel-staging"), {
      downloadsPath: path.join(root, "downloads-cancel"),
      signal: abortController.signal,
      fetcher: async (_input, init) => await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      })
    });
    abortController.abort();
    await expect(cancelTask).rejects.toThrow();
    await validateInstalledElectronPlugin(manifest, releaseCancelDir);
  });

  test("rejects plugin-only artifacts missing standalone bundle, hashes standalone chunks, and recovers from interrupted commit rename", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-installer-hardening-"));
    temporaryDirectories.push(root);
    const metadata = JSON.stringify({
      schemaVersion: 1,
      component: "electron-harness",
      version: "0.1.0-rc.8",
      buildId: "electron-build-2",
      target: { os: "darwin", arch: "arm64" },
      runtime: { kind: "electron", electronVersion: "43.2.0", electronMajor: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0"
    });
    const harness = await archive([
      { name: "harness/runtime-metadata.json", body: metadata },
      { name: "harness/node_modules/@deepseek-ai/dsh/package.json", body: JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.1.0-rc.8" }) },
      { name: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", body: "dsh" },
      { name: "harness/node_modules/pnpm/package.json", body: JSON.stringify({ name: "pnpm", version: "11.19.0" }) },
      { name: "harness/node_modules/pnpm/bin/pnpm.cjs", body: "pnpm" },
      { name: "harness/node_modules/.bin/pnpm", body: "pnpm" },
      { name: "harness/node_modules/.bin/node", body: "node" }
    ]);
    const legacyPluginWithoutStandalone = await archive([
      { name: "package.json", body: JSON.stringify({ name: "@senguoyun/dsh-arkme", version: "3.0.89" }) },
      { name: "cordis.patch.yml", body: "[]" },
      { name: "lib/index.js", body: "plugin-entry" },
      { name: "lib/client.js", body: "client-entry" }
    ]);
    const fullStandalonePlugin = await archive([
      { name: "package.json", body: JSON.stringify({ name: "@senguoyun/dsh-arkme", version: "3.0.89" }) },
      { name: "cordis.patch.yml", body: "[]" },
      { name: "lib/index.js", body: "plugin-entry" },
      { name: "lib/client.js", body: "client-entry" },
      { name: "lib/standalone-core.js", body: "standalone-core-v1" },
      { name: "lib/standalone-shell.js", body: "standalone-shell-v1" },
      { name: "lib/standalone-shell.css", body: "body{}" },
      { name: "lib/standalone-chunks/app-abc.js", body: "chunk-v1" }
    ]);
    const makeManifest = (pluginBytes: Buffer): ElectronRuntimeManifest => ({
      schemaVersion: 1,
      releaseId: "electron-runtime-v1-33333333333333333333333333333333",
      channel: "stable",
      publishedAt: "2026-12-01T00:00:00Z",
      target: { os: "darwin", arch: "arm64" },
      minShellVersion: "0.2.0",
      runtimeApiVersion: 1,
      dataSchemaVersion: 1,
      electron: { major: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0",
      artifacts: {
        harness: { version: "0.1.0-rc.8", versionCode: 1, modulesAbi: 148, entry: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", metadata: "harness/runtime-metadata.json", ...artifact(harness, "https://d.jiwo.cc/harness.tar.zst") },
        requiredPlugin: { version: "3.0.89", versionCode: 1, name: "@senguoyun/dsh-arkme", target: "harness/node_modules/@senguoyun/dsh-arkme", ...artifact(pluginBytes, "https://d.jiwo.cc/plugin.tar.zst") }
      }
    });

    // 1. Plugin missing standalone-core.js / standalone-shell.js is rejected deterministically (Finding #4).
    const missingManifest = makeManifest(legacyPluginWithoutStandalone);
    await expect(installElectronPluginOnly(missingManifest, path.join(root, "missing-standalone"), {
      downloadsPath: path.join(root, "downloads-missing"),
      fetcher: async () => new Response(new Uint8Array(legacyPluginWithoutStandalone))
    })).rejects.toMatchObject({
      name: "RuntimeArtifactValidationError",
      code: "STANDALONE_BUNDLE_MISSING"
    });

    // 2. Plugin receipt hashes standalone chunks; tampering fails validation AND blocks Stage B copy (Finding #2).
    const manifest = makeManifest(fullStandalonePlugin);
    const releaseDir = path.join(root, "release-chunks");
    await installElectronPluginOnly(manifest, releaseDir, {
      downloadsPath: path.join(root, "downloads-chunks"),
      fetcher: async () => new Response(new Uint8Array(fullStandalonePlugin))
    });
    await validateInstalledElectronPlugin(manifest, releaseDir);
    const chunkPath = path.join(releaseDir, PLUGIN_ONLY_DIRECTORY, "lib", "standalone-chunks", "app-abc.js");
    await writeFile(chunkPath, "tampered-chunk");
    await expect(validateInstalledElectronPlugin(manifest, releaseDir)).rejects.toMatchObject({
      code: "INTEGRITY_MISMATCH"
    });
    await expect(installElectronHarnessIntoRelease(manifest, releaseDir, path.join(root, "stage-tampered"), {
      downloadsPath: path.join(root, "downloads-chunks"),
      fetcher: async () => new Response(new Uint8Array(harness))
    })).rejects.toMatchObject({ code: "INTEGRITY_MISMATCH" });

    // Restore valid chunk and simulate interrupted Stage B (partial harness/ dir exists without install-receipt.json).
    await writeFile(chunkPath, "chunk-v1");
    await installElectronHarnessIntoRelease(manifest, releaseDir, path.join(root, "stage-ok"), {
      downloadsPath: path.join(root, "downloads-chunks"),
      fetcher: async () => new Response(new Uint8Array(harness))
    });
    // Simulate crash between rename(harness) and rename(install-receipt.json) by removing receipt and corrupting harness/.
    await rm(path.join(releaseDir, "install-receipt.json"));
    await writeFile(path.join(releaseDir, "harness", "runtime-metadata.json"), "partial-crash");
    await installElectronHarnessIntoRelease(manifest, releaseDir, path.join(root, "stage-recover"), {
      downloadsPath: path.join(root, "downloads-chunks"),
      fetcher: async () => new Response(new Uint8Array(harness))
    });
    await validateInstalledElectronRuntime(manifest, releaseDir);
    await validateInstalledElectronPlugin(manifest, releaseDir);

    // 3. Upgrade compatibility: legacy v3.0.41 install-receipt.json (11 base keys without standalone assets)
    // MUST still pass validation on existing releases, while tampered hashes or truncated receipts still fail.
    const receiptPath = path.join(releaseDir, "install-receipt.json");
    const fullReceiptRaw = await readFile(receiptPath, "utf8");
    const fullReceipt = JSON.parse(fullReceiptRaw) as { schemaVersion: number; releaseId: string; files: Record<string, string> };
    const legacyFiles = Object.fromEntries(
      Object.entries(fullReceipt.files).filter(([key]) => !key.includes("/lib/standalone-"))
    );
    expect(Object.keys(legacyFiles)).toHaveLength(11);
    expect(Object.keys(fullReceipt.files).length).toBeGreaterThan(11);
    await writeFile(receiptPath, `${JSON.stringify({ ...fullReceipt, files: legacyFiles }, null, 2)}\n`);
    await validateInstalledElectronRuntime(manifest, releaseDir);

    // Truncating even one key from the legacy 11-key receipt must still fail with INTEGRITY_RECEIPT_INVALID.
    const truncatedLegacy = { ...legacyFiles };
    delete truncatedLegacy["harness/runtime-metadata.json"];
    await writeFile(receiptPath, `${JSON.stringify({ ...fullReceipt, files: truncatedLegacy }, null, 2)}\n`);
    await expect(validateInstalledElectronRuntime(manifest, releaseDir)).rejects.toMatchObject({
      code: "INTEGRITY_RECEIPT_INVALID"
    });

    // Tampering a covered base file on a legacy receipt must still fail with INTEGRITY_MISMATCH.
    await writeFile(receiptPath, `${JSON.stringify({ ...fullReceipt, files: legacyFiles }, null, 2)}\n`);
    const metadataPath = path.join(releaseDir, "harness", "runtime-metadata.json");
    const originalMetadata = await readFile(metadataPath, "utf8");
    await writeFile(metadataPath, `${originalMetadata}\n`);
    await expect(validateInstalledElectronRuntime(manifest, releaseDir)).rejects.toMatchObject({
      code: "INTEGRITY_MISMATCH"
    });
    await writeFile(metadataPath, originalMetadata);

    // Restoring full receipt still detects standalone chunk tampering inside harness/.
    await writeFile(receiptPath, fullReceiptRaw);
    const harnessChunkPath = path.join(releaseDir, "harness", "node_modules", "@senguoyun", "dsh-arkme", "lib", "standalone-chunks", "app-abc.js");
    await writeFile(harnessChunkPath, "tampered-harness-chunk");
    await expect(validateInstalledElectronRuntime(manifest, releaseDir)).rejects.toMatchObject({
      code: "INTEGRITY_MISMATCH"
    });
  });

  test("ignores OS metadata noise in standalone-chunks and reuses verified local Harness when downloads cache is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-installer-reuse-"));
    temporaryDirectories.push(root);
    const metadata = JSON.stringify({
      schemaVersion: 1,
      component: "electron-harness",
      version: "0.2.1-rc.2",
      buildId: "electron-build-reuse",
      target: { os: "darwin", arch: "arm64" },
      runtime: { kind: "electron", electronVersion: "43.2.0", electronMajor: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0"
    });
    const harness = await archive([
      { name: "harness/runtime-metadata.json", body: metadata },
      { name: "harness/node_modules/@deepseek-ai/dsh/package.json", body: JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.1-rc.2" }) },
      { name: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", body: "dsh-v1" },
      { name: "harness/node_modules/pnpm/package.json", body: JSON.stringify({ name: "pnpm", version: "11.19.0" }) },
      { name: "harness/node_modules/pnpm/bin/pnpm.cjs", body: "pnpm" },
      { name: "harness/node_modules/.bin/pnpm", body: "pnpm" },
      { name: "harness/node_modules/.bin/node", body: "node" }
    ]);
    const pluginV1 = await archive([
      { name: "package.json", body: JSON.stringify({ name: "@senguoyun/dsh-arkme", version: "3.0.99" }) },
      { name: "cordis.patch.yml", body: "[]" },
      { name: "lib/index.js", body: "plugin-v1" },
      { name: "lib/client.js", body: "client-v1" },
      { name: "lib/standalone-core.js", body: "core-v1" },
      { name: "lib/standalone-shell.js", body: "shell-v1" },
      { name: "lib/standalone-chunks/app-v1.js", body: "chunk-v1" }
    ]);
    const pluginV2 = await archive([
      { name: "package.json", body: JSON.stringify({ name: "@senguoyun/dsh-arkme", version: "3.0.101" }) },
      { name: "cordis.patch.yml", body: "[]" },
      { name: "lib/index.js", body: "plugin-v2" },
      { name: "lib/client.js", body: "client-v2" },
      { name: "lib/standalone-core.js", body: "core-v2" },
      { name: "lib/standalone-shell.js", body: "shell-v2" },
      { name: "lib/standalone-chunks/app-v2.js", body: "chunk-v2" }
    ]);
    const harnessArt = artifact(harness, "https://d.jiwo.cc/harness.tar.zst");
    const makeManifest = (releaseId: string, pluginBytes: Buffer, pluginVersion: string, pluginCode: number): ElectronRuntimeManifest => ({
      schemaVersion: 1,
      releaseId,
      channel: "stable",
      publishedAt: "2026-12-04T00:00:00Z",
      target: { os: "darwin", arch: "arm64" },
      minShellVersion: "0.2.0",
      runtimeApiVersion: 1,
      dataSchemaVersion: 1,
      electron: { major: 43, modulesAbi: 148 },
      pnpmVersion: "11.19.0",
      artifacts: {
        harness: {
          version: "0.2.1-rc.2",
          versionCode: 4,
          modulesAbi: 148,
          ...harnessArt,
          entry: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js",
          metadata: "harness/runtime-metadata.json"
        },
        requiredPlugin: {
          version: pluginVersion,
          versionCode: pluginCode,
          ...artifact(pluginBytes, `https://d.jiwo.cc/plugin-${pluginVersion}.tar.zst`),
          name: "@senguoyun/dsh-arkme",
          target: "harness/node_modules/@senguoyun/dsh-arkme"
        }
      }
    });

    const m1 = makeManifest("electron-runtime-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", pluginV1, "3.0.99", 163);
    const m2 = makeManifest("electron-runtime-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", pluginV2, "3.0.101", 165);
    const downloadsPath = path.join(root, "downloads");
    const releaseV1 = path.join(root, "release-v1");
    await installElectronRuntimeRelease(m1, releaseV1, {
      downloadsPath,
      fetcher: async input => {
        const url = String(input);
        return new Response(new Uint8Array(url.includes("harness") ? harness : pluginV1));
      }
    });
    await writeFile(path.join(releaseV1, "release.json"), `${JSON.stringify(m1, null, 2)}\n`);

    // 1. OS metadata files inside standalone-chunks must not trigger false INTEGRITY_RECEIPT_INVALID.
    const chunksDir = path.join(releaseV1, "harness", "node_modules", "@senguoyun", "dsh-arkme", "lib", "standalone-chunks");
    await writeFile(path.join(chunksDir, ".DS_Store"), "finder-meta");
    await writeFile(path.join(chunksDir, "._app-v1.js"), "apple-double");
    await writeFile(path.join(chunksDir, "Thumbs.db"), "win-thumbs");
    await writeFile(path.join(chunksDir, "desktop.ini"), "win-desktop");
    await validateInstalledElectronRuntime(m1, releaseV1);

    // 2. Delete harness archive from downloads/ (simulating disk cleaner) and install plugin v2 reusing local Harness.
    await rm(path.join(downloadsPath, `${harnessArt.sha256}.tar.zst`));
    const fetchedUrls: string[] = [];
    const progressEvents: Array<{ phase: string; harnessPercent: number; pluginPercent: number }> = [];
    const releaseV2 = path.join(root, "release-v2");
    await installElectronRuntimeRelease(m2, releaseV2, {
      downloadsPath,
      reuseHarnessFromReleasePath: releaseV1,
      onProgress: p => progressEvents.push({ phase: p.phase, harnessPercent: p.harnessPercent, pluginPercent: p.pluginPercent }),
      fetcher: async input => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("harness")) throw new Error("Harness archive should have been reused from releaseV1!");
        return new Response(new Uint8Array(pluginV2));
      }
    });
    expect(fetchedUrls).toEqual(["https://d.jiwo.cc/plugin-3.0.101.tar.zst"]);
    expect(progressEvents.some(e => e.phase === "download" && e.harnessPercent === 100)).toBe(true);
    await validateInstalledElectronRuntime(m2, releaseV2);
    expect(await readFile(path.join(releaseV2, "harness", "node_modules", "@senguoyun", "dsh-arkme", "lib", "index.js"), "utf8")).toBe("plugin-v2");
    await expect(readFile(path.join(releaseV2, "harness", "node_modules", "@senguoyun", "dsh-arkme", "lib", "standalone-chunks", "app-v1.js"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    // 3. If source release Harness is tampered, reuse rejects it and falls back cleanly to downloading Harness.
    await writeFile(path.join(releaseV1, "harness", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"), "tampered-dsh");
    const fallbackUrls: string[] = [];
    const releaseV2Fallback = path.join(root, "release-v2-fallback");
    await installElectronRuntimeRelease(m2, releaseV2Fallback, {
      downloadsPath,
      reuseHarnessFromReleasePath: releaseV1,
      fetcher: async input => {
        const url = String(input);
        fallbackUrls.push(url);
        return new Response(new Uint8Array(url.includes("harness") ? harness : pluginV2));
      }
    });
    expect(fallbackUrls).toContain("https://d.jiwo.cc/harness.tar.zst");
    await validateInstalledElectronRuntime(m2, releaseV2Fallback);
  });
});
