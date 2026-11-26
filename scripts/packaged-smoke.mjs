import { execFile, spawn, spawnSync } from "node:child_process";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { extractFile, listPackage } from "@electron/asar";
import electronBinary from "electron";
import {
  assertRuntimeFreePaths,
  assertRuntimeFreeResources,
  normalizeArchivePath,
  resolvePackagedExecutableName,
  resolvePackagedSmokeEnvironment,
  resolvePackagedRuntimeCacheRoot,
  hasCompletedPackagedRuntimeStartup
} from "./packaged-smoke-lib.mjs";
import { buildArchitectureLaunch } from "./runtime-architecture.mjs";
import {
  packagedAppLayout,
  packagedAppLayoutFromRoot,
  resolvePackagedSmokeAppRoot,
  resolvePackagedSmokePlatform
} from "./packaged-layout.mjs";

const execFileAsync = promisify(execFile);
const smokeArgs = process.argv.slice(2);
const platform = resolvePackagedSmokePlatform(smokeArgs);
const packagedAppRoot = resolvePackagedSmokeAppRoot(smokeArgs);
const defaultLayout = packagedAppLayout(process.cwd(), platform);
const configLayout = packagedAppRoot === undefined
  ? defaultLayout
  : packagedAppLayoutFromRoot(packagedAppRoot, platform);
const packagedFiles = new Set(
  listPackage(configLayout.appAsar, { isPack: false }).map(normalizeArchivePath)
);
const packagedEnvironment = resolvePackagedSmokeEnvironment(
  extractFile(configLayout.appAsar, "dist/runtime-service-config.json")
);
const layout = packagedAppLayoutFromRoot(
  configLayout.appRoot,
  platform,
  resolvePackagedExecutableName(packagedEnvironment.environment,
    JSON.parse(extractFile(configLayout.appAsar, "dist/runtime-service-config.json").toString("utf8")).migrationTest === true)
);
assertRuntimeFreePaths([...packagedFiles]);
const requiredPackagedFiles = [
  "/dist/main.js",
  "/dist/standalone-core-supervisor.js",
  "/dist/harness-process-lifetime.js",
  "/dist/harness-core-dependencies.js",
  "/dist/macos-notification-permission.js",
  "/dist/preload.cjs",
  "/dist/screenshot-preload.cjs",
  "/dist/desktop-capabilities.js",
  "/dist/desktop-capability-bridge.js",
  "/dist/native-badge.js",
  "/dist/native-badge-adapter.js",
  "/dist/windows-badge-icon.js",
  "/dist/runtime/manager.js",
  ...(platform === "darwin" ? [
    "/node_modules/@arkme/macos-notification-permission/build/Release/arkme_notification_permission.node"
  ] : [])
];
for (const requiredFile of requiredPackagedFiles) {
  if (!packagedFiles.has(requiredFile)) throw new Error(`Packaged app is missing ${requiredFile}`);
}
await assertRuntimeFreeResources(layout.resources);
const coreGuard = await lstat(path.join(layout.resources, "dist", "harness-core-dependencies.js"));
if (!coreGuard.isFile() || coreGuard.isSymbolicLink()) {
  throw new Error("Packaged Harness core policy --import guard must be a real unpacked file");
}
const lifetimeGuard = await lstat(path.join(layout.resources, "dist", "harness-process-lifetime.js"));
if (!lifetimeGuard.isFile() || lifetimeGuard.isSymbolicLink()) {
  throw new Error("Packaged Harness lifetime --import guard must be a real unpacked file");
}
if (platform === "darwin" || platform === "win32") {
  const updateProbe = spawnSync(electronBinary, [
    path.resolve("scripts/packaged-update-config-smoke.cjs"), layout.appAsar
  ], { encoding: "utf8", timeout: 20_000 });
  if (updateProbe.status !== 0) {
    throw new Error(`Packaged updater smoke failed\n${updateProbe.stdout ?? ""}${updateProbe.stderr ?? ""}`);
  }
  console.log(updateProbe.stdout.trim());
}
if (platform === "darwin") {
  const nativePermissionModule = path.join(
    layout.resources,
    "node_modules",
    "@arkme",
    "macos-notification-permission",
    "build",
    "Release",
    "arkme_notification_permission.node"
  );
  if (!(await lstat(nativePermissionModule)).isFile()) {
    throw new Error("Packaged macOS notification permission module is not a file");
  }
}
const preloadProbe = spawnSync(
  electronBinary,
  [path.resolve("scripts/preload-smoke.cjs"), path.join(layout.appAsar, "dist/preload.cjs")],
  { encoding: "utf8", timeout: 15_000 }
);
if (preloadProbe.status !== 0) {
  const output = `${preloadProbe.stdout ?? ""}${preloadProbe.stderr ?? ""}`.trim();
  throw new Error(`Packaged Arkme preload smoke failed${output ? `\n${output}` : ""}`);
}
const packagedEpochSource = extractFile(configLayout.appAsar, path.join("dist", "runtime", "cache-epoch.js")).toString("utf8");
resolvePackagedRuntimeCacheRoot("/smoke-preflight", packagedEpochSource);
if (smokeArgs.includes("--preflight-only")) {
  console.log("packaged Arkme preflight passed: runtime-free layout, updater config and preload; dynamic runtime activation was not exercised");
  process.exit(0);
}
const appData = await mkdtemp(path.join(tmpdir(), "arkme-dynamic-runtime-smoke-"));
const launch = platform === "darwin"
  ? buildArchitectureLaunch(layout.electron, [], process.env.ARKME_PACKAGED_EXEC_ARCH)
  : { command: layout.electron, args: [] };
