import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  BadRuntimeReleaseBlockedError,
  ElectronRuntimeManager
} from "../src/runtime/manager.js";
import { deriveElectronRuntimeReleaseId, type ElectronRuntimeManifest } from "../src/runtime/manifest.js";
import { RuntimeArtifactValidationError } from "../src/runtime/errors.js";
import { AUTOMATIC_UPDATE_CHECK_INTERVAL_MS } from "../src/update-check-policy.js";
import { RuntimeDataTransactionStore } from "../src/runtime-data-transaction.js";
import { beginRuntimeUpgrade, commitRuntimeUpgrade, recoverRuntimeUpgrade, restoreFailedRuntimeTrial } from "../src/runtime-upgrade.js";

const temporaryDirectories: string[] = [];
const manifestContext = { os: "darwin", arch: "arm64", shellVersion: "0.2.0", electronMajor: 43, modulesAbi: 148 } as const;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

function release(_id: string, harnessCode: number, pluginCode: number): ElectronRuntimeManifest {
  const manifest: ElectronRuntimeManifest = {
    schemaVersion: 1,
    releaseId: _id,
    channel: "stable",
    publishedAt: "2026-08-27T00:00:00Z",
    target: { os: "darwin", arch: "arm64" },
    minShellVersion: "0.2.0",
    runtimeApiVersion: 1,
    dataSchemaVersion: 1,
    electron: { major: 43, modulesAbi: 148 },
    pnpmVersion: "11.19.0",
    artifacts: {
      harness: { version: "0.1.0-rc.8", versionCode: harnessCode, modulesAbi: 148, url: "https://d.jiwo.cc/harness.tar.zst", sha256: `${harnessCode}`.repeat(64), size: 1, unpackedSize: 1, entry: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js", metadata: "harness/runtime-metadata.json" },
      requiredPlugin: { version: "0.1.18", versionCode: pluginCode, url: "https://d.jiwo.cc/plugin.tar.zst", sha256: `${pluginCode}`.repeat(64), size: 1, unpackedSize: 1, name: "@senguoyun/dsh-arkme", target: "harness/node_modules/@senguoyun/dsh-arkme" }
    }
  };
  manifest.releaseId = deriveElectronRuntimeReleaseId(manifest);
  return manifest;
}

async function installFixture(manifest: ElectronRuntimeManifest, stagingPath: string): Promise<void> {
  await mkdir(path.join(stagingPath, "harness", "node_modules", "@deepseek-ai", "dsh", "lib"), { recursive: true });
  await mkdir(path.join(stagingPath, "harness", "node_modules", "@senguoyun", "dsh-arkme", "lib"), { recursive: true });
  await mkdir(path.join(stagingPath, "harness", "node_modules", ".bin"), { recursive: true });
  await mkdir(path.join(stagingPath, "harness", "node_modules", "pnpm", "bin"), { recursive: true });
  await writeFile(path.join(stagingPath, "harness", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"), "dsh");
  await writeFile(path.join(stagingPath, "harness", "node_modules", "@senguoyun", "dsh-arkme", "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: manifest.artifacts.requiredPlugin.version }));
  await writeFile(path.join(stagingPath, "harness", "node_modules", "@senguoyun", "dsh-arkme", "lib", "index.js"), "plugin");
  await writeFile(path.join(stagingPath, "harness", "node_modules", "pnpm", "bin", "pnpm.cjs"), "pnpm");
}

function createManager(
  root: string,
  fetchManifest: (baseline?: ElectronRuntimeManifest) => Promise<ElectronRuntimeManifest>,
  installed: string[] = [],
  profileRecoveryKey?: () => Promise<string>
): ElectronRuntimeManager {
  return new ElectronRuntimeManager({
    root,
    environment: "prod",
    manifestContext,
    ...(profileRecoveryKey === undefined ? {} : {profileRecoveryKey}),
    fetchManifest,
    installRelease: async (manifest, stagingPath) => {
      installed.push(manifest.releaseId);
      await installFixture(manifest, stagingPath);
    },
    validateRelease: async () => undefined,
    now: () => new Date("2026-08-27T00:00:00Z")
  });
}

function dshEntry(root: string, releaseId: string): string {
  return path.join(root, "releases", releaseId, "harness", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
}

describe("ElectronRuntimeManager", () => {
  test("migrates dormant guest and account containers after the new runtime is already active", async () => {
    const userDataPath = await mkdtemp(path.join(os.tmpdir(), "runtime containers with spaces-"));
    temporaryDirectories.push(userDataPath);
    const root = path.join(userDataPath, "runtime-manager");
    const old = release("old", 1, 1);
    const next = release("new", 2, 2);
    let latest = old;
    const manager = createManager(root, async () => latest);
    const store = new RuntimeDataTransactionStore({userDataPath, environment: "prod"});
    const homes = ["account-a", "guest", "account-b", "account-b-second-space"]
      .map(scope => path.join(userDataPath, "dsh-containers", scope, "dsh"));
    const registry = path.join(userDataPath, "dsh-account-scopes.json");
    await writeFile(registry, JSON.stringify({active: "account-a", owners: ["account-a", "guest", "account-b"]}));
    for (const [index, dshHome] of homes.entries()) {
      await mkdir(path.join(dshHome, "sessions"), {recursive: true});
      await writeFile(path.join(dshHome, "sessions", "history"), `original history ${index}`);
      await writeFile(path.join(dshHome, "attachment"), Buffer.from([0, index, 128, 255]));
      const seed = (await store.begin({dshHome, releaseId: old.releaseId, harnessIdentity: old.artifacts.harness.sha256}))!;
      await seed.markCommitDecided();
      await seed.complete();
    }
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = next;
    expect(await manager.stageLatest()).toBe("staged");
    const candidate = await manager.prepareForLaunch();
    expect(candidate.probation).toBe(true);
    const first = (await beginRuntimeUpgrade(store, {
      dshHome: homes[0]!, releaseId: candidate.releaseId, harnessIdentity: candidate.manifest.artifacts.harness.sha256
    }))!;
    await commitRuntimeUpgrade(first, {commitProfile: async () => undefined, commitRelease: () => manager.completeCandidate()});

    const committedBefore = JSON.parse(await readFile(path.join(store.transactionsPath, "committed-containers.json"), "utf8"));
    for (const dshHome of homes.slice(1)) expect(committedBefore.containers[dshHome].harnessIdentity).toBe(old.artifacts.harness.sha256);
    const registryBefore = await readFile(registry);
    for (const [index, dshHome] of homes.entries()) {
      const active = await manager.prepareForLaunch();
      expect(active.probation).toBe(false);
      const options = {dshHome, releaseId: active.releaseId, harnessIdentity: active.manifest.artifacts.harness.sha256, registry: [registry]};
      if (index > 0) await expect(store.begin(options)).rejects.toThrow("explicit harness transition");
      const transaction = await beginRuntimeUpgrade(store, options);
      if (index === 0) expect(transaction).toBeUndefined();
      else {
        expect(transaction?.record.source.identity?.harnessIdentity).toBe(old.artifacts.harness.sha256);
        expect(await readFile(path.join(transaction!.record.snapshotPath, "sessions", "history"), "utf8"))
          .toBe(`original history ${index}`);
        await commitRuntimeUpgrade(transaction!, {commitProfile: async () => undefined, commitRelease: async () => undefined});
      }
      expect(await readFile(path.join(dshHome, "sessions", "history"), "utf8")).toBe(`original history ${index}`);
      expect(await readFile(path.join(dshHome, "attachment"))).toEqual(Buffer.from([0, index, 128, 255]));
      expect(await beginRuntimeUpgrade(store, options)).toBeUndefined();
    }
    expect(await readFile(registry)).toEqual(registryBefore);
    const committedAfter = JSON.parse(await readFile(path.join(store.transactionsPath, "committed-containers.json"), "utf8"));
    for (const dshHome of homes) expect(committedAfter.containers[dshHome]).toEqual({releaseId: next.releaseId, harnessIdentity: next.artifacts.harness.sha256});
  });

  test.each(["trial", "commit"])("recovers a dormant container interrupted during %s without rolling back the active runtime", async phase => {
    const userDataPath = await mkdtemp(path.join(os.tmpdir(), "runtime-container-recovery-"));
    temporaryDirectories.push(userDataPath);
    const root = path.join(userDataPath, "runtime-manager");
    const next = release("active", 2, 2);
    const manager = createManager(root, async () => next);
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    const active = await manager.prepareForLaunch();
    expect(active.probation).toBe(false);
    const store = new RuntimeDataTransactionStore({userDataPath, environment: "prod"});
    const dshHome = path.join(userDataPath, "dsh-containers", "guest", "dsh");
    const settings = path.join(userDataPath, "guest-settings.json");
    await mkdir(dshHome, {recursive: true});
    await writeFile(path.join(dshHome, "history"), "old history");
    await writeFile(settings, "old settings");
    const seed = (await store.begin({dshHome, releaseId: "old", harnessIdentity: "old-hash"}))!;
    await seed.markCommitDecided();
    await seed.complete();
    const options = {dshHome, releaseId: active.releaseId, harnessIdentity: active.manifest.artifacts.harness.sha256, registry: [settings]};
    const transaction = (await beginRuntimeUpgrade(store, options))!;
    await writeFile(path.join(dshHome, "history"), "migrated history");
    await writeFile(path.join(dshHome, "trial-only"), "preserved trial data");
    await writeFile(settings, "migrated settings");
    if (phase === "trial") {
      await restoreFailedRuntimeTrial(transaction, {stopHarness: async () => undefined, rollbackProfile: async () => undefined});
      expect(await readFile(path.join(dshHome, "history"), "utf8")).toBe("old history");
      expect(await readFile(settings, "utf8")).toBe("old settings");
      expect(await readFile(path.join(transaction.record.failurePreservationPath!, "trial-only"), "utf8")).toBe("preserved trial data");
      expect(await readFile(path.join(transaction.record.failurePreservationPath!, "protected", "0-guest-settings.json"), "utf8")).toBe("migrated settings");
    } else {
      await expect(commitRuntimeUpgrade(transaction, {
        commitProfile: async () => undefined,
        commitRelease: async () => { throw new Error("interrupted before container marker commit"); }
      })).rejects.toThrow("interrupted");
    }
    const restarted = createManager(root, async () => { throw new Error("must use the active local runtime"); });
    const restartedStore = new RuntimeDataTransactionStore({userDataPath, environment: "prod"});
    await recoverRuntimeUpgrade(restartedStore, {
      commitProfile: async () => undefined,
      commitRelease: id => restarted.recoverCommittedCandidate(id)
    });
    const resolved = await restarted.prepareForLaunch();
    expect([resolved.releaseId, resolved.probation]).toEqual([active.releaseId, false]);
    if (phase === "trial") {
      const retry = (await beginRuntimeUpgrade(restartedStore, options))!;
      await commitRuntimeUpgrade(retry, {commitProfile: async () => undefined, commitRelease: async () => undefined});
    } else {
      expect(await readFile(path.join(dshHome, "history"), "utf8")).toBe("migrated history");
      expect(await readFile(path.join(dshHome, "trial-only"), "utf8")).toBe("preserved trial data");
      expect(await readFile(settings, "utf8")).toBe("migrated settings");
    }
    expect(await beginRuntimeUpgrade(restartedStore, options)).toBeUndefined();
  });

  test("passes the active and pending releases as compatible-feed baselines while staging", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-compatible-baseline-"));
    temporaryDirectories.push(root);
    const current = release("electron-runtime-v1-compatible-current", 1, 1);
    const pending = release("electron-runtime-v1-compatible-pending", 2, 2);
    let next = current;
    const baselines: Array<ElectronRuntimeManifest | undefined> = [];
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async (baseline?: ElectronRuntimeManifest) => {
        baselines.push(baseline);
        return next;
      },
      installRelease: installFixture,
      validateRelease: async () => undefined
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    next = pending;
    await expect(manager.stageLatest()).resolves.toBe("staged");
    next = pending;
    await expect(manager.stageLatest()).resolves.toBe("staged");

    expect(baselines).toEqual([undefined, current, pending]);
  });

  test("counts the bootstrap manifest request toward the background update cooldown", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-bootstrap-cooldown-"));
    temporaryDirectories.push(root);
    let nowMillis = Date.parse("2026-08-27T00:00:00Z");
    let latest = release("electron-runtime-v1-bootstrap", 1, 1);
    let fetches = 0;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => {
        fetches += 1;
        return latest;
      },
      installRelease: installFixture,
      validateRelease: async () => undefined,
      now: () => new Date(nowMillis)
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    expect(await manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).toBe("throttled");
    expect(fetches).toBe(1);

    latest = release("electron-runtime-v1-newer", 2, 1);
    nowMillis += 30 * 60_000 - 1;
    expect(await manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).toBe("throttled");
    expect(fetches).toBe(1);

    nowMillis += 1;
    expect(await manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).toBe("staged");
    expect(fetches).toBe(2);
  });

  test("coalesces concurrent stale checks into one Release Set request", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-single-flight-"));
    temporaryDirectories.push(root);
    let nowMillis = Date.parse("2026-08-27T00:00:00Z");
    const current = release("electron-runtime-v1-current", 1, 1);
    let fetches = 0;
    let finishRequest: ((manifest: ElectronRuntimeManifest) => void) | undefined;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => {
        fetches += 1;
        if (fetches === 1) return current;
        return await new Promise<ElectronRuntimeManifest>(resolve => { finishRequest = resolve; });
      },
      installRelease: installFixture,
      validateRelease: async () => undefined,
      now: () => new Date(nowMillis)
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    nowMillis += AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;
    const first = manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS);
    const second = manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS);
    await vi.waitFor(() => expect(fetches).toBe(2));

    finishRequest?.(current);
    await expect(Promise.all([first, second])).resolves.toEqual(["current", "current"]);
    expect(fetches).toBe(2);
  });

  test("does not stage a Release Set while launch preparation is validating a candidate", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-prepare-single-flight-"));
    temporaryDirectories.push(root);
    let latest = release("electron-runtime-v1-current", 1, 1);
    const seed = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: installFixture,
      validateRelease: async () => undefined
    });
    await seed.prepareForLaunch();
    await seed.completeCandidate();
    latest = release("electron-runtime-v1-candidate", 2, 1);
    await seed.stageLatest();

    let validationCalls = 0;
    let releaseValidation: (() => void) | undefined;
    const validationGate = new Promise<void>(resolve => { releaseValidation = resolve; });
    let manifestFetches = 0;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => {
        manifestFetches += 1;
        return latest;
      },
      installRelease: installFixture,
      validateRelease: async () => {
        validationCalls += 1;
        await validationGate;
      }
    });

    const preparing = manager.prepareForLaunch();
    await vi.waitFor(() => expect(validationCalls).toBe(1));
    const focusCheck = manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS);
    releaseValidation?.();

    await expect(preparing).resolves.toMatchObject({ releaseId: latest.releaseId, probation: true });
    await expect(focusCheck).resolves.toBe("throttled");
    expect(manifestFetches).toBe(0);
  });

  test("keeps an existing candidate when the feed publishes another newer Release Set", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-pending-newer-"));
    temporaryDirectories.push(root);
    const active = release("active", 1, 1);
    const pending = release("pending", 1, 2);
    const newer = release("newer", 1, 3);
    let latest = active;
    const installed: string[] = [];
    const manager = createManager(root, async () => latest, installed);
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = pending;
    await manager.stageLatest();
    const before = await readFile(path.join(root, "state.json"), "utf8");

    latest = newer;
    await expect(manager.stageLatest()).resolves.toBe("staged");
    expect(await readFile(path.join(root, "state.json"), "utf8")).toBe(before);
    expect(installed).toEqual([active.releaseId, pending.releaseId]);

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    await expect(manager.stageLatest()).resolves.toBe("staged");
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8"))).toMatchObject({
      activeReleaseId: pending.releaseId,
      previousReleaseId: active.releaseId,
      candidateReleaseId: newer.releaseId
    });
  });

  test("does not check for updates during health validation after launch preparation returns", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-health-validation-"));
    temporaryDirectories.push(root);
    const active = release("active", 1, 1);
    const pending = release("pending", 1, 2);
    const newer = release("newer", 1, 3);
    let latest = active;
    const fetchManifest = vi.fn(async () => latest);
    const manager = createManager(root, fetchManifest);
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = pending;
    await manager.stageLatest();
    await expect(manager.prepareForLaunch()).resolves.toMatchObject({ probation: true });
    const before = await readFile(path.join(root, "state.json"), "utf8");
    fetchManifest.mockClear();
    latest = newer;

    await expect(manager.stageLatestIfStale(0)).resolves.toBe("staged");
    await expect(manager.stageLatest()).resolves.toBe("staged");
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, "state.json"), "utf8")).toBe(before);
  });

  test.each(["complete", "rollback"] as const)("checks immediately after candidate %s when health validation skipped the previous check", async outcome => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-health-skip-cooldown-"));
    temporaryDirectories.push(root);
    const active = release("active", 1, 1);
    const pending = release("pending", 1, 2);
    const newer = release("newer", 1, 3);
    let latest = active;
    let nowMillis = Date.parse("2026-10-26T00:00:00Z");
    const fetchManifest = vi.fn(async () => latest);
    const manager = new ElectronRuntimeManager({
      root, environment: "prod", manifestContext, fetchManifest,
      installRelease: installFixture, validateRelease: async () => undefined,
      now: () => new Date(nowMillis)
    });
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = pending;
    await manager.stageLatest();
    await manager.prepareForLaunch();
    nowMillis += AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;
    latest = newer;
    fetchManifest.mockClear();

    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).resolves.toBe("staged");
    nowMillis += 1000;
    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).resolves.toBe("staged");
    expect(fetchManifest).not.toHaveBeenCalled();
    if (outcome === "complete") await manager.completeCandidate();
    else await manager.rollbackCandidate({ phase: "plugin-health", scope: "unknown", code: "HEALTH_FAILED", reason: "health check failed" });

    nowMillis += 1000;
    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).resolves.toBe("staged");
    expect(fetchManifest).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8"))).toMatchObject({
      activeReleaseId: outcome === "complete" ? pending.releaseId : active.releaseId,
      candidateReleaseId: newer.releaseId
    });
    // A real request still starts the normal cooldown.
    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).resolves.toBe("throttled");
    expect(fetchManifest).toHaveBeenCalledOnce();
  });

  test.each(["interrupted", "corrupt"] as const)("can update after recovering a candidate whose launch was %s", async outcome => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-candidate-recovery-update-"));
    temporaryDirectories.push(root);
    const active = release("active", 1, 1);
    const pending = release("pending", 1, 2);
    const newer = release("newer", 1, 3);
    let latest = active;
    const manager = createManager(root, async () => latest);
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = pending;
    await manager.stageLatest();
    await manager.prepareForLaunch();
    if (outcome === "corrupt") await rm(dshEntry(root, pending.releaseId));

    const restarted = createManager(root, async () => latest);
    await expect(restarted.prepareForLaunch()).resolves.toMatchObject({ releaseId: active.releaseId, probation: false });
    latest = newer;
    await expect(restarted.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).resolves.toBe("staged");
    await expect(restarted.prepareForLaunch()).resolves.toMatchObject({ releaseId: newer.releaseId, probation: true });
    await restarted.completeCandidate();
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8"))).toMatchObject({
      activeReleaseId: newer.releaseId, previousReleaseId: active.releaseId
    });
  });

  test.each(["complete", "rollback"] as const)("does not overwrite candidate %s with an update check's older snapshot", async outcome => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-candidate-stale-snapshot-"));
    temporaryDirectories.push(root);
    const active = release("active", 1, 1);
    const pending = release("pending", 1, 2);
    const newer = release("newer", 1, 3);
    let latest = active;
    let finishFetch: ((manifest: ElectronRuntimeManifest) => void) | undefined;
    let pauseFetch = false;
    const installed: string[] = [];
    const manager = createManager(root, async () => {
      if (pauseFetch) return await new Promise<ElectronRuntimeManifest>(resolve => { finishFetch = resolve; });
      return latest;
    }, installed);
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = pending;
    await manager.stageLatest();

    pauseFetch = true;
    const checking = manager.stageLatest();
    await vi.waitFor(() => expect(finishFetch).toBeDefined());
    await manager.prepareForLaunch();
    if (outcome === "complete") await manager.completeCandidate();
    else await manager.rollbackCandidate({ phase: "plugin-health", scope: "unknown", code: "HEALTH_FAILED", reason: "health check failed" });
    const settled = await readFile(path.join(root, "state.json"), "utf8");
    finishFetch?.(newer);

    await expect(checking).resolves.toBe("staged");
    expect(await readFile(path.join(root, "state.json"), "utf8")).toBe(settled);
    expect(installed).toEqual([active.releaseId, pending.releaseId]);
    pauseFetch = false;
    latest = newer;
    await expect(manager.stageLatest()).resolves.toBe("staged");
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8"))).toMatchObject({
      activeReleaseId: outcome === "complete" ? pending.releaseId : active.releaseId,
      candidateReleaseId: newer.releaseId
    });
  });

  test("counts a failed Release Set request toward the cooldown", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-failed-cooldown-"));
    temporaryDirectories.push(root);
    let nowMillis = Date.parse("2026-08-27T00:00:00Z");
    const current = release("electron-runtime-v1-current", 1, 1);
    let fetches = 0;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => {
        fetches += 1;
        if (fetches > 1) throw new Error("offline");
        return current;
      },
      installRelease: installFixture,
      validateRelease: async () => undefined,
      now: () => new Date(nowMillis)
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    nowMillis += AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;
    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).rejects.toThrow("offline");
    nowMillis += 10_000;
    expect(await manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).toBe("throttled");
    expect(fetches).toBe(2);
  });

  test("counts failures before the Manifest request toward the cooldown", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-pre-manifest-failure-"));
    temporaryDirectories.push(root);
    let nowMillis = Date.parse("2026-08-27T00:00:00Z");
    const current = release("electron-runtime-v1-current", 1, 1);
    let fetches = 0;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => {
        fetches += 1;
        return current;
      },
      installRelease: installFixture,
      validateRelease: async () => undefined,
      now: () => new Date(nowMillis)
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    const statePath = path.join(root, "state.json");
    const validState = await readFile(statePath, "utf8");
    await writeFile(statePath, "not json");
    nowMillis += AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;

    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).rejects.toThrow();
    nowMillis += 10_000;
    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).resolves.toBe("throttled");
    expect(fetches).toBe(1);
    await writeFile(statePath, validState);
  });

  test("rechecks after the wall clock moves backward", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-clock-rollback-"));
    temporaryDirectories.push(root);
    let nowMillis = Date.parse("2026-08-27T00:00:00Z");
    const current = release("electron-runtime-v1-current", 1, 1);
    let fetches = 0;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => {
        fetches += 1;
        return current;
      },
      installRelease: installFixture,
      validateRelease: async () => undefined,
      now: () => new Date(nowMillis)
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    nowMillis -= 1_000;

    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).resolves.toBe("current");
    expect(fetches).toBe(2);
  });

  test("installs the first online release, stages updates, and activates them only on the next start", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-manager-"));
    temporaryDirectories.push(root);
    let latest = release("electron-runtime-v1-11111111111111111111111111111111", 1, 1);
    const installed: string[] = [];
    let validations = 0;
    const dependencies = {
      environment: "prod" as const,
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: async (manifest: ElectronRuntimeManifest, stagingPath: string) => {
        installed.push(manifest.releaseId);
        await installFixture(manifest, stagingPath);
      },
      validateRelease: async () => { validations += 1; },
      now: () => new Date("2026-08-27T00:00:00Z")
    };
		await mkdir(path.join(root, "staging", "orphan"), { recursive: true });
		await writeFile(path.join(root, "staging", "orphan", "partial"), "partial");

    const manager = new ElectronRuntimeManager({ root, ...dependencies });
    const first = await manager.prepareForLaunch();
    expect(first.releaseId).toBe(latest.releaseId);
    expect(first.probation).toBe(true);
		expect((JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { activeReleaseId?: string; candidateReleaseId?: string })).toMatchObject({
			candidateReleaseId: first.releaseId
		});
		await manager.completeCandidate();
		await expect(access(path.join(root, "staging", "orphan"))).rejects.toMatchObject({ code: "ENOENT" });

    latest = release("electron-runtime-v1-22222222222222222222222222222222", 2, 1);
    expect(await manager.stageLatest()).toBe("staged");
    expect((JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { activeReleaseId: string; candidateReleaseId: string })).toMatchObject({
      activeReleaseId: first.releaseId,
      candidateReleaseId: latest.releaseId
    });

    const staged = latest;
    latest = release("electron-runtime-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 1, 2);
    expect(await manager.stageLatest()).toBe("stale");
    expect((JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { candidateReleaseId: string }).candidateReleaseId).toBe(staged.releaseId);
    latest = staged;

    const restarted = new ElectronRuntimeManager({ root, ...dependencies });
    const second = await restarted.prepareForLaunch();
    expect(second.releaseId).toBe(latest.releaseId);
    expect(second.probation).toBe(true);
    expect(installed).toEqual([first.releaseId, second.releaseId]);
		expect(validations).toBeGreaterThanOrEqual(4);

    await mkdir(path.join(root, "releases", "orphan-release"), { recursive: true });
    await mkdir(path.join(root, "downloads"), { recursive: true });
    await writeFile(path.join(root, "downloads", "unused.tar.zst"), "unused");

    const rolledBack = await restarted.rollbackCandidate({
      phase: "plugin-health",
      scope: "unknown",
      code: "PLUGIN_HEALTH_FAILED",
      reason: "health failed"
    });
    expect(rolledBack?.releaseId).toBe(first.releaseId);
		const rolledBackState = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
			badReleases: unknown[];
			deferredReleases: Array<{ releaseId: string }>;
		};
		expect(rolledBackState.badReleases).toEqual([]);
		expect(rolledBackState.deferredReleases).toContainEqual(expect.objectContaining({ releaseId: second.releaseId }));
    await expect(access(path.join(root, "releases", "orphan-release"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(root, "downloads", "unused.tar.zst"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("commits successful probation even when best-effort cache cleanup fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-cleanup-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-33333333333333333333333333333333", 3, 3);
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: installFixture,
      validateRelease: async () => undefined
    });

    await manager.prepareForLaunch();
    await writeFile(path.join(root, "downloads"), "not-a-directory");
    await expect(manager.completeCandidate()).resolves.toBeUndefined();
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { candidateReleaseId?: string };
    expect(state.candidateReleaseId).toBeUndefined();
  });

  test("quarantines a probation release whose stored artifact identity was tampered", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-tampered-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 1, 1);
    const manager = createManager(root, async () => latest);
    const active = await manager.prepareForLaunch();
    const manifestPath = path.join(root, "releases", active.releaseId, "release.json");
    const tampered = JSON.parse(await readFile(manifestPath, "utf8")) as ElectronRuntimeManifest;
    tampered.artifacts.harness.entry = "release.json";
    await writeFile(manifestPath, JSON.stringify(tampered));

    await expect(manager.prepareForLaunch()).rejects.toBeInstanceOf(BadRuntimeReleaseBlockedError);
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { badReleases: Array<{ releaseId: string }> };
    expect(state.badReleases).toContainEqual(expect.objectContaining({ releaseId: active.releaseId }));
  });

  test("rolls back a corrupt probation release before launch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-corrupt-probation-"));
    temporaryDirectories.push(root);
    let latest = release("electron-runtime-v1-44444444444444444444444444444444", 4, 4);
    const manager = createManager(root, async () => latest);
    const first = await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = release("electron-runtime-v1-55555555555555555555555555555555", 5, 4);
    await manager.stageLatest();
    const probation = await manager.prepareForLaunch();
    await rm(dshEntry(root, probation.releaseId));

    const recovered = await createManager(root, async () => latest).prepareForLaunch();
    expect(recovered.releaseId).toBe(first.releaseId);
    expect(recovered.probation).toBe(false);
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { badReleases: Array<{ releaseId: string }> };
    expect(state.badReleases).toContainEqual(expect.objectContaining({ releaseId: probation.releaseId }));
  });

  test("defers a candidate filesystem permission failure without marking or deleting it as Bad", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-permission-failure-"));
    temporaryDirectories.push(root);
    let latest = release("electron-runtime-v1-44444444444444444444444444444444", 4, 4);
    let deniedReleaseId: string | undefined;
    let deniedValidationCount = 0;
    const dependencies = {
      environment: "prod" as const,
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: installFixture,
      validateRelease: async (_manifest: ElectronRuntimeManifest, releasePath: string) => {
        if (path.basename(releasePath) === deniedReleaseId) {
          deniedValidationCount += 1;
          if (deniedValidationCount > 1) {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
        }
      }
    };
    const manager = new ElectronRuntimeManager({ root, ...dependencies });
    const stable = await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = release("electron-runtime-v1-55555555555555555555555555555555", 5, 4);
    deniedReleaseId = latest.releaseId;
    await manager.stageLatest();

    const recovered = await new ElectronRuntimeManager({ root, ...dependencies }).prepareForLaunch();

    expect(recovered.releaseId).toBe(stable.releaseId);
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
      badReleases: unknown[];
      deferredReleases: Array<{ releaseId: string; scope: string }>;
    };
    expect(state.badReleases).toEqual([]);
    expect(state.deferredReleases).toContainEqual(expect.objectContaining({
      releaseId: latest.releaseId,
      scope: "environment"
    }));
    await expect(access(path.join(root, "releases", latest.releaseId))).resolves.toBeUndefined();
  });

  test("quarantines a candidate only for an explicit artifact validation error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-explicit-artifact-error-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-66666666666666666666666666666666", 6, 6);
    let validationCount = 0;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: installFixture,
      validateRelease: async () => {
        validationCount += 1;
        if (validationCount > 1) {
          throw new RuntimeArtifactValidationError("ABI_MISMATCH", "native module ABI mismatch", "verify");
        }
      }
    });

    await expect(manager.prepareForLaunch()).rejects.toBeInstanceOf(BadRuntimeReleaseBlockedError);
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
      badReleases: Array<{ code: string }>;
    };
    expect(state.badReleases).toContainEqual(expect.objectContaining({ code: "ABI_MISMATCH" }));
  });

  test("reinstalls a corrupt stable release online", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-corrupt-stable-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-66666666666666666666666666666666", 6, 6);
    const installed: string[] = [];
    const manager = createManager(root, async () => latest, installed);
    const active = await manager.prepareForLaunch();
    await manager.completeCandidate();
    await rm(dshEntry(root, active.releaseId));

    const reinstalled = await createManager(root, async () => latest, installed).prepareForLaunch();
    expect(reinstalled.releaseId).toBe(active.releaseId);
    expect(reinstalled.probation).toBe(true);
    expect(installed).toEqual([active.releaseId, active.releaseId]);
  });

  test("clears a corrupt stable release before surfacing an offline reinstall failure", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-corrupt-offline-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-77777777777777777777777777777777", 7, 7);
    const manager = createManager(root, async () => latest);
    const active = await manager.prepareForLaunch();
    await manager.completeCandidate();
    await rm(dshEntry(root, active.releaseId));

    await expect(createManager(root, async () => { throw new Error("offline"); }).prepareForLaunch()).rejects.toThrow("offline");
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { activeReleaseId?: string };
    expect(state.activeReleaseId).toBeUndefined();
  });

  test("falls back to online recovery when both probation and previous releases are corrupt", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-corrupt-fallback-"));
    temporaryDirectories.push(root);
    let latest = release("electron-runtime-v1-88888888888888888888888888888888", 8, 8);
    const manager = createManager(root, async () => latest);
    const first = await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = release("electron-runtime-v1-99999999999999999999999999999999", 9, 8);
    await manager.stageLatest();
    const probation = await manager.prepareForLaunch();
    await Promise.all([rm(dshEntry(root, first.releaseId)), rm(dshEntry(root, probation.releaseId))]);

    await expect(createManager(root, async () => { throw new Error("offline"); }).prepareForLaunch()).rejects.toThrow("offline");
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as { activeReleaseId?: string; badReleases: Array<{ releaseId: string }> };
    expect(state.activeReleaseId).toBeUndefined();
    expect(state.badReleases).toContainEqual(expect.objectContaining({ releaseId: probation.releaseId }));
  });

  test("keeps active and fallback releases when fallback validation fails for an environment reason", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-fallback-permission-"));
    temporaryDirectories.push(root);
    let latest = release("electron-runtime-v1-89898989898989898989898989898989", 8, 8);
    const manager = createManager(root, async () => latest);
    const previous = await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = release("electron-runtime-v1-90909090909090909090909090909090", 9, 8);
    await manager.stageLatest();
    const active = await manager.prepareForLaunch();
    await manager.completeCandidate();
    await rm(dshEntry(root, active.releaseId));

    const recovering = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: installFixture,
      validateRelease: async (_manifest, releasePath) => {
        if (path.basename(releasePath) === previous.releaseId) {
          throw Object.assign(new Error("fallback permission denied"), { code: "EACCES" });
        }
      }
    });

    await expect(recovering.prepareForLaunch()).rejects.toMatchObject({ code: "EACCES" });
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
      activeReleaseId?: string;
      previousReleaseId?: string;
      badReleases: unknown[];
      launchFailures: Array<{ releaseId: string; scope: string }>;
    };
    expect(state).toMatchObject({
      activeReleaseId: active.releaseId,
      previousReleaseId: previous.releaseId,
      badReleases: []
    });
    expect(state.launchFailures).toContainEqual(expect.objectContaining({
      releaseId: previous.releaseId,
      scope: "environment"
    }));
    await expect(access(path.join(root, "releases", active.releaseId))).resolves.toBeUndefined();
    await expect(access(path.join(root, "releases", previous.releaseId))).resolves.toBeUndefined();
  });

  test("never reuses a production release or state when the same root is opened by the test environment", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-environment-boundary-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 2, 2);
    const production = createManager(root, async () => latest);
    await production.prepareForLaunch();
    await production.completeCandidate();

    const testInstalls: string[] = [];
    const testing = new ElectronRuntimeManager({
      root,
      environment: "test",
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: async (manifest, stagingPath) => {
        testInstalls.push(manifest.releaseId);
        await installFixture(manifest, stagingPath);
      },
      validateRelease: async () => undefined
    });

    await testing.prepareForLaunch();

    expect(testInstalls).toEqual([latest.releaseId]);
    expect(JSON.parse(await readFile(
      path.join(root, "releases", latest.releaseId, "runtime-environment.json"),
      "utf8"
    ))).toEqual({ schemaVersion: 1, environment: "test" });
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")))
      .toMatchObject({ schemaVersion: 2, environment: "test", candidateReleaseId: latest.releaseId });
  });

  test("adopts an unmarked schema v1 release only into the environment that owns its user-data root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-v1-adoption-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 3, 3);
    const releasePath = path.join(root, "releases", latest.releaseId);
    await installFixture(latest, releasePath);
    await writeFile(path.join(releasePath, "release.json"), JSON.stringify(latest));
    await writeFile(path.join(root, "state.json"), JSON.stringify({
      schemaVersion: 1,
      activeReleaseId: latest.releaseId,
      badReleases: []
    }));

    const resolved = await createManager(root, async () => latest).prepareForLaunch();

    expect(resolved.releaseId).toBe(latest.releaseId);
    expect(resolved.probation).toBe(false);
    expect(JSON.parse(await readFile(path.join(releasePath, "runtime-environment.json"), "utf8")))
      .toEqual({ schemaVersion: 1, environment: "prod" });
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")))
      .toMatchObject({ schemaVersion: 2, environment: "prod", activeReleaseId: latest.releaseId });
  });

  test("defers an interrupted candidate on the next process start instead of retrying it automatically", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-interrupted-candidate-"));
    temporaryDirectories.push(root);
    let latest = release("electron-runtime-v1-cccccccccccccccccccccccccccccccc", 4, 4);
    const manager = createManager(root, async () => latest);
    const stable = await manager.prepareForLaunch();
    await manager.completeCandidate();
    latest = release("electron-runtime-v1-dddddddddddddddddddddddddddddddd", 5, 4);
    await manager.stageLatest();
    const attempted = await manager.prepareForLaunch();
    expect(attempted.releaseId).toBe(latest.releaseId);

    const recovered = await createManager(root, async () => latest).prepareForLaunch();

    expect(recovered.releaseId).toBe(stable.releaseId);
    expect(recovered.probation).toBe(false);
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
      badReleases: unknown[];
      deferredReleases: Array<{ releaseId: string; code: string }>;
    };
    expect(state.badReleases).toEqual([]);
    expect(state.deferredReleases).toContainEqual(expect.objectContaining({
      releaseId: latest.releaseId,
      code: "CANDIDATE_START_INTERRUPTED"
    }));
  });

  test("reloads the current environment once without clearing Bad until the candidate is healthy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-manual-reload-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", 6, 6);
    const installed: string[] = [];
    const manager = createManager(root, async () => latest, installed);
    const candidate = await manager.prepareForLaunch();
    await writeFile(
      path.join(root, "releases", candidate.releaseId, "release.json"),
      "{}"
    );
    await expect(manager.prepareForLaunch()).rejects.toBeInstanceOf(BadRuntimeReleaseBlockedError);
    await mkdir(path.join(root, "downloads"), { recursive: true });
    await writeFile(path.join(root, "downloads", `${latest.artifacts.harness.sha256}.tar.zst`), "stale harness");
    await writeFile(path.join(root, "downloads", `${latest.artifacts.requiredPlugin.sha256}.tar.zst`), "stale plugin");

    const reloaded = await manager.reloadCurrentEnvironment();

    expect(reloaded.releaseId).toBe(latest.releaseId);
    expect(installed).toEqual([latest.releaseId, latest.releaseId]);
    const beforeHealth = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
      candidateReleaseId?: string;
      badReleases: Array<{ releaseId: string }>;
    };
    expect(beforeHealth.candidateReleaseId).toBe(latest.releaseId);
    expect(beforeHealth.badReleases).toContainEqual(expect.objectContaining({ releaseId: latest.releaseId }));

    await manager.completeCandidate();

    const healthy = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
      activeReleaseId?: string;
      badReleases: Array<{ releaseId: string }>;
    };
    expect(healthy.activeReleaseId).toBe(latest.releaseId);
    expect(healthy.badReleases).toEqual([]);
  });

  test("keeps the current environment blocked and reloadable when a manual download retry fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-manual-reload-failure-"));
    temporaryDirectories.push(root);
    const latest = release("electron-runtime-v1-ffffffffffffffffffffffffffffffff", 7, 7);
    let failInstall = false;
    const manager = new ElectronRuntimeManager({
      root,
      environment: "test",
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: async (manifest, stagingPath) => {
        if (failInstall) throw new Error("temporary OSS failure");
        await installFixture(manifest, stagingPath);
      },
      validateRelease: async () => undefined
    });
    const candidate = await manager.prepareForLaunch();
    await writeFile(path.join(candidate.releasePath, "release.json"), "{}");
    await expect(manager.prepareForLaunch()).rejects.toBeInstanceOf(BadRuntimeReleaseBlockedError);
    failInstall = true;

    await expect(manager.reloadCurrentEnvironment()).rejects.toMatchObject({
      name: "BadRuntimeReleaseBlockedError",
      showReloadRuntimeAction: true,
      environment: "test"
    });
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
      badReleases: Array<{ releaseId: string }>;
    };
    expect(state.badReleases).toContainEqual(expect.objectContaining({ releaseId: latest.releaseId }));
  });

  test("reloads only runtime code without touching current or other environment user data", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-data-isolation-"));
    temporaryDirectories.push(root);
    const productionUserData = path.join(root, "Arkme Harness");
    const testUserData = path.join(root, "Arkme Harness Test");
    const productionData = path.join(productionUserData, "dsh", "arkme-self", "marketplace-extension.json");
    const testData = path.join(testUserData, "dsh", "arkme-self", "draft.json");
    const testSettings = path.join(testUserData, "settings.json");
    await mkdir(path.dirname(productionData), { recursive: true });
    await mkdir(path.dirname(testData), { recursive: true });
    await Promise.all([
      writeFile(productionData, "production marketplace plugin"),
      writeFile(testData, "test draft"),
      writeFile(testSettings, "test settings")
    ]);
    const before = await Promise.all([productionData, testData, testSettings].map(async file => ({
      content: await readFile(file, "utf8"),
      mtimeMs: (await stat(file)).mtimeMs
    })));
    const latest = release("electron-runtime-v1-abababababababababababababababab", 8, 8);
    const manager = new ElectronRuntimeManager({
      root: path.join(testUserData, "runtime-manager", "electron-v1"),
      environment: "test",
      manifestContext,
      fetchManifest: async () => latest,
      installRelease: installFixture,
      validateRelease: async () => undefined
    });
    const candidate = await manager.prepareForLaunch();
    await writeFile(path.join(candidate.releasePath, "release.json"), "{}");
    await expect(manager.prepareForLaunch()).rejects.toBeInstanceOf(BadRuntimeReleaseBlockedError);

    await manager.reloadCurrentEnvironment();
    await manager.completeCandidate();

    const after = await Promise.all([productionData, testData, testSettings].map(async file => ({
      content: await readFile(file, "utf8"),
      mtimeMs: (await stat(file)).mtimeMs
    })));
    expect(after).toEqual(before);
    await expect(access(path.join(productionUserData, "runtime-manager"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});


describe("manual runtime reset", () => {
  test("records the current Profile recovery key for the reset candidate", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-profile-key-")); temporaryDirectories.push(root);
    const latest = release("unused", 1, 1);
    let key = "a".repeat(64);
    const manager = new ElectronRuntimeManager({
      root, environment: "prod", manifestContext, fetchManifest: async () => latest,
      installRelease: installFixture, validateRelease: async () => undefined,
      profileRecoveryKey: async () => key
    });
    await manager.prepareForLaunch(); await manager.completeCandidate();
    key = "b".repeat(64);
    await manager.resetCurrentEnvironment();
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    expect(state.profileRecoveryAttempts).toEqual([{releaseId: latest.releaseId, key}]);
    expect(state.candidateAttemptedAt).toEqual(expect.any(String));
  });

  test.each(["prod", "test"] as const)("rebuilds an active %s release and preserves all user data and the other environment", async environment => {
    const home = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-data-"));
    temporaryDirectories.push(home);
    const userData = path.join(home, environment === "prod" ? "Arkme Harness" : "Arkme Harness Test");
    const root = path.join(userData, "runtime-manager", "electron-v1", "cache-epoch-1");
    const latest = release("unused", 3, 3);
    let installs = 0;
    const manager = new ElectronRuntimeManager({
      root, environment, manifestContext, fetchManifest: async () => latest,
      installRelease: async (manifest, staging) => { installs++; await installFixture(manifest, staging); },
      validateRelease: async () => undefined
    });
    const active = await manager.prepareForLaunch();
    await manager.completeCandidate();
    await writeFile(dshEntry(root, active.releaseId), "damaged runtime");
    const sentinels = [
      "dsh-containers/account/dsh/arkme-self/conversation.db",
      "dsh-containers/account/dsh/arkme-self/files/attachment.bin",
      "dsh-containers/account/dsh/profiles/web/node_modules/custom-plugin/index.js",
      "workspace/document.txt", "settings.json", "dsh-account-scopes.json",
      "runtime-data-transactions/journal.json", "runtime-data-identities.json", "logs/desktop-startup.log",
      "runtime-manager/electron-v1/cache-epoch-0/keep"
    ].map(file => path.join(userData, file));
    sentinels.push(path.join(home, environment === "prod" ? "Arkme Harness Test" : "Arkme Harness", "runtime-manager/electron-v1/cache-epoch-1/keep"));
    for (const file of sentinels) { await mkdir(path.dirname(file), {recursive: true}); await writeFile(file, "user-owned bytes"); }
    const before = await Promise.all(sentinels.map(async file => ({ bytes: await readFile(file), mtime: (await stat(file)).mtimeMs })));
    await mkdir(path.join(root, "downloads"), {recursive: true});
    await writeFile(path.join(root, "downloads", "obsolete.tar.zst"), "cached");
    await mkdir(path.join(root, "releases", "obsolete"), {recursive: true});

    const reset = await manager.resetCurrentEnvironment();

    expect(reset.probation).toBe(true);
    expect(installs).toBe(2);
    expect(await readFile(dshEntry(root, active.releaseId), "utf8")).toBe("dsh");
    await expect(access(path.join(root, "downloads", "obsolete.tar.zst"))).rejects.toMatchObject({code: "ENOENT"});
    await expect(access(path.join(root, "releases", "obsolete"))).rejects.toMatchObject({code: "ENOENT"});
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8"))).toMatchObject({candidateReleaseId: latest.releaseId, badReleases: [], deferredReleases: []});
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")).activeReleaseId).toBeUndefined();
    expect(await Promise.all(sentinels.map(async file => ({ bytes: await readFile(file), mtime: (await stat(file)).mtimeMs })))).toEqual(before);
  });

  test("waits for a background install, coalesces resets and blocks new staging until reset finishes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-concurrent-")); temporaryDirectories.push(root);
    let next = release("unused", 1, 1);
    let unblock!: () => void;
    let started!: () => void;
    const installing = new Promise<void>(resolve => { started = resolve; });
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    let installs = 0;
    const manager = new ElectronRuntimeManager({
      root, environment: "prod", manifestContext, fetchManifest: async () => next,
      installRelease: async (manifest, staging) => {
        installs++;
        if (installs === 2) { started(); await blocked; }
        await installFixture(manifest, staging);
      }, validateRelease: async () => undefined
    });
    await manager.prepareForLaunch(); await manager.completeCandidate();
    next = release("unused", 2, 2);
    const background = manager.stageLatest(); await installing;
    const reset = manager.resetCurrentEnvironment();
    expect(manager.resetCurrentEnvironment()).toBe(reset);
    const duringReset = manager.stageLatest();
    unblock();
    await background; await reset;
    expect(await duringReset).toBe("deferred");
    expect(installs).toBe(3);
    expect(await manager.prepareForLaunch()).toMatchObject({probation: true, releaseId: next.releaseId});
  });

  test("rejects a downgrade before changing the active runtime", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-baseline-")); temporaryDirectories.push(root);
    let latest = release("unused", 2, 2);
    const manager = createManager(root, async () => latest);
    await manager.prepareForLaunch(); await manager.completeCandidate();
    const before = await readFile(path.join(root, "state.json"), "utf8");
    latest = release("unused", 1, 1);
    await expect(manager.resetCurrentEnvironment()).rejects.toMatchObject({code: "RECOVERY_BASELINE_CODE_REGRESSION"});
    expect(await readFile(path.join(root, "state.json"), "utf8")).toBe(before);
  });

  test("removes cache links without following them into user data", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-links-")); temporaryDirectories.push(root);
    const manager = createManager(path.join(root, "cache"), async () => release("unused", 1, 1));
    await manager.prepareForLaunch(); await manager.completeCandidate();
    const data = path.join(root, "data"); await mkdir(data);
    await writeFile(path.join(data, "session.db"), "keep");
    await symlink(data, path.join(root, "cache", "releases", "linked-data"), "junction");
    await manager.resetCurrentEnvironment();
    expect(await readFile(path.join(data, "session.db"), "utf8")).toBe("keep");
  });

  test("refuses a linked cache root without changing its target", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-root-link-")); temporaryDirectories.push(root);
    const target = path.join(root, "user-owned"); await mkdir(target);
    await writeFile(path.join(target, "session.db"), "keep");
    const linked = path.join(root, "cache"); await symlink(target, linked, "junction");
    const manager = createManager(linked, async () => release("unused", 1, 1));
    await expect(manager.resetCurrentEnvironment()).rejects.toThrow("linked runtime cache root");
    expect(await readFile(path.join(target, "session.db"), "utf8")).toBe("keep");
  });

  test("a manifest failure leaves the old release and cache state intact", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-offline-")); temporaryDirectories.push(root);
    let offline = false;
    const manager = createManager(root, async () => { if (offline) throw new Error("offline"); return release("unused", 1, 1); });
    const active = await manager.prepareForLaunch(); await manager.completeCandidate();
    const before = await readFile(path.join(root, "state.json")); offline = true;
    await expect(manager.resetCurrentEnvironment()).rejects.toThrow("offline");
    expect(await readFile(path.join(root, "state.json"))).toEqual(before);
    expect(await readFile(dshEntry(root, active.releaseId), "utf8")).toBe("dsh");
  });

  test("allows another reset after download failure without restoring the damaged active release", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-reset-retry-")); temporaryDirectories.push(root);
    const latest = release("unused", 1, 1); let fail = false;
    const manager = new ElectronRuntimeManager({
      root, environment: "prod", manifestContext, fetchManifest: async () => latest,
      installRelease: async (manifest, staging) => { if (fail) throw new Error("network unavailable"); await installFixture(manifest, staging); },
      validateRelease: async () => undefined
    });
    await manager.prepareForLaunch(); await manager.completeCandidate(); fail = true;
    await expect(manager.resetCurrentEnvironment()).rejects.toThrow("network unavailable");
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")).activeReleaseId).toBeUndefined();
    fail = false;
    expect(await manager.resetCurrentEnvironment()).toMatchObject({releaseId: latest.releaseId, probation: true});
  });
});


