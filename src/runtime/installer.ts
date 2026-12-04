// PARITY_SPEC: docs/feature-parity/on-demand-harness-install.md
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, cp, lstat, mkdir, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractTarZstd } from "./archive.js";
import { downloadRuntimeArtifact, isCachedRuntimeArtifact } from "./download.js";
import { RuntimeArtifactValidationError } from "./errors.js";
import type { ElectronRuntimeManifest } from "./manifest.js";
import type { RuntimeInstallProgress } from "./manager.js";

export const PLUGIN_ONLY_DIRECTORY = "plugin";
export const PLUGIN_ONLY_RECEIPT_FILE = "plugin-install-receipt.json";
export const FULL_RUNTIME_RECEIPT_FILE = "install-receipt.json";

interface InstallElectronRuntimeOptions {
  downloadsPath: string;
  fetcher: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (progress: RuntimeInstallProgress) => void;
  reuseHarnessFromReleasePath?: string;
}

const DISK_SAFETY_RESERVE = 512 * 1024 * 1024;
const IGNORED_OS_METADATA_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
const RESERVED_RUNTIME_FILES = [
  "runtime-environment.json",
  "release.json",
  FULL_RUNTIME_RECEIPT_FILE,
  PLUGIN_ONLY_RECEIPT_FILE
] as const;

export async function installElectronRuntimeRelease(
  manifest: ElectronRuntimeManifest,
  stagingPath: string,
  options: InstallElectronRuntimeOptions
): Promise<void> {
  await Promise.all([
    mkdir(stagingPath, { recursive: true }),
    mkdir(options.downloadsPath, { recursive: true })
  ]);
  await ensureDiskCapacity(stagingPath, manifest);
  const progress = { harnessPercent: 0, pluginPercent: 0 };
  const notify = (phase: RuntimeInstallProgress["phase"]) => options.onProgress?.({
    kind: "runtime-installing",
    phase,
    harnessPercent: progress.harnessPercent,
    pluginPercent: progress.pluginPercent
  });
  notify("download");
  const harnessDownload = path.join(options.downloadsPath, `${manifest.artifacts.harness.sha256}.tar.zst`);
  const pluginDownload = path.join(options.downloadsPath, `${manifest.artifacts.requiredPlugin.sha256}.tar.zst`);
  const harnessArchiveCached = await isCachedRuntimeArtifact(harnessDownload, manifest.artifacts.harness);
  const reusableHarness = !harnessArchiveCached && options.reuseHarnessFromReleasePath !== undefined
    ? await resolveVerifiedReusableHarness(options.reuseHarnessFromReleasePath, manifest)
    : undefined;
  const downloads = new AbortController();
  let downloadFailure: unknown;
  const downloadTasks: Array<Promise<unknown>> = [
    downloadRuntimeArtifact({
      artifact: manifest.artifacts.requiredPlugin,
      destination: pluginDownload,
      fetcher: options.fetcher,
      signal: downloads.signal,
      retryDelaysMs: [0],
      onProgress: percent => {
        progress.pluginPercent = percent;
        notify("download");
      }
    })
  ];
  if (reusableHarness !== undefined) {
    progress.harnessPercent = 100;
    notify("download");
  } else {
    downloadTasks.unshift(downloadRuntimeArtifact({
      artifact: manifest.artifacts.harness,
      destination: harnessDownload,
      fetcher: options.fetcher,
      signal: downloads.signal,
      retryDelaysMs: [0],
      onProgress: percent => {
        progress.harnessPercent = percent;
        notify("download");
      }
    }));
  }
  const results = await Promise.allSettled(downloadTasks.map(async task => {
    try { return await task; }
    catch (error) {
      if (downloadFailure === undefined) downloadFailure = error;
      downloads.abort();
      throw error;
    }
  }));
  if (results.some(result => result.status === "rejected")) throw downloadFailure;
  notify("verify");

  let reusedLocalHarness = false;
  if (reusableHarness !== undefined) {
    try {
      await copyVerifiedLocalHarness(reusableHarness, manifest, stagingPath);
      reusedLocalHarness = true;
    } catch {
      // Fall back to downloading the pristine Harness archive if local reuse fails
      // (for example, due to a transient antivirus/file lock on Windows).
      await rm(path.join(stagingPath, "harness"), { recursive: true, force: true }).catch(() => undefined);
      progress.harnessPercent = 0;
      notify("download");
      await downloadRuntimeArtifact({
        artifact: manifest.artifacts.harness,
        destination: harnessDownload,
        fetcher: options.fetcher,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        retryDelaysMs: [0],
        onProgress: percent => {
          progress.harnessPercent = percent;
          notify("download");
        }
      });
      notify("verify");
    }
  }
  if (!reusedLocalHarness) {
    await extractTarZstd(harnessDownload, stagingPath, {
      maxEntries: 500_000,
      maxUnpackedBytes: manifest.artifacts.harness.unpackedSize
    });
  }
  const pluginTarget = path.join(stagingPath, ...manifest.artifacts.requiredPlugin.target.split("/"));
  if (await exists(pluginTarget)) {
    throw new RuntimeArtifactValidationError("HARNESS_CONTAINS_PLUGIN", "Electron Harness artifact must not contain the Arkme plugin package", "install");
  }
  await mkdir(pluginTarget, { recursive: true });
  await extractTarZstd(pluginDownload, pluginTarget, {
    maxEntries: 500_000,
    maxUnpackedBytes: manifest.artifacts.requiredPlugin.unpackedSize
  });
  for (const reserved of RESERVED_RUNTIME_FILES) {
    if (await exists(path.join(stagingPath, reserved))) {
      throw new RuntimeArtifactValidationError(
        "RESERVED_RUNTIME_FILE",
        `Electron runtime artifact must not contain reserved file ${reserved}`,
        "install"
      );
    }
  }
  notify("install");
  await validateInstalledRuntimeLayout(manifest, stagingPath);
  await writeIntegrityReceipt(manifest, stagingPath);
  progress.harnessPercent = 100;
  progress.pluginPercent = 100;
  notify("install");
}