const child = spawn(launch.command, launch.args, {
  detached: platform !== "win32",
  env: {
    ...process.env,
    ARKME_APP_DATA_PATH: appData,
    ...(platform === "linux" ? { ELECTRON_DISABLE_SANDBOX: "1" } : {})
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let output = "";
child.stdout.on("data", chunk => { output = `${output}${chunk}`.slice(-16_384); });
child.stderr.on("data", chunk => { output = `${output}${chunk}`.slice(-16_384); });
try {
  const userData = path.join(appData, packagedEnvironment.userDataDirectoryName);
  const cacheRoot = resolvePackagedRuntimeCacheRoot(userData, packagedEpochSource);
  const statePath = path.join(cacheRoot, "state.json");
  const logPath = path.join(userData, "logs", "desktop-startup.log");
  const deadline = Date.now() + 5 * 60_000;
  let passed = false;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      const state = JSON.parse(await readFile(statePath, "utf8"));
      const releaseId = state.activeReleaseId;
      const release = JSON.parse(await readFile(path.join(
        cacheRoot,
        "releases",
        releaseId,
        "release.json"
      ), "utf8"));
      const log = await readFile(logPath, "utf8");
      if (hasCompletedPackagedRuntimeStartup({ state, release, log })) {
        passed = true;
        break;
      }
    } catch {
      // Runtime download, installation and Harness startup are still progressing.
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!passed) {
    throw new Error(`Packaged Arkme dynamic runtime smoke failed${output ? `\n${output}` : ""}`);
  }
  console.log("packaged Arkme dynamic runtime smoke passed");
} finally {
  await stopProcessTree(child, platform);
  await rm(appData, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100
  });
}

async function stopProcessTree(childProcess, targetPlatform) {
  if (!childProcess.pid || childProcess.exitCode !== null) return;
  if (targetPlatform === "win32") {
    await execFileAsync("taskkill.exe", ["/PID", String(childProcess.pid), "/T", "/F"]).catch(() => undefined);
    return;
  }
  process.kill(-childProcess.pid, "SIGTERM");
  await new Promise(resolve => setTimeout(resolve, 750));
  if (childProcess.exitCode === null) process.kill(-childProcess.pid, "SIGKILL");
}