describe("runtime acquisition recovery", () => {
  test("resumes a failed install after restart without fetching a second manifest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-acquisition-offline-"));
    temporaryDirectories.push(root);
    const target = release("unused", 2, 3);
    const first = new ElectronRuntimeManager({
      root, environment: "prod", manifestContext,
      fetchManifest: async () => target,
      installRelease: async () => { throw new Error("connection lost after downloads"); },
      validateRelease: async () => undefined
    });
    await expect(first.prepareForLaunch()).rejects.toThrow("connection lost");
    const second = createManager(root, async () => { throw new Error("offline manifest request"); });
    const result = await second.prepareForLaunch();
    expect(result.releaseId).toBe(target.releaseId);
    expect(result.probation).toBe(true);
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")).badReleases).toEqual([]);
    await second.completeCandidate();
    await expect(access(path.join(root, "acquisition.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("does not retry a definitively bad acquisition forever", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-acquisition-bad-"));
    temporaryDirectories.push(root);
    const bad = release("unused", 2, 2);
    const next = release("unused", 3, 3);
    const first = new ElectronRuntimeManager({
      root, environment: "prod", manifestContext,
      fetchManifest: async () => bad,
      installRelease: async () => { throw new RuntimeArtifactValidationError("ARTIFACT_DIGEST_MISMATCH", "bad bytes"); },
      validateRelease: async () => undefined
    });
    await expect(first.prepareForLaunch()).rejects.toThrow();
    expect((await createManager(root, async () => next).prepareForLaunch()).releaseId).toBe(next.releaseId);
  });

  test("leaves acquisition downloads referenced while an unrelated candidate completes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-acquisition-retain-"));
    temporaryDirectories.push(root);
    const active = release("unused", 1, 1);
    const candidate = release("unused", 2, 2);
    let next = active;
    const manager = new ElectronRuntimeManager({
      root, environment: "prod", manifestContext,
      fetchManifest: async () => next,
      installRelease: async (manifest, staging) => {
        if (manifest.releaseId === candidate.releaseId) {
          await mkdir(path.join(root, "downloads"), { recursive: true });
          await writeFile(path.join(root, "downloads", `${manifest.artifacts.harness.sha256}.tar.zst.part`), "partial");
          throw new Error("network unavailable");
        }
        await installFixture(manifest, staging);
      },
      validateRelease: async () => undefined
    });
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    next = candidate;
    await expect(manager.stageLatest()).rejects.toThrow("network unavailable");
    // A subsequent bootstrap uses the working active immediately, preserving the resumable update.
    expect((await manager.prepareForLaunch()).releaseId).toBe(active.releaseId);
    expect(await readFile(path.join(root, "downloads", `${candidate.artifacts.harness.sha256}.tar.zst.part`), "utf8")).toBe("partial");
  });
});