/**
 * First-install stage A: download, extract and verify only the self-contained
 * Arkme plugin artifact into `stagingPath/plugin` without downloading Harness.
 */
export async function installElectronPluginOnly(
  manifest: ElectronRuntimeManifest,
  stagingPath: string,
  options: InstallElectronRuntimeOptions
): Promise<void> {
  await Promise.all([
    mkdir(stagingPath, { recursive: true }),
    mkdir(options.downloadsPath, { recursive: true })
  ]);
  await ensurePluginDiskCapacity(stagingPath, manifest);
  const progress = { pluginPercent: 0 };
  const notify = (phase: RuntimeInstallProgress["phase"]) => options.onProgress?.({
    kind: "runtime-installing",
    scope: "plugin-only",
    phase,
    harnessPercent: 0,
    pluginPercent: progress.pluginPercent
  });
  notify("download");
  const pluginDownload = path.join(options.downloadsPath, `${manifest.artifacts.requiredPlugin.sha256}.tar.zst`);
  await downloadRuntimeArtifact({
    artifact: manifest.artifacts.requiredPlugin,
    destination: pluginDownload,
    fetcher: options.fetcher,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    retryDelaysMs: [0],
    onProgress: percent => {
      progress.pluginPercent = percent;
      notify("download");
    }
  });
  options.signal?.throwIfAborted();
  notify("verify");

  const pluginTarget = path.join(stagingPath, PLUGIN_ONLY_DIRECTORY);
  await mkdir(pluginTarget, { recursive: true });
  await extractTarZstd(pluginDownload, pluginTarget, {
    maxEntries: 500_000,
    maxUnpackedBytes: manifest.artifacts.requiredPlugin.unpackedSize
  });
  for (const reserved of RESERVED_RUNTIME_FILES) {
    if (await exists(path.join(stagingPath, reserved))) {
      throw new RuntimeArtifactValidationError(
        "RESERVED_RUNTIME_FILE",
        `Electron runtime artifact must not contain reserved file ${reserved}`,
        "install"
      );
    }
  }
  notify("install");
  await validateInstalledPluginLayout(manifest, pluginTarget);
  await writePluginIntegrityReceipt(manifest, stagingPath);
  progress.pluginPercent = 100;
  notify("install");
}

