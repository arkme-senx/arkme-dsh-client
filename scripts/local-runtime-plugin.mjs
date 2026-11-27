import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import semver from "semver";

const PACKAGE_NAME = "@senguoyun/dsh-arkme";
const PROVENANCE_FILE_NAME = "PLUGIN_PROVENANCE.json";
const PROVENANCE_TEMP_PREFIX = `.${PROVENANCE_FILE_NAME}.`;

export function assertRuntimePluginReady(manifest, harnessVersion) {
  if (manifest?.arkme?.desktopHarnessReady?.version !== 1) {
    throw new Error("Runtime plugin lacks arkme.desktopHarnessReady.version=1; use a compatible ARKME_RUNTIME_LOCAL_PLUGIN_DIR checkout");
  }
  if (harnessVersion !== undefined) {
    const requirements = typeof manifest.engines?.dsh === "string"
      ? { "engines.dsh": manifest.engines.dsh }
      : Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).filter(([name]) =>
        name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-")));
    const unmet = Object.entries(requirements).filter(([, range]) =>
      typeof range !== "string" || !semver.satisfies(harnessVersion, range, { includePrerelease: true }));
    if (unmet.length > 0) {
      throw new Error(`Runtime plugin ${manifest.name}@${manifest.version} does not declare compatibility with Harness ${harnessVersion}: ${unmet.map(([name]) => name).join(", ")}`);
    }
  }
}

async function treeDigest(root, relative = "", hash = createHash("sha256")) {
  for (const name of (await readdir(path.join(root, relative))).sort()) {
    const child = path.join(relative, name);
    const info = await lstat(path.join(root, child));
    if (info.isSymbolicLink()) throw new Error(`Local runtime plugin must not contain symlinks: ${child}`);
    if (info.isDirectory()) await treeDigest(root, child, hash);
    else if (info.isFile()) {
      const bytes = await readFile(path.join(root, child));
      hash.update(JSON.stringify([child.split(path.sep).join("/"), info.mode & 0o777, bytes.length]));
      hash.update(bytes);
    } else throw new Error(`Local runtime plugin must contain ordinary files: ${child}`);
  }
  return hash;
}

export async function stageLocalRuntimePlugin({ localPluginDir, pluginDir }) {
  const localRoot = path.resolve(localPluginDir);
  if (localRoot === path.resolve(pluginDir)) throw new Error("Local plugin source must differ from staging destination");
  const manifest = JSON.parse(await readFile(path.join(localRoot, "package.json"), "utf8"));
  assertRuntimePluginReady(manifest);
  if (manifest.name !== PACKAGE_NAME) throw new Error("Local runtime plugin has the wrong package name");
  // Copy only the package's declared publication roots; never node_modules or
  // the Git checkout. Preserve the actual package version and built bytes.
  const roots = new Set(["package.json", ...(manifest.files ?? []).map(file => file.split("/")[0])]);
  for (const root of roots) {
    if (!/^[A-Za-z0-9_.-]+$/.test(root) || root === "." || root === ".." || root === "node_modules" || root.startsWith(".git")) {
      throw new Error(`Unsupported local plugin publication root: ${root}`);
    }
  }
  await rm(pluginDir, { recursive: true, force: true });
  await mkdir(pluginDir, { recursive: true });
  for (const root of roots) await cp(path.join(localRoot, root), path.join(pluginDir, root), { recursive: true, dereference: false });
  // Fingerprint the copied source snapshot; the seed manifest separately hashes
  // the final packed bytes after routine runtime pruning.
  const contentSha256 = (await treeDigest(pluginDir)).digest("hex");
  return { kind: "local", packageName: manifest.name, packageVersion: manifest.version, contentSha256 };
}