describe("cache epoch isolation", () => {
  test("does not launch legacy active or fallback state offline and leaves its files intact", async () => {
    const userData = await mkdtemp(path.join(os.tmpdir(), "runtime-cache-epoch-"));
    temporaryDirectories.push(userData);
    const oldRoot = path.join(userData, "runtime-manager", "electron-v1");
    const legacy = release("unused", 1, 1);
    const old = createManager(oldRoot, async () => legacy);
    await old.prepareForLaunch();
    await old.completeCandidate();
    const oldState = await readFile(path.join(oldRoot, "state.json"), "utf8");
    const { resolveRuntimeCacheRoot, readPreviousRuntimeBaseline } = await import("../src/runtime/cache-epoch.js");
    const newRoot = resolveRuntimeCacheRoot(userData);
    const baseline = await readPreviousRuntimeBaseline(userData, "prod", manifestContext);
    expect(baseline?.releaseId).toBe(legacy.releaseId);
    await expect(createManager(newRoot, async () => { throw new Error("offline"); }).prepareForLaunch()).rejects.toThrow("offline");
    expect(await readFile(path.join(oldRoot, "state.json"), "utf8")).toBe(oldState);
    await expect(access(dshEntry(oldRoot, legacy.releaseId))).resolves.toBeUndefined();
    const fresh = createManager(newRoot, async () => release("unused", 2, 2));
    await fresh.prepareForLaunch();
    await fresh.completeCandidate();
    expect((await createManager(newRoot, async () => { throw new Error("offline"); }).prepareForLaunch()).manifest.artifacts.harness.versionCode).toBe(2);
  });

  test("does not import another environment's previous component baseline", async () => {
    const userData = await mkdtemp(path.join(os.tmpdir(), "runtime-cache-environment-"));
    temporaryDirectories.push(userData);
    const oldRoot = path.join(userData, "runtime-manager", "electron-v1");
    const old = createManager(oldRoot, async () => release("unused", 1, 1));
    await old.prepareForLaunch(); await old.completeCandidate();
    const { readPreviousRuntimeBaseline } = await import("../src/runtime/cache-epoch.js");
    expect(await readPreviousRuntimeBaseline(userData, "test", manifestContext)).toBeUndefined();
  });
});