/**
 * On-demand stage B: download and extract the DeepSeek Harness runtime into
 * an existing verified plugin-only release directory without disturbing the
 * running `releasePath/plugin` tree (critical for Windows file-locking safety).
 */
export async function installElectronHarnessIntoRelease(
  manifest: ElectronRuntimeManifest,
  releasePath: string,
  stagingPath: string,
  options: InstallElectronRuntimeOptions
): Promise<void> {
  await Promise.all([
    mkdir(stagingPath, { recursive: true }),
    mkdir(options.downloadsPath, { recursive: true })
  ]);
  await ensureHarnessSupplementDiskCapacity(releasePath, manifest);
  const progress = { harnessPercent: 0 };
  const notify = (phase: RuntimeInstallProgress["phase"]) => options.onProgress?.({
    kind: "runtime-installing",
    scope: "harness-only",
    phase,
    harnessPercent: progress.harnessPercent,
    pluginPercent: 100
  });
  notify("download");
  const harnessDownload = path.join(options.downloadsPath, `${manifest.artifacts.harness.sha256}.tar.zst`);
  await downloadRuntimeArtifact({
    artifact: manifest.artifacts.harness,
    destination: harnessDownload,
    fetcher: options.fetcher,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    retryDelaysMs: [0],
    onProgress: percent => {
      progress.harnessPercent = percent;
      notify("download");
    }
  });
  options.signal?.throwIfAborted();
  notify("verify");

  await extractTarZstd(harnessDownload, stagingPath, {
    maxEntries: 500_000,
    maxUnpackedBytes: manifest.artifacts.harness.unpackedSize
  });
  options.signal?.throwIfAborted();
  const pluginTarget = path.join(stagingPath, ...manifest.artifacts.requiredPlugin.target.split("/"));
  if (await exists(pluginTarget)) {
    throw new RuntimeArtifactValidationError(
      "HARNESS_CONTAINS_PLUGIN",
      "Electron Harness artifact must not contain the Arkme plugin package",
      "install"
    );
  }
  for (const reserved of RESERVED_RUNTIME_FILES) {
    if (await exists(path.join(stagingPath, reserved))) {
      throw new RuntimeArtifactValidationError(
        "RESERVED_RUNTIME_FILE",
        `Electron runtime artifact must not contain reserved file ${reserved}`,
        "install"
      );
    }
  }
  notify("install");
  const existingPluginDir = path.join(releasePath, PLUGIN_ONLY_DIRECTORY);
  await mkdir(path.dirname(pluginTarget), { recursive: true });
  if (await exists(existingPluginDir)) {
    if (await hasPluginOnlyReceipt(releasePath)) {
      await validateInstalledElectronPlugin(manifest, releasePath);
    }
    await cp(existingPluginDir, pluginTarget, { recursive: true });
  } else {
    const pluginDownload = path.join(options.downloadsPath, `${manifest.artifacts.requiredPlugin.sha256}.tar.zst`);
    await downloadRuntimeArtifact({
      artifact: manifest.artifacts.requiredPlugin,
      destination: pluginDownload,
      fetcher: options.fetcher,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      retryDelaysMs: [0]
    });
    await mkdir(pluginTarget, { recursive: true });
    await extractTarZstd(pluginDownload, pluginTarget, {
      maxEntries: 500_000,
      maxUnpackedBytes: manifest.artifacts.requiredPlugin.unpackedSize
    });
  }
  await validateInstalledRuntimeLayout(manifest, stagingPath);
  await writeIntegrityReceipt(manifest, stagingPath);
  options.signal?.throwIfAborted();

  // Commit point: once we pass the final abort check above, perform the local
  // directory + receipt promotion atomically without aborting mid-commit.
  const targetHarnessDir = path.join(releasePath, "harness");
  const targetReceiptPath = path.join(releasePath, FULL_RUNTIME_RECEIPT_FILE);
  let alreadyCommitted = false;
  if (await exists(targetReceiptPath)) {
    try {
      await validateInstalledElectronRuntime(manifest, releasePath);
      alreadyCommitted = true;
    } catch {
      await rm(targetReceiptPath, { force: true });
    }
  }
  if (!alreadyCommitted) {
    await rm(targetHarnessDir, { recursive: true, force: true });
    await rename(path.join(stagingPath, "harness"), targetHarnessDir);
    await rename(path.join(stagingPath, FULL_RUNTIME_RECEIPT_FILE), targetReceiptPath);
  }
  progress.harnessPercent = 100;
  notify("install");
}