export async function verifyRuntimePlugin({ pluginDir, runtimeRoot, source }) {
  const [runtimeRealPath, pluginRealPath, pluginStats] = await Promise.all([
    realpath(runtimeRoot),
    realpath(pluginDir),
    lstat(pluginDir)
  ]);
  if (!pluginStats.isDirectory()) {
    throw new Error("runtime plugin must be a real directory, not a symbolic link");
  }
  if (pluginRealPath !== runtimeRealPath
      && !pluginRealPath.startsWith(`${runtimeRealPath}${path.sep}`)) {
    throw new Error("runtime plugin must be contained within the runtime root");
  }

  await assertRequiredRuntimeFile(pluginDir, pluginRealPath, "package.json");
  const manifest = JSON.parse(await readFile(path.join(pluginDir, "package.json"), "utf8"));
  if (source?.packageName !== PACKAGE_NAME || manifest?.name !== PACKAGE_NAME) {
    throw new Error(`runtime plugin package name must be ${PACKAGE_NAME}`);
  }
  if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
    throw new Error("runtime plugin package version must be a non-empty string");
  }
  if (manifest.version !== source.packageVersion) {
    throw new Error(
      `runtime plugin package version must equal local source version ${source.packageVersion}`
    );
  }
  if (manifest?.dsh?.bundle?.patch !== "./cordis.patch.yml") {
    throw new Error("runtime plugin bundle patch must be ./cordis.patch.yml");
  }

  await Promise.all([
    assertRequiredRuntimeFile(pluginDir, pluginRealPath, "cordis.patch.yml"),
    assertRequiredRuntimeFile(pluginDir, pluginRealPath, path.join("lib", "index.js")),
    assertRequiredRuntimeFile(pluginDir, pluginRealPath, path.join("lib", "client.js"))
  ]);
  await assertRuntimeTreeHasNoSymlinks(pluginDir);

  return {
    packageName: manifest.name,
    packageVersion: manifest.version
  };
}