describe('committed candidate recovery and lazy Code baseline', () => {
  test('committed decision promotes the exact attempted local candidate before bootstrap rollback', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-committed-recovery-')); temporaryDirectories.push(root);
    const target = release('unused', 2, 2);
    const first = createManager(root, async () => target);
    await first.prepareForLaunch();
    const resumed = createManager(root, async () => {throw new Error('offline');});
    await resumed.recoverCommittedCandidate(target.releaseId);
    expect((await resumed.prepareForLaunch()).probation).toBe(false);
    await expect(resumed.recoverCommittedCandidate(target.releaseId)).resolves.toBeUndefined();
    await expect(resumed.recoverCommittedCandidate(release('unused',3,3).releaseId)).rejects.toThrow();
  });

  test.each([[1, 2], [3, 1]])('rejects initial Code regression %s/%s before installing', async (harness, plugin) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-initial-baseline-')); temporaryDirectories.push(root);
    let installed = false;
    const manager = new ElectronRuntimeManager({root,environment:'prod',manifestContext,
      readInitialBaseline:async () => release('unused',2,2),
      fetchManifest:async () => release('unused',harness,plugin),
      installRelease:async () => {installed=true;},validateRelease:async()=>undefined});
    await expect(manager.prepareForLaunch()).rejects.toThrow('Code');
    expect(installed).toBe(false);
  });

  test('reads initial baseline only when no usable local release or acquisition exists', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-lazy-baseline-')); temporaryDirectories.push(root);
    let reads = 0;
    const target=release('unused',2,2);
    const first = new ElectronRuntimeManager({root,environment:'prod',manifestContext,
      readInitialBaseline:async()=>{reads++;return target;},fetchManifest:async baseline=>{expect(baseline?.releaseId).toBe(target.releaseId);return target;},
      installRelease:async()=>{throw new Error('interrupted');},validateRelease:async()=>undefined});
    await expect(first.prepareForLaunch()).rejects.toThrow('interrupted');
    expect(reads).toBe(1);
    const resumed = new ElectronRuntimeManager({root,environment:'prod',manifestContext,
      readInitialBaseline:async()=>{throw new Error('must remain lazy');},fetchManifest:async()=>{throw new Error('offline');},
      installRelease:installFixture,validateRelease:async()=>undefined});
    await resumed.prepareForLaunch(); await resumed.completeCandidate();
    expect((await resumed.prepareForLaunch()).probation).toBe(false);
  });
});