export async function hasFullElectronRuntimeReceipt(releasePath: string): Promise<boolean> {
  return await exists(path.join(releasePath, FULL_RUNTIME_RECEIPT_FILE));
}

export async function hasPluginOnlyReceipt(releasePath: string): Promise<boolean> {
  return await exists(path.join(releasePath, PLUGIN_ONLY_RECEIPT_FILE));
}

export async function validateInstalledElectronPlugin(
  manifest: ElectronRuntimeManifest,
  releasePath: string
): Promise<void> {
  const pluginPath = path.join(releasePath, PLUGIN_ONLY_DIRECTORY);
  await validateInstalledPluginLayout(manifest, pluginPath);
  await verifyPluginIntegrityReceipt(manifest, releasePath);
}

export async function validateInstalledElectronRuntime(
  manifest: ElectronRuntimeManifest,
  stagingPath: string
): Promise<void> {
  await validateInstalledRuntimeLayout(manifest, stagingPath);
  await verifyIntegrityReceipt(manifest, stagingPath);
}

async function validateInstalledRuntimeLayout(
  manifest: ElectronRuntimeManifest,
  stagingPath: string
): Promise<void> {
  if (await exists(path.join(stagingPath, "node"))) {
    throw new RuntimeArtifactValidationError("STANDALONE_NODE_FORBIDDEN", "Electron Harness artifact must not contain a standalone Node runtime");
  }
  const metadata = await readJson(path.join(stagingPath, manifest.artifacts.harness.metadata));
  const target = objectValue(metadata.target);
  const runtime = objectValue(metadata.runtime);
  if (
    metadata.schemaVersion !== 1
    || metadata.component !== "electron-harness"
    || metadata.version !== manifest.artifacts.harness.version
    || typeof metadata.buildId !== "string"
    || !/^[A-Za-z0-9._-]{1,128}$/.test(metadata.buildId)
    || target.os !== manifest.target.os
    || target.arch !== manifest.target.arch
    || (manifest.target.os === "linux" ? target.libc !== "glibc" : target.libc !== undefined)
    || runtime.kind !== "electron"
    || runtime.electronVersion !== "43.2.0"
    || runtime.electronMajor !== 43
    || runtime.modulesAbi !== 148
    || metadata.pnpmVersion !== manifest.pnpmVersion
  ) {
    throw new RuntimeArtifactValidationError("RUNTIME_METADATA_INCOMPATIBLE", "Installed Electron Harness runtime metadata is incompatible");
  }
  const dsh = await readJson(path.join(stagingPath, "harness", "node_modules", "@deepseek-ai", "dsh", "package.json"));
  const pnpm = await readJson(path.join(stagingPath, "harness", "node_modules", "pnpm", "package.json"));
  const pluginPath = path.join(stagingPath, ...manifest.artifacts.requiredPlugin.target.split("/"));
  const plugin = await readJson(path.join(pluginPath, "package.json"));
  if (dsh.name !== "@deepseek-ai/dsh" || dsh.version !== manifest.artifacts.harness.version) {
    throw new RuntimeArtifactValidationError("HARNESS_IDENTITY_INVALID", "Installed Electron Harness package identity is invalid");
  }
  if (pnpm.name !== "pnpm" || pnpm.version !== manifest.pnpmVersion) {
    throw new RuntimeArtifactValidationError("PNPM_IDENTITY_INVALID", "Installed Electron Harness pnpm identity is invalid");
  }
  if (plugin.name !== "@senguoyun/dsh-arkme" || plugin.version !== manifest.artifacts.requiredPlugin.version) {
    throw new RuntimeArtifactValidationError("PLUGIN_IDENTITY_MISMATCH", "Installed Arkme plugin identity is invalid");
  }
  const binName = manifest.target.os === "windows" ? "pnpm.cmd" : "pnpm";
  const nodeShim = manifest.target.os === "windows" ? "node.cmd" : "node";
  try {
    await Promise.all([
      access(path.join(stagingPath, manifest.artifacts.harness.entry)),
      access(path.join(stagingPath, "harness", "node_modules", ".bin", binName)),
      access(path.join(stagingPath, "harness", "node_modules", ".bin", nodeShim)),
      access(path.join(stagingPath, "harness", "node_modules", "pnpm", "bin", "pnpm.cjs")),
      access(path.join(pluginPath, "cordis.patch.yml")),
      access(path.join(pluginPath, "lib", "index.js")),
      access(path.join(pluginPath, "lib", "client.js"))
    ]);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    throw new RuntimeArtifactValidationError(
      "REQUIRED_FILE_MISSING",
      "Electron runtime installation is missing a required file",
      "verify",
      { cause: error }
    );
  }
}