export async function writePluginProvenance({ pluginDir, source, packageVersion }) {
  if (packageVersion !== source.packageVersion) {
    throw new Error(
      `provenance package version must equal local source version ${source.packageVersion}`
    );
  }
  const provenancePath = path.join(pluginDir, PROVENANCE_FILE_NAME);
  const temporaryPath = path.join(
    pluginDir,
    `${PROVENANCE_TEMP_PREFIX}${randomUUID()}.tmp`
  );
  const contents = `${JSON.stringify({
    schemaVersion: 1,
    source: "local",
    contentSha256: source.contentSha256,
    releaseEligible: false,
    packageName: source.packageName,
    packageVersion
  }, null, 2)}\n`;
  try {
    await writeFile(temporaryPath, contents, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, provenancePath);
  } catch (error) {
    try {
      await rm(temporaryPath, { force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "provenance publication failed and temporary-file cleanup failed"
      );
    }
    throw error;
  }
  return provenancePath;
}

export function validatePackagedPluginMetadata({ manifest, provenance, expectedSource }) {
  if (
    provenance?.schemaVersion !== 1
    || expectedSource?.kind !== "local"
    || provenance?.source !== "local"
    || provenance?.releaseEligible !== false
    || provenance?.contentSha256 !== expectedSource.contentSha256
    || provenance?.packageName !== expectedSource.packageName
    || provenance?.packageVersion !== expectedSource.packageVersion
    || manifest?.name !== expectedSource.packageName
    || manifest?.version !== expectedSource.packageVersion
    || provenance?.packageName !== manifest?.name
    || provenance?.packageVersion !== manifest?.version
  ) {
    throw new Error("Packaged Arkme plugin source metadata is inconsistent");
  }
}

export async function verifyRuntimePluginProvenance({ pluginDir, runtimeRoot, source }) {
  const verifiedPlugin = await verifyRuntimePlugin({ pluginDir, runtimeRoot, source });
  const [manifest, provenance] = await Promise.all([
    readJsonFile(path.join(pluginDir, "package.json"), "runtime plugin manifest"),
    readJsonFile(
      path.join(pluginDir, PROVENANCE_FILE_NAME),
      "runtime plugin provenance"
    )
  ]);
  try {
    validatePackagedPluginMetadata({ manifest, provenance, expectedSource: source });
  } catch {
    throw new Error("runtime plugin source metadata is inconsistent");
  }
  return verifiedPlugin;
}

export async function prepareRuntimePlugin({
  pluginDir,
  runtimeRoot,
  source,
  importPlugin
}) {
  const verifiedPlugin = await verifyRuntimePlugin({ pluginDir, runtimeRoot, source });
  const provenancePath = path.join(pluginDir, PROVENANCE_FILE_NAME);
  try {
    await writePluginProvenance({
      pluginDir,
      source,
      packageVersion: verifiedPlugin.packageVersion
    });
    await importPlugin(path.join(pluginDir, "lib", "index.js"));
    await verifyRuntimePluginProvenance({ pluginDir, runtimeRoot, source });
    return { ...verifiedPlugin, provenancePath };
  } catch (error) {
    await rollbackPluginProvenance(
      pluginDir,
      error,
      "runtime plugin preparation failed and provenance cleanup failed"
    );
  }
}

export async function prepareRuntimePluginTransaction({
  pluginDir,
  runtimeRoot,
  source,
  importPlugin,
  finalizeRuntime
}) {
  try {
    const preparedPlugin = await prepareRuntimePlugin({
      pluginDir,
      runtimeRoot,
      source,
      importPlugin
    });
    await finalizeRuntime();
    await verifyRuntimePluginProvenance({ pluginDir, runtimeRoot, source });
    return preparedPlugin;
  } catch (error) {
    await rollbackPluginProvenance(
      pluginDir,
      error,
      "runtime plugin transaction failed and provenance cleanup failed"
    );
  }
}

async function rollbackPluginProvenance(pluginDir, originalError, aggregateMessage) {
  try {
    await removePluginProvenanceArtifacts(pluginDir);
  } catch (cleanupError) {
    throw new AggregateError([originalError, cleanupError], aggregateMessage);
  }
  throw originalError;
}

async function removePluginProvenanceArtifacts(pluginDir) {
  await rm(path.join(pluginDir, PROVENANCE_FILE_NAME), { force: true });
  const temporaryFiles = (await readdir(pluginDir)).filter((entry) => (
    entry.startsWith(PROVENANCE_TEMP_PREFIX) && entry.endsWith(".tmp")
  ));
  await Promise.all(temporaryFiles.map((entry) => (
    rm(path.join(pluginDir, entry), { force: true })
  )));
}

async function assertRequiredRuntimeFile(pluginDir, pluginRealPath, relativePath) {
  const requiredPath = path.join(pluginDir, relativePath);
  let requiredStats;
  try {
    requiredStats = await lstat(requiredPath);
  } catch {
    throw new Error(`runtime plugin is missing required file: ${relativePath}`);
  }
  if (!requiredStats.isFile() || requiredStats.isSymbolicLink()) {
    throw new Error(`runtime plugin required path must be a regular file: ${relativePath}`);
  }
  const requiredRealPath = await realpath(requiredPath);
  if (requiredRealPath !== pluginRealPath && !requiredRealPath.startsWith(`${pluginRealPath}${path.sep}`)) {
    throw new Error(`runtime plugin required file must stay inside the plugin: ${relativePath}`);
  }
}

async function assertRuntimeTreeHasNoSymlinks(pluginDir, relative = "") {
  for (const entry of await readdir(path.join(pluginDir, relative), { withFileTypes: true })) {
    const childRelative = path.join(relative, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`runtime plugin tree must not contain symbolic links: ${childRelative}`);
    }
    if (entry.isDirectory()) {
      await assertRuntimeTreeHasNoSymlinks(pluginDir, childRelative);
    }
  }
}

async function readJsonFile(filePath, description) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${description} at ${filePath}`, { cause: error });
  }
}