test.each(['interrupted','manual'] as const)('retries a complete fresh-epoch %s candidate offline without a fallback', async mode => {
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-offline-trial-'));temporaryDirectories.push(root);
 const target=release('unused',2,2);const first=createManager(root,async()=>target);
 await first.prepareForLaunch();
 if(mode==='manual') await first.rollbackCandidate({phase:'harness-start',scope:'unknown',code:'START_FAILED',reason:'local startup failed'});
 const next=createManager(root,async()=>{throw new Error('must not fetch');});
 const recovered=await next.prepareForLaunch();
 expect(recovered.releaseId).toBe(target.releaseId);expect(recovered.probation).toBe(true);
});

describe('manual recovery from a failed acquisition', () => {
  async function failedAcquisition(code = 'RUNTIME_START_FAILED', reason = 'local startup failed') {
    const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-failed-acquisition-'));
    temporaryDirectories.push(root);
    const old = release('old', 2, 2);
    const first = createManager(root, async () => old);
    await first.prepareForLaunch();
    await first.rollbackCandidate({ phase: 'harness-start', scope: 'unknown', code, reason });
    return {root, old};
  }

  test('manual retry refreshes the failed pair with its Code baseline and preserves downloaded Harness bytes', async () => {
    const {root, old} = await failedAcquisition();
    const next = release('new', 2, 3);
    const cached = path.join(root, 'downloads', `${old.artifacts.harness.sha256}.tar.zst`);
    await writeFile(cached, 'cached Harness');
    const fetch = vi.fn(async () => next);
    const manager = createManager(root, fetch);
    const [a, b] = await Promise.all([
      manager.prepareForLaunch(undefined, {manualRetry: true}),
      manager.prepareForLaunch(undefined, {manualRetry: true})
    ]);
    expect(a.releaseId).toBe(next.releaseId);
    expect(b.releaseId).toBe(next.releaseId);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(old);
    expect(await readFile(cached, 'utf8')).toBe('cached Harness');
    expect(JSON.parse(await readFile(path.join(root, 'acquisition.json'), 'utf8')).manifest.releaseId).toBe(next.releaseId);
  });

  test('offline manual retry retains the old acquisition, files and failure record', async () => {
    const {root} = await failedAcquisition();
    const before = await readFile(path.join(root, 'acquisition.json'), 'utf8');
    const state = await readFile(path.join(root, 'state.json'), 'utf8');
    const manager = createManager(root, async () => {throw new Error('offline');});
    await expect(manager.prepareForLaunch(undefined, {manualRetry: true})).rejects.toThrow('offline');
    expect(await readFile(path.join(root, 'acquisition.json'), 'utf8')).toBe(before);
    expect(await readFile(path.join(root, 'state.json'), 'utf8')).toBe(state);
  });

  test('rejects a component Code regression without replacing the acquisition', async () => {
    const {root} = await failedAcquisition();
    const before = await readFile(path.join(root, 'acquisition.json'), 'utf8');
    const manager = createManager(root, async () => release('regressed', 1, 3));
    await expect(manager.prepareForLaunch(undefined, {manualRetry: true})).rejects.toThrow('Code');
    expect(await readFile(path.join(root, 'acquisition.json'), 'utf8')).toBe(before);
  });

  test.each(['PLUGIN_DESKTOP_READINESS_UNSUPPORTED', 'RUNTIME_START_FAILED'])('does not relaunch the same incompatible pair (%s)', async code => {
    const reason = 'Required plugin does not support desktop Harness readiness v1';
    const {root, old} = await failedAcquisition(code, reason);
    const installed: string[] = [];
    const fetch = vi.fn(async () => old);
    const manager = createManager(root, fetch, installed);
    await expect(manager.prepareForLaunch(undefined, {manualRetry: true})).rejects.toThrow(reason);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(old);
    expect(installed).toEqual([]);
    expect(JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8')).candidateReleaseId).toBeUndefined();
  });

  test('background checks with no active release skip without fetching or claiming current', async () => {
    const {root} = await failedAcquisition();
    const fetch = vi.fn(async () => release('new', 2, 3));
    await expect(createManager(root, fetch).stageLatest()).resolves.toBe('no-active');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('manual retry still resumes an unfinished install locally without refreshing the manifest', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-partial-manual-'));
    temporaryDirectories.push(root);
    const old = release('old', 2, 2);
    const first = new ElectronRuntimeManager({root, environment: 'prod', manifestContext,
      fetchManifest: async () => old, installRelease: async () => {throw new Error('download interrupted');},
      validateRelease: async () => undefined});
    await expect(first.prepareForLaunch()).rejects.toThrow('download interrupted');
    const fetch = vi.fn(async () => {throw new Error('must stay offline');});
    await expect(createManager(root, fetch).prepareForLaunch(undefined, {manualRetry: true})).resolves.toMatchObject({releaseId: old.releaseId});
    expect(fetch).not.toHaveBeenCalled();
  });
});


describe("Profile core isolation recovery", () => {
  const reason = 'dsh: disabling profile plugin row "llm": Plugin @deepseek-ai/dsh-llm@0.1.0-rc.6 is incompatible with dsh 0.2.1-rc.2';
  test("retries a historically deferred pair once per policy/Profile key, preserves history and persists the limit across restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-profile-core-retry-")); temporaryDirectories.push(root);
    const old = release("old", 1, 1); const next = release("next", 2, 2);
    let latest = old;
    const legacy = createManager(root, async () => latest);
    await legacy.prepareForLaunch(); await legacy.completeCandidate();
    latest = next;
    await legacy.stageLatest(); await legacy.prepareForLaunch();
    await legacy.rollbackCandidate({phase: "unknown", scope: "unknown", code: "RUNTIME_START_FAILED", reason});
    let key = "a".repeat(64);
    const fixed = createManager(root, async () => latest, [], async () => key);
    expect(await fixed.stageLatest()).toBe("staged");
    expect((await fixed.prepareForLaunch()).releaseId).toBe(next.releaseId);
    await fixed.rollbackCandidate({phase: "unknown", scope: "unknown", code: "RUNTIME_START_FAILED", reason});
    expect(await createManager(root, async () => latest, [], async () => key).stageLatest()).toBe("deferred");
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    expect(state.launchFailures.filter((x: {releaseId: string}) => x.releaseId === next.releaseId)).toHaveLength(2);
    expect(state.activeReleaseId).toBe(old.releaseId);
    key = "b".repeat(64); // A repaired/upgraded third-party plugin changes the Profile key.
    const repaired = createManager(root, async () => latest, [], async () => key);
    expect(await repaired.stageLatest()).toBe("staged");
    await repaired.prepareForLaunch(); await repaired.completeCandidate();
    expect(await repaired.stageLatest()).toBe("current");
  });

  test.each(["insufficient disk capacity for runtime data snapshot", "Required plugin does not support desktop Harness readiness v1"])("does not clear unrelated deferred failures: %s", async reason => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-unrelated-retry-")); temporaryDirectories.push(root);
    const old = release("old", 1, 1); const next = release("next", 2, 2); let latest = old;
    const manager = createManager(root, async () => latest, [], async () => "a".repeat(64));
    await manager.prepareForLaunch(); await manager.completeCandidate(); latest = next;
    await manager.stageLatest(); await manager.prepareForLaunch();
    await manager.rollbackCandidate({phase: "unknown", scope: "unknown", code: "RUNTIME_START_FAILED", reason});
    expect(await manager.stageLatest()).toBe("deferred");
  });
});