async function writeIntegrityReceipt(manifest: ElectronRuntimeManifest, root: string): Promise<void> {
  const files: Record<string, string> = {};
  for (const relativePath of await fullIntegrityPaths(manifest, root)) {
    files[relativePath] = await sha256File(path.join(root, ...relativePath.split("/")));
  }
  await writeFile(path.join(root, "install-receipt.json"), `${JSON.stringify({
    schemaVersion: 1,
    releaseId: manifest.releaseId,
    files
  }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

async function verifyIntegrityReceipt(manifest: ElectronRuntimeManifest, root: string): Promise<void> {
  const receipt = await readJson(path.join(root, "install-receipt.json"));
  const files = objectValue(receipt.files);
  const legacyPaths = integrityPaths(manifest);
  const fullPaths = await fullIntegrityPaths(manifest, root);
  const actualKeys = Object.keys(files).sort().join("\n");
  const matchesFull = actualKeys === [...fullPaths].sort().join("\n");
  // Pre-3.0.42 clients wrote schemaVersion 1 install-receipt.json with only the 11 base
  // integrityPaths (before standalone-core/shell/chunks were included). Accept that exact
  // legacy key set so existing installations upgrade seamlessly without false corruption errors.
  const matchesLegacy = actualKeys === [...legacyPaths].sort().join("\n");
  if (
    receipt.schemaVersion !== 1
    || receipt.releaseId !== manifest.releaseId
    || (!matchesFull && !matchesLegacy)
  ) {
    throw new RuntimeArtifactValidationError("INTEGRITY_RECEIPT_INVALID", "Electron runtime installation integrity receipt is invalid");
  }
  const verifiedPaths = matchesFull ? fullPaths : legacyPaths;
  for (const relativePath of verifiedPaths) {
    const expected = files[relativePath];
    let actual: string;
    try {
      actual = await sha256File(path.join(root, ...relativePath.split("/")));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      throw new RuntimeArtifactValidationError(
        "REQUIRED_FILE_MISSING",
        `Electron runtime installation is missing required file ${relativePath}`,
        "verify",
        { cause: error }
      );
    }
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) || actual !== expected) {
      throw new RuntimeArtifactValidationError("INTEGRITY_MISMATCH", `Electron runtime installation integrity mismatch: ${relativePath}`);
    }
  }
}

function harnessIntegrityPaths(manifest: ElectronRuntimeManifest): string[] {
  const binName = manifest.target.os === "windows" ? "pnpm.cmd" : "pnpm";
  const nodeShim = manifest.target.os === "windows" ? "node.cmd" : "node";
  return [
    manifest.artifacts.harness.metadata,
    manifest.artifacts.harness.entry,
    "harness/node_modules/@deepseek-ai/dsh/package.json",
    "harness/node_modules/pnpm/package.json",
    "harness/node_modules/pnpm/bin/pnpm.cjs",
    `harness/node_modules/.bin/${binName}`,
    `harness/node_modules/.bin/${nodeShim}`
  ];
}

function integrityPaths(manifest: ElectronRuntimeManifest): string[] {
  const pluginTarget = manifest.artifacts.requiredPlugin.target;
  return [
    ...harnessIntegrityPaths(manifest),
    `${pluginTarget}/package.json`,
    `${pluginTarget}/cordis.patch.yml`,
    `${pluginTarget}/lib/index.js`,
    `${pluginTarget}/lib/client.js`
  ];
}

interface VerifiedReusableHarness {
  readonly sourceReleasePath: string;
  readonly expectedHarnessHashes: Record<string, string>;
}

async function resolveVerifiedReusableHarness(
  sourceReleasePath: string,
  targetManifest: ElectronRuntimeManifest
): Promise<VerifiedReusableHarness | undefined> {
  try {
    const sourceManifest = await readJson(path.join(sourceReleasePath, "release.json"));
    const sourceTarget = objectValue(sourceManifest.target);
    const sourceArtifacts = objectValue(sourceManifest.artifacts);
    const sourceHarness = objectValue(sourceArtifacts.harness);
    if (
      typeof sourceManifest.releaseId !== "string"
      || sourceTarget.os !== targetManifest.target.os
      || sourceTarget.arch !== targetManifest.target.arch
      || sourceManifest.pnpmVersion !== targetManifest.pnpmVersion
      || sourceHarness.sha256 !== targetManifest.artifacts.harness.sha256
      || sourceHarness.versionCode !== targetManifest.artifacts.harness.versionCode
      || sourceHarness.version !== targetManifest.artifacts.harness.version
      || sourceHarness.entry !== targetManifest.artifacts.harness.entry
      || sourceHarness.metadata !== targetManifest.artifacts.harness.metadata
    ) {
      return undefined;
    }
    const receipt = await readJson(path.join(sourceReleasePath, FULL_RUNTIME_RECEIPT_FILE));
    const files = objectValue(receipt.files);
    if (receipt.schemaVersion !== 1 || receipt.releaseId !== sourceManifest.releaseId) {
      return undefined;
    }
    const expectedHarnessHashes: Record<string, string> = {};
    for (const relativePath of harnessIntegrityPaths(targetManifest)) {
      const expected = files[relativePath];
      if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
        return undefined;
      }
      const actual = await sha256File(path.join(sourceReleasePath, ...relativePath.split("/")));
      if (actual !== expected) return undefined;
      expectedHarnessHashes[relativePath] = expected;
    }
    return { sourceReleasePath, expectedHarnessHashes };
  } catch {
    return undefined;
  }
}

async function copyVerifiedLocalHarness(
  reusable: VerifiedReusableHarness,
  manifest: ElectronRuntimeManifest,
  stagingPath: string
): Promise<void> {
  const sourceHarnessDir = path.resolve(reusable.sourceReleasePath, "harness");
  const excludedPluginDir = path.resolve(
    reusable.sourceReleasePath,
    ...manifest.artifacts.requiredPlugin.target.split("/")
  );
  const normalizeForCompare = (value: string) => (
    process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value)
  );
  const excludedNormalized = normalizeForCompare(excludedPluginDir);
  const excludedPrefix = `${excludedNormalized}${path.sep}`;
  await cp(sourceHarnessDir, path.join(stagingPath, "harness"), {
    recursive: true,
    filter: async src => {
      const normalized = normalizeForCompare(src);
      if (normalized === excludedNormalized || normalized.startsWith(excludedPrefix)) {
        return false;
      }
      if (isIgnoredOsMetadataName(path.basename(src))) {
        return false;
      }
      const info = await lstat(src);
      if (info.isSymbolicLink()) return false;
      return true;
    }
  });
  for (const [relativePath, expected] of Object.entries(reusable.expectedHarnessHashes)) {
    const actual = await sha256File(path.join(stagingPath, ...relativePath.split("/")));
    if (actual !== expected) {
      throw new RuntimeArtifactValidationError(
        "INTEGRITY_MISMATCH",
        `Reused Electron Harness integrity mismatch: ${relativePath}`
      );
    }
  }
}

function isIgnoredOsMetadataName(name: string): boolean {
  return IGNORED_OS_METADATA_FILES.has(name.toLowerCase()) || name.startsWith("._");
}

async function fullIntegrityPaths(manifest: ElectronRuntimeManifest, root: string): Promise<string[]> {
  const base = integrityPaths(manifest);
  const pluginTarget = manifest.artifacts.requiredPlugin.target;
  const extras = await standaloneAssetIntegrityPaths(root, pluginTarget, false);
  return [...base, ...extras];
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function validateInstalledPluginLayout(
  manifest: ElectronRuntimeManifest,
  pluginPath: string
): Promise<void> {
  const plugin = await readJson(path.join(pluginPath, "package.json"));
  if (plugin.name !== "@senguoyun/dsh-arkme" || plugin.version !== manifest.artifacts.requiredPlugin.version) {
    throw new RuntimeArtifactValidationError("PLUGIN_IDENTITY_MISMATCH", "Installed Arkme plugin identity is invalid");
  }
  try {
    await Promise.all([
      access(path.join(pluginPath, "cordis.patch.yml")),
      access(path.join(pluginPath, "lib", "index.js")),
      access(path.join(pluginPath, "lib", "client.js"))
    ]);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    throw new RuntimeArtifactValidationError(
      "REQUIRED_FILE_MISSING",
      "Electron runtime plugin installation is missing a required file",
      "verify",
      { cause: error }
    );
  }
  try {
    await Promise.all([
      access(path.join(pluginPath, "lib", "standalone-core.js")),
      access(path.join(pluginPath, "lib", "standalone-shell.js"))
    ]);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    throw new RuntimeArtifactValidationError(
      "STANDALONE_BUNDLE_MISSING",
      "Electron runtime plugin installation is missing required standalone core/shell entries",
      "verify",
      { cause: error }
    );
  }
}

async function writePluginIntegrityReceipt(manifest: ElectronRuntimeManifest, root: string): Promise<void> {
  const candidates = await pluginIntegrityPaths(root);
  const files: Record<string, string> = {};
  for (const relativePath of candidates) {
    files[relativePath] = await sha256File(path.join(root, ...relativePath.split("/")));
  }
  await writeFile(path.join(root, PLUGIN_ONLY_RECEIPT_FILE), `${JSON.stringify({
    schemaVersion: 1,
    releaseId: manifest.releaseId,
    pluginDir: PLUGIN_ONLY_DIRECTORY,
    files
  }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

async function verifyPluginIntegrityReceipt(manifest: ElectronRuntimeManifest, root: string): Promise<void> {
  const receipt = await readJson(path.join(root, PLUGIN_ONLY_RECEIPT_FILE));
  const files = objectValue(receipt.files);
  const expectedPaths = await pluginIntegrityPaths(root);
  if (
    receipt.schemaVersion !== 1
    || receipt.releaseId !== manifest.releaseId
    || receipt.pluginDir !== PLUGIN_ONLY_DIRECTORY
    || Object.keys(files).sort().join("\n") !== [...expectedPaths].sort().join("\n")
  ) {
    throw new RuntimeArtifactValidationError(
      "INTEGRITY_RECEIPT_INVALID",
      "Electron runtime plugin integrity receipt is invalid"
    );
  }
  for (const relativePath of expectedPaths) {
    const expected = files[relativePath];
    let actual: string;
    try {
      actual = await sha256File(path.join(root, ...relativePath.split("/")));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      throw new RuntimeArtifactValidationError(
        "REQUIRED_FILE_MISSING",
        `Electron runtime plugin installation is missing required file ${relativePath}`,
        "verify",
        { cause: error }
      );
    }
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) || actual !== expected) {
      throw new RuntimeArtifactValidationError(
        "INTEGRITY_MISMATCH",
        `Electron runtime plugin installation integrity mismatch: ${relativePath}`
      );
    }
  }
}

async function pluginIntegrityPaths(root: string): Promise<string[]> {
  const required = [
    `${PLUGIN_ONLY_DIRECTORY}/package.json`,
    `${PLUGIN_ONLY_DIRECTORY}/cordis.patch.yml`,
    `${PLUGIN_ONLY_DIRECTORY}/lib/index.js`,
    `${PLUGIN_ONLY_DIRECTORY}/lib/client.js`
  ];
  const standaloneAssets = await standaloneAssetIntegrityPaths(root, PLUGIN_ONLY_DIRECTORY, true);
  return [...required, ...standaloneAssets];
}

async function standaloneAssetIntegrityPaths(
  root: string,
  pluginPrefix: string,
  requireStandaloneEntries: boolean
): Promise<string[]> {
  const paths: string[] = [];
  const entries = [
    `${pluginPrefix}/lib/standalone-core.js`,
    `${pluginPrefix}/lib/standalone-shell.js`
  ];
  for (const relativePath of entries) {
    if (requireStandaloneEntries || await exists(path.join(root, ...relativePath.split("/")))) {
      paths.push(relativePath);
    }
  }
  const optionalCss = `${pluginPrefix}/lib/standalone-shell.css`;
  if (await exists(path.join(root, ...optionalCss.split("/")))) {
    paths.push(optionalCss);
  }
  const chunksRelative = `${pluginPrefix}/lib/standalone-chunks`;
  const chunksAbsolute = path.join(root, ...chunksRelative.split("/"));
  const chunkFiles = await collectRelativeFilesSorted(chunksAbsolute, chunksRelative);
  paths.push(...chunkFiles);
  return paths;
}

async function collectRelativeFilesSorted(directory: string, relativePrefix: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
  const results: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (isIgnoredOsMetadataName(entry.name)) continue;
    const childRelative = `${relativePrefix}/${entry.name}`;
    const childAbsolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...await collectRelativeFilesSorted(childAbsolute, childRelative));
    } else if (entry.isFile()) {
      results.push(childRelative);
    }
  }
  return results;
}