test("records the Profile key on the first real trial and reopens only changed Profile failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-first-profile-trial-")); temporaryDirectories.push(root);
  const old = release("old", 1, 1), next = release("next", 2, 2); let latest = old;
  let key = "a".repeat(64);
  const manager = createManager(root, async () => latest, [], async () => key);
  await manager.prepareForLaunch(); await manager.completeCandidate(); latest = next;
  await manager.stageLatest(); await manager.prepareForLaunch();
  const coreReason = 'dsh: disabling profile plugin row "llm": Plugin @deepseek-ai/dsh-llm@0.1.0-rc.6 is incompatible with dsh 0.2.1-rc.2';
  await manager.rollbackCandidate({phase:"unknown",scope:"unknown",code:"RUNTIME_START_FAILED",reason:coreReason});
  expect(await manager.stageLatest()).toBe("deferred");
  key = "b".repeat(64);
  expect(await manager.stageLatest()).toBe("staged");
  // The Profile can change between staging and actual launch. Reserve the actual trial key.
  key = "c".repeat(64);
  await manager.prepareForLaunch();
  await manager.rollbackCandidate({phase:"harness-start",scope:"profile",code:"PROFILE_EXTENSION_START_FAILED",reason:"failed to import loader entry other-extension"});
  const resumed = createManager(root, async () => latest, [], async () => key);
  expect(await resumed.stageLatest()).toBe("deferred");
  key = "b".repeat(64); // It was staged but never trialled with this Profile.
  expect(await resumed.stageLatest()).toBe("staged");
  await resumed.prepareForLaunch();
  await resumed.rollbackCandidate({phase:"unknown",scope:"environment",code:"RUNTIME_START_FAILED",reason:"insufficient disk capacity for runtime data snapshot"});
  key = "d".repeat(64);
  expect(await resumed.stageLatest()).toBe("deferred");
});