async function ensurePluginDiskCapacity(root: string, manifest: ElectronRuntimeManifest): Promise<void> {
  const required = manifest.artifacts.requiredPlugin.size
    + manifest.artifacts.requiredPlugin.unpackedSize
    + DISK_SAFETY_RESERVE;
  const disk = await statfs(root);
  const available = disk.bavail * disk.bsize;
  if (available < required) {
    throw new Error(`Insufficient disk space for Arkme plugin runtime: need ${required} bytes`);
  }
}

async function ensureHarnessSupplementDiskCapacity(root: string, manifest: ElectronRuntimeManifest): Promise<void> {
  const required = manifest.artifacts.harness.size
    + manifest.artifacts.harness.unpackedSize
    + manifest.artifacts.requiredPlugin.unpackedSize
    + DISK_SAFETY_RESERVE;
  const disk = await statfs(root);
  const available = disk.bavail * disk.bsize;
  if (available < required) {
    throw new Error(`Insufficient disk space for DeepSeek Harness runtime: need ${required} bytes`);
  }
}

async function ensureDiskCapacity(root: string, manifest: ElectronRuntimeManifest): Promise<void> {
  const required = manifest.artifacts.harness.size
    + manifest.artifacts.harness.unpackedSize
    + manifest.artifacts.requiredPlugin.size
    + manifest.artifacts.requiredPlugin.unpackedSize
    + DISK_SAFETY_RESERVE;
  const disk = await statfs(root);
  const available = disk.bavail * disk.bsize;
  if (available < required) {
    throw new Error(`Insufficient disk space for Electron runtime: need ${required} bytes`);
  }
}

async function readJson(filePath: string): Promise<Record<string, unknown>> {
  try {
    return objectValue(JSON.parse(await readFile(filePath, "utf8")) as unknown);
  } catch (error) {
    if (isMissingFile(error)) {
      throw new RuntimeArtifactValidationError(
        "REQUIRED_FILE_MISSING",
        `Electron runtime JSON is missing: ${path.basename(filePath)}`,
        "verify",
        { cause: error }
      );
    }
    if (!(error instanceof SyntaxError)) throw error;
    throw new RuntimeArtifactValidationError(
      "RUNTIME_JSON_INVALID",
      `Electron runtime JSON is invalid: ${path.basename(filePath)}`,
      "verify",
      { cause: error }
    );
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}