describe("On-demand Harness provisioning lifecycle", () => {
  async function installPluginOnlyFixture(manifest: ElectronRuntimeManifest, stagingPath: string): Promise<void> {
    const pluginDir = path.join(stagingPath, "plugin");
    await mkdir(path.join(pluginDir, "lib"), { recursive: true });
    await writeFile(path.join(pluginDir, "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: manifest.artifacts.requiredPlugin.version }));
    await writeFile(path.join(pluginDir, "lib", "index.js"), "plugin");
    await writeFile(path.join(pluginDir, "lib", "standalone-core.js"), "core");
    await writeFile(path.join(stagingPath, "plugin-install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
  }

  async function installHarnessIntoFixture(manifest: ElectronRuntimeManifest, releasePath: string, stagingPath: string): Promise<void> {
    await installFixture(manifest, stagingPath);
    await writeFile(path.join(stagingPath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
    const { rename } = await import("node:fs/promises");
    await rm(path.join(releasePath, "harness"), { recursive: true, force: true });
    await rename(path.join(stagingPath, "harness"), path.join(releasePath, "harness"));
    await rename(path.join(stagingPath, "install-receipt.json"), path.join(releasePath, "install-receipt.json"));
  }

  test("first install downloads plugin-only, upgrades in-place on demand, clears stale un-harnessed candidate, and stays full afterwards", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-ondemand-harness-"));
    temporaryDirectories.push(root);
    const v1 = release("v1", 1, 1);
    const v2 = release("v2", 1, 2);
    const v3 = release("v3", 2, 3);
    let latest = v1;
    const ops: string[] = [];

    const createOnDemandManager = () => new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      preferPluginOnlyInstall: true,
      fetchManifest: async () => latest,
      installRelease: async (manifest, stagingPath) => {
        ops.push(`full:${manifest.releaseId}`);
        await installFixture(manifest, stagingPath);
        await writeFile(path.join(stagingPath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
      },
      installPluginOnly: async (manifest, stagingPath) => {
        ops.push(`plugin-only:${manifest.releaseId}`);
        await installPluginOnlyFixture(manifest, stagingPath);
      },
      installHarnessIntoRelease: async (manifest, releasePath, stagingPath) => {
        ops.push(`harness-only:${manifest.releaseId}`);
        await installHarnessIntoFixture(manifest, releasePath, stagingPath);
      },
      validateRelease: async () => undefined,
      validatePluginOnly: async () => undefined
    });

    // 1. Fresh install -> plugin-only (zero Harness download)
    const manager = createOnDemandManager();
    const first = await manager.prepareForLaunch();
    expect(first.releaseId).toBe(v1.releaseId);
    expect(first.harnessInstalled).toBe(false);
    expect(first.standalonePluginPath).toBe(path.join(root, "releases", v1.releaseId, "plugin"));
    expect(ops).toEqual([`plugin-only:${v1.releaseId}`]);
    await manager.completeCandidate();

    // 2. Background update while Harness is still not installed -> stages v2 as plugin-only
    latest = v2;
    expect(await manager.stageLatest()).toBe("staged");
    expect(ops).toEqual([`plugin-only:${v1.releaseId}`, `plugin-only:${v2.releaseId}`]);

    // 3. User manually clicks to install Harness on active v1!
    // Must upgrade v1 in-place, preserve standalonePluginPath, mark harnessProvisioned=true, and drop stale un-harnessed candidate v2!
    const upgraded = await manager.ensureHarnessInstalled(v1.releaseId);
    expect(upgraded.releaseId).toBe(v1.releaseId);
    expect(upgraded.harnessInstalled).toBe(true);
    expect(upgraded.standalonePluginPath).toBe(first.standalonePluginPath);
    expect(ops).toEqual([
      `plugin-only:${v1.releaseId}`,
      `plugin-only:${v2.releaseId}`,
      `harness-only:${v1.releaseId}`
    ]);

    const stateAfterProvision = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    expect(stateAfterProvision.harnessProvisioned).toBe(true);
    expect(stateAfterProvision.candidateReleaseId).toBeUndefined();

    // 4. Next cold launch resolves v1 with harnessInstalled=true (restoring 2.2s automatic background warmup!)
    const restarted = createOnDemandManager();
    const nextBoot = await restarted.prepareForLaunch();
    expect(nextBoot.releaseId).toBe(v1.releaseId);
    expect(nextBoot.harnessInstalled).toBe(true);

    // 5. Subsequent background update stages v3 as a FULL release (plugin + Harness)
    latest = v3;
    expect(await restarted.stageLatest()).toBe("staged");
    expect(ops.at(-1)).toBe(`full:${v3.releaseId}`);
    const v3Launch = await restarted.prepareForLaunch();
    expect(v3Launch.releaseId).toBe(v3.releaseId);
    expect(v3Launch.harnessInstalled).toBe(true);
  });

  test("serializes concurrent stageLatest + ensureHarnessInstalled without wiping staging or clobbering harnessProvisioned", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-ondemand-race-"));
    temporaryDirectories.push(root);
    const v1 = release("v1", 1, 1);
    const v2 = release("v2", 1, 2);
    let latest = v1;
    let releaseStageInstall!: () => void;
    let stageEnteredInstall!: () => void;
    const stageInstallStarted = new Promise<void>(resolve => { stageEnteredInstall = resolve; });
    const allowStageInstallFinish = new Promise<void>(resolve => { releaseStageInstall = resolve; });
    const modes: string[] = [];

    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      preferPluginOnlyInstall: true,
      fetchManifest: async () => latest,
      installRelease: async (manifest, stagingPath) => {
        modes.push(`full:${manifest.releaseId}`);
        await installFixture(manifest, stagingPath);
        await writeFile(path.join(stagingPath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
      },
      installPluginOnly: async (manifest, stagingPath) => {
        modes.push(`plugin-only:${manifest.releaseId}`);
        if (manifest.releaseId === v2.releaseId) {
          stageEnteredInstall();
          await allowStageInstallFinish;
        }
        await installPluginOnlyFixture(manifest, stagingPath);
      },
      installHarnessIntoRelease: async (manifest, releasePath, stagingPath) => {
        modes.push(`harness-only:${manifest.releaseId}`);
        await installHarnessIntoFixture(manifest, releasePath, stagingPath);
      },
      validateRelease: async () => undefined,
      validatePluginOnly: async () => undefined
    });

    const first = await manager.prepareForLaunch();
    expect(first.harnessInstalled).toBe(false);
    await manager.completeCandidate();

    // Start background stageLatest(v2) in plugin-only mode and pause mid-install.
    latest = v2;
    const stagePromise = manager.stageLatest();
    await stageInstallStarted;

    // While stageLatest(v2) is mid-install, user provisions Harness on v1!
    const provisioned = await manager.ensureHarnessInstalled(v1.releaseId);
    expect(provisioned.harnessInstalled).toBe(true);
    // While ensureHarnessInstalled is running or after it finishes, another stageLatest during install would defer.
    releaseStageInstall();
    const stageResult = await stagePromise;
    expect(stageResult).toBe("deferred");

    // Monotonic harnessProvisioned MUST remain true and v2 must NOT have been staged as plugin-only.
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    expect(state.harnessProvisioned).toBe(true);
    expect(state.candidateReleaseId).toBeUndefined();

    // Next background check now stages v2 as a FULL release!
    expect(await manager.stageLatest()).toBe("staged");
    expect(modes.at(-1)).toBe(`full:${v2.releaseId}`);
  });

  test("verifies plugin-install-receipt whenever dual-receipt resolveRelease selects standalone plugin/, preserves harnessProvisioned on reset, and supports lazy candidate deferral", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-ondemand-verify-reset-"));
    temporaryDirectories.push(root);
    const v1 = release("v1", 1, 1);
    const v2 = release("v2", 1, 2);
    let latest = v1;
    let fullChecks = 0;
    let pluginChecks = 0;
    let failPluginValidation = false;

    const createManager = () => new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      preferPluginOnlyInstall: true,
      fetchManifest: async () => latest,
      installRelease: async (manifest, stagingPath) => {
        await installFixture(manifest, stagingPath);
        await writeFile(path.join(stagingPath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
      },
      installPluginOnly: async (manifest, stagingPath) => {
        await installPluginOnlyFixture(manifest, stagingPath);
      },
      installHarnessIntoRelease: async (manifest, releasePath, stagingPath) => {
        await installHarnessIntoFixture(manifest, releasePath, stagingPath);
      },
      validateRelease: async () => { fullChecks += 1; },
      validatePluginOnly: async () => {
        pluginChecks += 1;
        if (failPluginValidation) {
          throw new RuntimeArtifactValidationError("INTEGRITY_MISMATCH", "plugin tampered");
        }
      }
    });

    const manager = createManager();
    await manager.prepareForLaunch();
    await manager.completeCandidate();
    await manager.ensureHarnessInstalled(v1.releaseId);

    // 1. Dual-receipt resolution MUST validate BOTH full receipt AND plugin receipt (Finding #2).
    fullChecks = 0;
    pluginChecks = 0;
    const bootWithBothReceipts = await createManager().prepareForLaunch();
    expect(bootWithBothReceipts.harnessInstalled).toBe(true);
    expect(bootWithBothReceipts.standalonePluginPath).toBe(path.join(root, "releases", v1.releaseId, "plugin"));
    expect(fullChecks).toBe(1);
    expect(pluginChecks).toBe(1);

    // Tampered plugin/ copy is rejected instead of executing unverified code!
    failPluginValidation = true;
    const bootAfterTamper = await createManager().prepareForLaunch();
    // Deterministic artifact error recovers by re-installing clean release (since harnessProvisioned=true -> full).
    expect(bootAfterTamper.harnessInstalled).toBe(true);
    await createManager().completeCandidate();
    failPluginValidation = false;

    // 2. Resetting the runtime environment preserves harnessProvisioned=true (Finding #6).
    // Even if state.json lacked harnessProvisioned (legacy full user), install-receipt.json backfills it.
    const stateBeforeReset = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    delete stateBeforeReset.harnessProvisioned;
    await writeFile(path.join(root, "state.json"), JSON.stringify(stateBeforeReset, null, 2));
    const afterReset = await createManager().resetCurrentEnvironment();
    expect(afterReset.harnessInstalled).toBe(true);
    expect(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")).harnessProvisioned).toBe(true);
    await createManager().completeCandidate();

    // 3. Lazy candidate deferral: deferCandidateTrialUntilHarnessStart prevents false rollback across restarts,
    // while beginCandidateHarnessTrial arms rollback once Harness actually starts (Finding #10).
    latest = v2;
    expect(await createManager().stageLatest()).toBe("staged");
    const lazyBoot1 = await createManager().prepareForLaunch();
    expect(lazyBoot1.releaseId).toBe(v2.releaseId);
    expect(lazyBoot1.probation).toBe(true);
    await createManager().deferCandidateTrialUntilHarnessStart(v2.releaseId);

    // Cold restart without starting Harness: v2 is STILL selected (NOT falsely rolled back to v1).
    const lazyBoot2 = await createManager().prepareForLaunch();
    expect(lazyBoot2.releaseId).toBe(v2.releaseId);
    expect(lazyBoot2.probation).toBe(true);
    await createManager().deferCandidateTrialUntilHarnessStart(v2.releaseId);

    // Now user actually starts Harness -> beginCandidateHarnessTrial sets candidateAttemptedAt;
    // simulating an abrupt crash before completeCandidate rolls back cleanly to v1 on next launch!
    await createManager().beginCandidateHarnessTrial(v2.releaseId);
    const afterCrashBoot = await createManager().prepareForLaunch();
    expect(afterCrashBoot.releaseId).toBe(v1.releaseId);
    expect(afterCrashBoot.probation).toBe(false);
  });

  test("auto-heals false INTEGRITY_RECEIPT_INVALID badReleases quarantined by v3.0.42 upgrade", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-legacy-receipt-heal-"));
    temporaryDirectories.push(root);
    const v1 = release("v1", 1, 1);

    // Simulate a production user who opened v3.0.42 after v3.0.41 staged v1 with an 11-key receipt:
    // v3.0.42 quarantined v1 in badReleases and deleted activeReleaseId without setting harnessProvisioned.
    await writeFile(path.join(root, "state.json"), `${JSON.stringify({
      schemaVersion: 2,
      environment: "prod",
      badReleases: [{
        releaseId: v1.releaseId,
        code: "INTEGRITY_RECEIPT_INVALID",
        reason: "Electron runtime installation integrity receipt is invalid",
        failedAt: "2026-12-02T06:00:00.000Z"
      }],
      deferredReleases: [],
      launchFailures: [{
        releaseId: v1.releaseId,
        phase: "verify",
        scope: "unknown",
        code: "INTEGRITY_RECEIPT_INVALID",
        reason: "Electron runtime installation integrity receipt is invalid",
        occurredAt: "2026-12-02T06:00:00.000Z",
        retryable: true
      }]
    }, null, 2)}\n`);

    const installedModes: string[] = [];
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      preferPluginOnlyInstall: true,
      manifestContext,
      fetchManifest: async () => v1,
      installRelease: async (manifest, stagingPath) => {
        installedModes.push("full");
        await installFixture(manifest, stagingPath);
        await writeFile(path.join(stagingPath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
      },
      installPluginOnly: async () => {
        installedModes.push("plugin-only");
        throw new Error("should reinstall full runtime for previously full-installed user");
      },
      validateRelease: async () => undefined,
      validatePluginOnly: async () => undefined
    });

    const launched = await manager.prepareForLaunch();
    expect(launched.releaseId).toBe(v1.releaseId);
    expect(launched.harnessInstalled).toBe(true);
    expect(installedModes).toEqual(["full"]);
    const healedState = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    expect(healedState.badReleases).toEqual([]);
    expect(healedState.harnessProvisioned).toBe(true);
  });

  test("restores Harness when v3.0.42 wiped legacy active release via INTEGRITY_RECEIPT_INVALID and fell back to plugin-only", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-legacy-receipt-plugin-only-"));
    temporaryDirectories.push(root);
    const v1 = release("v1", 1, 1);
    const v2 = release("v2", 1, 2);
    const v2Dir = path.join(root, "releases", v2.releaseId);
    await mkdir(path.join(v2Dir, "plugin", "lib"), { recursive: true });
    await writeFile(path.join(v2Dir, "plugin", "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: v2.artifacts.requiredPlugin.version }));
    await writeFile(path.join(v2Dir, "plugin", "lib", "index.js"), "plugin");
    await writeFile(path.join(v2Dir, "release.json"), JSON.stringify(v2));
    await writeFile(path.join(v2Dir, "runtime-environment.json"), JSON.stringify({ schemaVersion: 1, environment: "prod" }));
    await writeFile(path.join(v2Dir, "plugin-install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: v2.releaseId, pluginDir: "plugin", files: {} }));
    await writeFile(path.join(root, "state.json"), `${JSON.stringify({
      schemaVersion: 2,
      environment: "prod",
      activeReleaseId: v2.releaseId,
      badReleases: [],
      deferredReleases: [],
      launchFailures: [{
        releaseId: v1.releaseId,
        phase: "verify",
        scope: "artifact",
        code: "INTEGRITY_RECEIPT_INVALID",
        reason: "Electron runtime installation integrity receipt is invalid",
        occurredAt: "2026-12-02T06:00:00.000Z",
        retryable: true
      }]
    }, null, 2)}\n`);

    const harnessRestored: string[] = [];
    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      preferPluginOnlyInstall: true,
      manifestContext,
      fetchManifest: async () => v2,
      installRelease: async () => {
        throw new Error("should supplement Harness into active plugin-only release instead of full reinstall");
      },
      installHarnessIntoRelease: async (manifest, releasePath) => {
        harnessRestored.push(manifest.releaseId);
        await installFixture(manifest, releasePath);
        await writeFile(path.join(releasePath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
      },
      validateRelease: async () => undefined,
      validatePluginOnly: async () => undefined
    });

    const launched = await manager.prepareForLaunch();
    expect(launched.releaseId).toBe(v2.releaseId);
    expect(launched.harnessInstalled).toBe(true);
    expect(harnessRestored).toEqual([v2.releaseId]);
    const healedState = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    expect(healedState.harnessProvisioned).toBe(true);
  });

  test("boots directly from a v3.0.41 legacy 11-key candidate release with real runtime validator", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-legacy-receipt-boot-"));
    temporaryDirectories.push(root);
    const v1 = release("v1", 1, 1);
    const v2 = release("v2", 1, 2);

    const writeLegacyV3041Release = async (manifest: ElectronRuntimeManifest): Promise<void> => {
      const releaseDir = path.join(root, "releases", manifest.releaseId);
      const pluginTarget = manifest.artifacts.requiredPlugin.target;
      const fileContents: Record<string, string> = {
        [manifest.artifacts.harness.metadata]: JSON.stringify({
          schemaVersion: 1,
          component: "electron-harness",
          version: manifest.artifacts.harness.version,
          buildId: "legacy-3041",
          target: { os: "darwin", arch: "arm64" },
          runtime: { kind: "electron", electronVersion: "43.2.0", electronMajor: 43, modulesAbi: 148 },
          pnpmVersion: manifest.pnpmVersion
        }),
        [manifest.artifacts.harness.entry]: "dsh-bin",
        "harness/node_modules/@deepseek-ai/dsh/package.json": JSON.stringify({ name: "@deepseek-ai/dsh", version: manifest.artifacts.harness.version }),
        "harness/node_modules/pnpm/package.json": JSON.stringify({ name: "pnpm", version: manifest.pnpmVersion }),
        "harness/node_modules/pnpm/bin/pnpm.cjs": "pnpm-cli",
        "harness/node_modules/.bin/pnpm": "pnpm-shim",
        "harness/node_modules/.bin/node": "node-shim",
        [`${pluginTarget}/package.json`]: JSON.stringify({ name: "@senguoyun/dsh-arkme", version: manifest.artifacts.requiredPlugin.version }),
        [`${pluginTarget}/cordis.patch.yml`]: "plugins: {}",
        [`${pluginTarget}/lib/index.js`]: "export {};",
        [`${pluginTarget}/lib/client.js`]: "export {};"
      };
      const receiptFiles: Record<string, string> = {};
      for (const [relativePath, content] of Object.entries(fileContents)) {
        const fullPath = path.join(releaseDir, ...relativePath.split("/"));
        await mkdir(path.dirname(fullPath), { recursive: true });
        await writeFile(fullPath, content);
        receiptFiles[relativePath] = createHash("sha256").update(content).digest("hex");
      }
      // Standalone assets present on disk (e.g. plugin v3.0.93/v3.0.94), NOT listed in v3.0.41's 11-key receipt.
      await mkdir(path.join(releaseDir, ...pluginTarget.split("/"), "lib", "standalone-chunks"), { recursive: true });
      await writeFile(path.join(releaseDir, ...pluginTarget.split("/"), "lib", "standalone-core.js"), "console.log('core');");
      await writeFile(path.join(releaseDir, ...pluginTarget.split("/"), "lib", "standalone-shell.js"), "console.log('shell');");
      await writeFile(path.join(releaseDir, ...pluginTarget.split("/"), "lib", "standalone-chunks", "chunk-1.js"), "export const x = 1;");
      await writeFile(path.join(releaseDir, "install-receipt.json"), JSON.stringify({
        schemaVersion: 1,
        releaseId: manifest.releaseId,
        files: receiptFiles
      }, null, 2));
      await writeFile(path.join(releaseDir, "release.json"), JSON.stringify(manifest));
      await writeFile(path.join(releaseDir, "runtime-environment.json"), JSON.stringify({ schemaVersion: 1, environment: "prod" }));
    };

    await writeLegacyV3041Release(v1);
    await writeLegacyV3041Release(v2);
    await writeFile(path.join(root, "state.json"), `${JSON.stringify({
      schemaVersion: 2,
      environment: "prod",
      activeReleaseId: v1.releaseId,
      candidateReleaseId: v2.releaseId,
      badReleases: [],
      deferredReleases: [],
      launchFailures: []
    }, null, 2)}\n`);

    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      preferPluginOnlyInstall: true,
      manifestContext,
      fetchManifest: async () => {
        throw new Error("should not download when legacy 11-key candidate is valid");
      },
      installRelease: async () => {
        throw new Error("should not reinstall when legacy 11-key candidate is valid");
      }
    });

    const launched = await manager.prepareForLaunch();
    expect(launched.releaseId).toBe(v2.releaseId);
    expect(launched.probation).toBe(true);
    expect(launched.harnessInstalled).toBe(true);
    const stateAfterLaunch = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    expect(stateAfterLaunch.badReleases).toEqual([]);
    expect(stateAfterLaunch.harnessProvisioned).toBe(true);
  });

  test("auto-heals v3.0.42 reset victims via historical Harness commitment while preserving fresh installs and explicit clear", async () => {
    // 1. Fresh install (no state.json yet) stays plugin-only even if historical commitment callback is true.
    const freshRoot = await mkdtemp(path.join(os.tmpdir(), "runtime-fresh-vs-hist-"));
    temporaryDirectories.push(freshRoot);
    const v1 = release("v1", 1, 1);
    const freshModes: string[] = [];
    const freshManager = new ElectronRuntimeManager({
      root: freshRoot,
      environment: "prod",
      preferPluginOnlyInstall: true,
      hasHistoricalHarnessCommitment: async () => true,
      manifestContext,
      fetchManifest: async () => v1,
      installRelease: async () => {
        freshModes.push("full");
        throw new Error("fresh install without state.json should stay plugin-only");
      },
      installPluginOnly: async (manifest, stagingPath) => {
        freshModes.push("plugin-only");
        await mkdir(path.join(stagingPath, "plugin", "lib"), { recursive: true });
        await writeFile(path.join(stagingPath, "plugin", "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: manifest.artifacts.requiredPlugin.version }));
        await writeFile(path.join(stagingPath, "plugin", "lib", "index.js"), "plugin");
        await writeFile(path.join(stagingPath, "plugin-install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId, pluginDir: "plugin", files: {} }));
      },
      validateRelease: async () => undefined,
      validatePluginOnly: async () => undefined
    });
    const freshLaunch = await freshManager.prepareForLaunch();
    expect(freshLaunch.harnessInstalled).toBe(false);
    expect(freshModes).toEqual(["plugin-only"]);

    // 2. Post-v3.0.42 reset state (existing state.json with plugin-only activeReleaseId, empty failures,
    //    no harnessProvisioned) + committed-containers.json -> auto-heals harnessProvisioned=true & restores Harness!
    const victimRoot = await mkdtemp(path.join(os.tmpdir(), "runtime-v3042-reset-victim-"));
    temporaryDirectories.push(victimRoot);
    const v1Dir = path.join(victimRoot, "releases", v1.releaseId);
    await mkdir(path.join(v1Dir, "plugin", "lib"), { recursive: true });
    await writeFile(path.join(v1Dir, "plugin", "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: v1.artifacts.requiredPlugin.version }));
    await writeFile(path.join(v1Dir, "plugin", "lib", "index.js"), "plugin");
    await writeFile(path.join(v1Dir, "release.json"), JSON.stringify(v1));
    await writeFile(path.join(v1Dir, "runtime-environment.json"), JSON.stringify({ schemaVersion: 1, environment: "prod" }));
    await writeFile(path.join(v1Dir, "plugin-install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: v1.releaseId, pluginDir: "plugin", files: {} }));
    await writeFile(path.join(victimRoot, "state.json"), `${JSON.stringify({
      schemaVersion: 2,
      environment: "prod",
      activeReleaseId: v1.releaseId,
      badReleases: [],
      deferredReleases: [],
      launchFailures: []
    }, null, 2)}\n`);

    const restored: string[] = [];
    const victimManager = new ElectronRuntimeManager({
      root: victimRoot,
      environment: "prod",
      preferPluginOnlyInstall: true,
      hasHistoricalHarnessCommitment: async () => true,
      manifestContext,
      fetchManifest: async () => v1,
      installRelease: async () => {
        throw new Error("should supplement Harness into active plugin-only release");
      },
      installHarnessIntoRelease: async (manifest, releasePath) => {
        restored.push(manifest.releaseId);
        await installFixture(manifest, releasePath);
        await writeFile(path.join(releasePath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
      },
      validateRelease: async () => undefined,
      validatePluginOnly: async () => undefined
    });

    const healed = await victimManager.prepareForLaunch();
    expect(healed.harnessInstalled).toBe(true);
    expect(restored).toEqual([v1.releaseId]);
    expect(JSON.parse(await readFile(path.join(victimRoot, "state.json"), "utf8")).harnessProvisioned).toBe(true);

    // 3. Explicit clearHarnessProvisioned=true persists harnessProvisioned=false and is NOT overridden by history.
    const clearedManager = new ElectronRuntimeManager({
      root: victimRoot,
      environment: "prod",
      preferPluginOnlyInstall: true,
      hasHistoricalHarnessCommitment: async () => true,
      manifestContext,
      fetchManifest: async () => v1,
      installRelease: async () => {
        throw new Error("explicit clear must install plugin-only");
      },
      installPluginOnly: async (manifest, stagingPath) => {
        await mkdir(path.join(stagingPath, "plugin", "lib"), { recursive: true });
        await writeFile(path.join(stagingPath, "plugin", "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: manifest.artifacts.requiredPlugin.version }));
        await writeFile(path.join(stagingPath, "plugin", "lib", "index.js"), "plugin");
        await writeFile(path.join(stagingPath, "plugin-install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId, pluginDir: "plugin", files: {} }));
      },
      installHarnessIntoRelease: async () => {
        throw new Error("explicit clear must not immediately re-install Harness");
      },
      validateRelease: async () => undefined,
      validatePluginOnly: async () => undefined
    });
    const afterClear = await clearedManager.resetCurrentEnvironment(undefined, { clearHarnessProvisioned: true });
    expect(afterClear.harnessInstalled).toBe(false);
    await clearedManager.completeCandidate();
    expect(JSON.parse(await readFile(path.join(victimRoot, "state.json"), "utf8")).harnessProvisioned).toBe(false);
    const relaunchedAfterClear = await clearedManager.prepareForLaunch();
    expect(relaunchedAfterClear.harnessInstalled).toBe(false);
  });

  test("passes reuseHarnessFromReleasePath during stageLatest only when Harness sha256 matches baseline", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "runtime-stage-reuse-harness-"));
    temporaryDirectories.push(root);
    const v1 = release("v1", 1, 1);
    const v2SameHarness = release("v2", 1, 2);
    const v3NewHarness = release("v3", 2, 3);
    const reuseHints: Array<string | undefined> = [];
    let currentFeed = v1;

    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => currentFeed,
      installRelease: async (manifest, stagingPath, _progress, options) => {
        reuseHints.push(options?.reuseHarnessFromReleasePath);
        await installFixture(manifest, stagingPath);
        await writeFile(path.join(stagingPath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
      },
      validateRelease: async () => undefined
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();
    expect(reuseHints).toEqual([undefined]);

    // Same harness sha256 (plugin 1 -> 2): stageLatest passes active v1 releasePath as reuse hint.
    currentFeed = v2SameHarness;
    expect(await manager.stageLatest()).toBe("staged");
    expect(reuseHints[1]).toBe(path.join(root, "releases", v1.releaseId));
    await manager.prepareForLaunch();
    await manager.completeCandidate();

    // New harness sha256 (harness 1 -> 2): stageLatest does NOT pass reuse hint.
    currentFeed = v3NewHarness;
    expect(await manager.stageLatest()).toBe("staged");
    expect(reuseHints[2]).toBeUndefined();
    expect(await manager.stagedCandidateReleaseId()).toBe(v3NewHarness.releaseId);
    await manager.prepareForLaunch();
    expect(await manager.stagedCandidateReleaseId()).toBeUndefined();
    await manager.completeCandidate();
    expect(await manager.stagedCandidateReleaseId()).toBeUndefined();
  });

  test("uses short transient failure backoff instead of 30m cooldown on network download errors and notifies refreshPolicy before staged/current early returns", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "electron-runtime-short-backoff-"));
    temporaryDirectories.push(root);
    let nowMillis = Date.parse("2026-12-15T04:00:00Z");
    const v1 = release("electron-runtime-v1-a1", 1, 1);
    const v2 = release("electron-runtime-v1-a2", 1, 2);
    let currentFeed: ElectronRuntimeManifest = v1;
    let shouldFailInstall = false;
    const observedPolicies: Array<ElectronRuntimeManifest["refreshPolicy"]> = [];

    const manager = new ElectronRuntimeManager({
      root,
      environment: "prod",
      manifestContext,
      fetchManifest: async () => currentFeed,
      installRelease: async (manifest, stagingPath) => {
        if (shouldFailInstall) {
          throw new Error("network download interrupted");
        }
        await installFixture(manifest, stagingPath);
      },
      validateRelease: async () => undefined,
      now: () => new Date(nowMillis),
      onRefreshPolicyObserved: policy => { observedPolicies.push(policy); }
    });

    await manager.prepareForLaunch();
    await manager.completeCandidate();

    // Advance past 30m normal check interval; download of v2 fails transiently.
    nowMillis += AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;
    currentFeed = v2;
    shouldFailInstall = true;
    await expect(manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).rejects.toThrow("network download interrupted");

    // 10s later (< 30s backoff): still throttled.
    nowMillis += 10_000;
    expect(await manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).toBe("throttled");

    // 20s later (total 30s >= 30s first backoff, way less than 30m!): automatically retries and succeeds!
    shouldFailInstall = false;
    nowMillis += 20_000;
    expect(await manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).toBe("staged");

    // Once staged, next check after 30m still observes updated refreshPolicy even though decision === "current" / "staged"!
    nowMillis += AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;
    currentFeed = {
      ...v2,
      refreshPolicy: { version: 1, revision: 5, mode: "restartOnly" }
    };
    expect(await manager.stageLatestIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)).toBe("staged");
    expect(manager.getObservedRefreshPolicy()).toEqual({ version: 1, revision: 5, mode: "restartOnly" });
    expect(observedPolicies.at(-1)).toEqual({ version: 1, revision: 5, mode: "restartOnly" });
  });
});
