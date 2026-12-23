import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationDraftSaveError } from "../src/conversation-window-ipc.js";
import { ElectronRuntimeManager, type ResolvedElectronRuntime } from "../src/runtime/manager.js";
import { deriveElectronRuntimeReleaseId, type ElectronRuntimeManifest } from "../src/runtime/manifest.js";
import type { RuntimeInstallState } from "../src/runtime/state.js";
import {
  DEFAULT_RECOVERY_FAILED_DETAIL,
  DEFAULT_ROLLBACK_DETAIL,
  evaluateRuntimeActivationPolicy,
  executeInPlaceRuntimeRefresh,
  executeSafeDesktopRestartGate,
  InPlaceRefreshCancelledError,
  type InPlaceRefreshSnapshot,
  type InPlaceRuntimeRefreshPorts,
  type RuntimeRefreshPageState
} from "../src/runtime-inplace-refresh.js";
import {
  RuntimeUpdateNoticeCoordinator,
  stageRuntimeUpdateInBackground,
  type RuntimeUpdateNoticeWindow
} from "../src/runtime-update-notice.js";
import {
  resolveStandaloneLaunchNavigationMode,
  StandaloneCoreBusyError,
  type StandaloneCoreBusyStatus
} from "../src/standalone-core-supervisor.js";

const temporaryDirectories: string[] = [];
const manifestContext = { os: "darwin", arch: "arm64", shellVersion: "0.2.0", electronMajor: 43, modulesAbi: 148 } as const;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

function makeManifest(harnessCode: number, pluginCode: number): ElectronRuntimeManifest {
  const manifest: ElectronRuntimeManifest = {
    schemaVersion: 1,
    releaseId: `rel-${String(harnessCode)}-${String(pluginCode)}`,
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
        version: `0.1.${String(harnessCode)}`,
        versionCode: harnessCode,
        modulesAbi: 148,
        url: "https://d.jiwo.cc/harness.tar.zst",
        sha256: String(harnessCode).repeat(64).slice(0, 64),
        size: 1,
        unpackedSize: 1,
        entry: "harness/node_modules/@deepseek-ai/dsh/lib/bin.js",
        metadata: "harness/runtime-metadata.json"
      },
      requiredPlugin: {
        version: `0.2.${String(pluginCode)}`,
        versionCode: pluginCode,
        url: "https://d.jiwo.cc/plugin.tar.zst",
        sha256: String(pluginCode).repeat(64).slice(0, 64),
        size: 1,
        unpackedSize: 1,
        name: "@senguoyun/dsh-arkme",
        target: "harness/node_modules/@senguoyun/dsh-arkme"
      }
    }
  };
  manifest.releaseId = deriveElectronRuntimeReleaseId(manifest);
  return manifest;
}

async function installFullFixture(manifest: ElectronRuntimeManifest, stagingPath: string): Promise<void> {
  const pluginDir = path.join(stagingPath, "harness", "node_modules", "@senguoyun", "dsh-arkme");
  await mkdir(path.join(stagingPath, "harness", "node_modules", "@deepseek-ai", "dsh", "lib"), { recursive: true });
  await mkdir(path.join(pluginDir, "lib"), { recursive: true });
  await mkdir(path.join(stagingPath, "harness", "node_modules", ".bin"), { recursive: true });
  await mkdir(path.join(stagingPath, "harness", "node_modules", "pnpm", "bin"), { recursive: true });
  await writeFile(path.join(stagingPath, "harness", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"), "dsh");
  await writeFile(path.join(pluginDir, "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: manifest.artifacts.requiredPlugin.version }));
  await writeFile(path.join(pluginDir, "lib", "index.js"), "plugin");
  await writeFile(path.join(pluginDir, "lib", "standalone-core.js"), "core");
  await writeFile(path.join(pluginDir, "lib", "standalone-shell.js"), "shell");
  await writeFile(path.join(stagingPath, "harness", "node_modules", "pnpm", "bin", "pnpm.cjs"), "pnpm");
  await writeFile(path.join(stagingPath, "install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
}

async function installPluginOnlyFixture(manifest: ElectronRuntimeManifest, stagingPath: string): Promise<void> {
  const pluginDir = path.join(stagingPath, "plugin");
  await mkdir(path.join(pluginDir, "lib"), { recursive: true });
  await writeFile(path.join(pluginDir, "package.json"), JSON.stringify({ name: "@senguoyun/dsh-arkme", version: manifest.artifacts.requiredPlugin.version }));
  await writeFile(path.join(pluginDir, "lib", "index.js"), "plugin");
  await writeFile(path.join(pluginDir, "lib", "standalone-core.js"), "core");
  await writeFile(path.join(pluginDir, "lib", "standalone-shell.js"), "shell");
  await writeFile(path.join(stagingPath, "plugin-install-receipt.json"), JSON.stringify({ schemaVersion: 1, releaseId: manifest.releaseId }));
}

async function readRuntimeState(root: string): Promise<RuntimeInstallState> {
  return JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as RuntimeInstallState;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

interface FakeRuntime {
  release: ResolvedElectronRuntime;
}

async function createTransactionHarness(options: {
  harnessInstalled: boolean;
  dshLazyMode: boolean;
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "arkme-inplace-tx-"));
  temporaryDirectories.push(root);
  const relA = makeManifest(1, 1);
  const relB = makeManifest(1, 2);
  const relC = makeManifest(1, 3);
  let feedManifest = relA;

  const manager = new ElectronRuntimeManager({
    root,
    environment: "prod",
    manifestContext,
    preferPluginOnlyInstall: !options.harnessInstalled,
    fetchManifest: async () => feedManifest,
    installRelease: async (manifest, stagingPath, progress) => {
      progress?.({ kind: "runtime-installing", phase: "install", harnessPercent: 100, pluginPercent: 100, scope: "full" });
      await installFullFixture(manifest, stagingPath);
    },
    installPluginOnly: async (manifest, stagingPath, progress) => {
      progress?.({ kind: "runtime-installing", phase: "install", harnessPercent: 0, pluginPercent: 100, scope: "plugin-only" });
      await installPluginOnlyFixture(manifest, stagingPath);
    },
    validateRelease: async () => undefined,
    validatePluginOnly: async () => undefined,
    now: () => new Date("2026-12-04T12:00:00Z")
  });

  // Boot release A and commit as verified active baseline.
  const bootA = await manager.prepareForLaunch();
  await manager.completeCandidate(bootA.releaseId);
  let activeRuntime: FakeRuntime = { release: { ...bootA, probation: false } };
  let coreRunning = true;
  let corePort = 41730;
  let refreshActive = false;
  const diagnostics: Array<{ event: string; details?: unknown }> = [];
  const dshStopCalls: number[] = [];
  const coreStopCalls: Array<{ onlyIfIdle: boolean }> = [];
  const restoreCalls: Array<{ snapshot: InPlaceRefreshSnapshot<FakeRuntime>; fallbackRelease: ResolvedElectronRuntime | undefined }> = [];
  const renderFailures: unknown[] = [];
  const restoreDshIdleCalls: number[] = [];
  let rendererGuardAcquireCalls = 0;
  let rendererGuardReleaseCalls = 0;
  const releasedLeaseTokens: Array<string | undefined> = [];

  const createPorts = (overrides: Partial<InPlaceRuntimeRefreshPorts<FakeRuntime, ResolvedElectronRuntime>> = {}): {
    abort: AbortController;
    ports: InPlaceRuntimeRefreshPorts<FakeRuntime, ResolvedElectronRuntime>;
  } => {
    const abort = new AbortController();
    const ports: InPlaceRuntimeRefreshPorts<FakeRuntime, ResolvedElectronRuntime> = {
      signal: abort.signal,
      getCancellation: () => ({ cancelled: abort.signal.aborted, destructiveExitOrInstall: abort.signal.aborted }),
      canRefreshInPlace: () => true,
      isAppUpdateInstalling: () => false,
      isAppUpdateSuppressed: () => false,
      isAccountScopeTransitionActive: () => false,
      isDshHarnessInstallInFlight: () => false,
      isDshEngineStarting: () => false,
      hasOpenLongArticleWindows: () => false,
      hasOpenConversationWindows: () => false,
      isCallWindowVisible: () => false,
      getPageState: (): RuntimeRefreshPageState => ({
        status: "ready",
        directRecordingBusy: false,
        pendingLocalRecordings: false
      }),
      acquireRendererRefreshGuard: async () => {
        rendererGuardAcquireCalls += 1;
        return { ok: true, leaseToken: `lease-${String(rendererGuardAcquireCalls)}` };
      },
      isRendererRefreshGuardValid: () => true,
      releaseRendererRefreshGuard: leaseToken => {
        rendererGuardReleaseCalls += 1;
        releasedLeaseTokens.push(leaseToken);
      },
      getCoreBusyStatus: async (): Promise<StandaloneCoreBusyStatus> => ({ status: "idle" }),
      waitForManagerIdle: () => manager.waitForIdle(),
      stagedCandidateReleaseId: () => manager.stagedCandidateReleaseId(),
      activeCandidateReleaseId: () => manager.activeCandidateReleaseId(),
      resolveActiveFallbackRelease: () => manager.resolveActiveRelease(),
      currentActiveReleaseId: () => activeRuntime.release.releaseId,
      prepareConversationWindowsToClose: async () => undefined,
      captureSnapshot: () => ({
        previousRuntime: activeRuntime,
        previousReleaseId: activeRuntime.release.releaseId,
        previousPort: corePort,
        previousOrigin: `http://127.0.0.1:${String(corePort)}`,
        savedRouteUrl: `http://127.0.0.1:${String(corePort)}/?tab=chat`
      }),
      beginStopPhase: () => { refreshActive = true; },
      endRefreshPhase: () => { refreshActive = false; },
      stopDshEngineStrict: async () => { dshStopCalls.push(Date.now()); },
      restoreDshIdleAfterAbortedStop: () => { restoreDshIdleCalls.push(Date.now()); },
      stopStandaloneCoreStrict: async stopOpts => {
        coreStopCalls.push(stopOpts);
        coreRunning = false;
      },
      recoverBeforePrepare: async () => undefined,
      prepareForLaunch: () => manager.prepareForLaunch(),
      hasStandaloneCoreBundle: () => true,
      quarantineCandidate: (releaseId, failure) => manager.quarantineCandidate(failure, releaseId),
      rollbackCandidate: (releaseId, failure) => manager.rollbackCandidate(failure, releaseId),
      configureAndLaunch: async (release, snapshot) => {
        coreRunning = true;
        corePort = snapshot.previousPort ?? 41730;
        if (!release.harnessInstalled) {
          if (release.probation) {
            await manager.completeCandidate(release.releaseId);
          }
          activeRuntime = { release: { ...release, probation: false } };
        } else if (options.dshLazyMode) {
          if (release.probation) {
            await manager.deferCandidateTrialUntilHarnessStart(release.releaseId);
          }
          activeRuntime = { release };
        } else {
          activeRuntime = { release };
        }
        return {
          runtime: activeRuntime,
          releaseId: activeRuntime.release.releaseId,
          harnessInstalled: release.harnessInstalled,
          port: corePort
        };
      },
      isCoreRunning: () => coreRunning,
      hasUnexitedCoreProcess: () => false,
      restoreFallbackRuntime: async (snapshot, fallbackRelease) => {
        restoreCalls.push({ snapshot, fallbackRelease });
        const target = fallbackRelease !== undefined
          ? { release: fallbackRelease }
          : snapshot.previousRuntime;
        if (target === null) throw new Error("No fallback runtime");
        // Verify the restored release directory genuinely exists on disk (R3)!
        if (!(await pathExists(target.release.releasePath))) {
          throw new Error(`Fallback release directory missing on disk: ${target.release.releasePath}`);
        }
        activeRuntime = target;
        coreRunning = true;
      },
      renderFailure: async error => { renderFailures.push(error); },
      logDiagnostic: (event, details) => { diagnostics.push({ event, details }); },
      ...overrides
    };
    return { abort, ports };
  };

  return {
    root,
    relA,
    relB,
    relC,
    manager,
    setFeed: (manifest: ElectronRuntimeManifest) => { feedManifest = manifest; },
    getActiveRuntime: () => activeRuntime,
    setActiveRuntime: (next: FakeRuntime) => { activeRuntime = next; },
    setCoreRunning: (running: boolean) => { coreRunning = running; },
    isCoreRunning: () => coreRunning,
    isRefreshActive: () => refreshActive,
    diagnostics,
    dshStopCalls,
    coreStopCalls,
    restoreCalls,
    renderFailures,
    restoreDshIdleCalls,
    getRendererGuardCounts: () => ({ acquire: rendererGuardAcquireCalls, release: rendererGuardReleaseCalls }),
    releasedLeaseTokens,
    createPorts
  };
}

describe("in-place runtime refresh transactions", () => {
  it.each([
    { harnessInstalled: false, dshLazyMode: false, label: "plugin-only eager" },
    { harnessInstalled: false, dshLazyMode: true, label: "plugin-only lazy" },
    { harnessInstalled: true, dshLazyMode: false, label: "full-harness eager" },
    { harnessInstalled: true, dshLazyMode: true, label: "full-harness lazy (P1 #1)" }
  ])("supports continuous A -> B -> C in-place refreshes in $label mode", async ({ harnessInstalled, dshLazyMode }) => {
    const h = await createTransactionHarness({ harnessInstalled, dshLazyMode });

    h.setFeed(h.relB);
    expect(await h.manager.stageLatest()).toBe("staged");
    expect(await h.manager.stagedCandidateReleaseId()).toBe(h.relB.releaseId);

    const first = await executeInPlaceRuntimeRefresh(h.createPorts().ports);
    expect(first).toEqual({ ok: true, outcome: "applied" });
    expect(h.getActiveRuntime().release.releaseId).toBe(h.relB.releaseId);
    expect(h.isRefreshActive()).toBe(false);

    if (harnessInstalled && !dshLazyMode) {
      await h.manager.completeCandidate(h.relB.releaseId);
      h.setActiveRuntime({ release: { ...h.getActiveRuntime().release, probation: false } });
    }

    if (harnessInstalled && dshLazyMode) {
      const stateAfterB = await readRuntimeState(h.root);
      expect(stateAfterB.activeReleaseId).toBe(h.relA.releaseId);
      expect(stateAfterB.candidateReleaseId).toBe(h.relB.releaseId);
      expect(stateAfterB.candidateAttemptedAt).toBeUndefined();
      expect(stateAfterB.candidateStandaloneVerified).toBe(true);
      expect(await h.manager.stagedCandidateReleaseId()).toBeUndefined();
    }

    h.setFeed(h.relC);
    expect(await h.manager.stageLatest()).toBe("staged");
    expect(await h.manager.stagedCandidateReleaseId()).toBe(h.relC.releaseId);

    if (harnessInstalled && dshLazyMode) {
      expect(await pathExists(path.join(h.root, "releases", h.relB.releaseId))).toBe(true);
      const stateBeforeC = await readRuntimeState(h.root);
      expect(stateBeforeC.activeReleaseId).toBe(h.relA.releaseId);
      expect(stateBeforeC.candidateReleaseId).toBe(h.relC.releaseId);
      expect(stateBeforeC.supersededCandidateReleaseId).toBe(h.relB.releaseId);
    }

    const second = await executeInPlaceRuntimeRefresh(h.createPorts().ports);
    expect(second).toEqual({ ok: true, outcome: "applied" });
    expect(h.getActiveRuntime().release.releaseId).toBe(h.relC.releaseId);

    if (harnessInstalled && dshLazyMode) {
      const stateAfterC = await readRuntimeState(h.root);
      expect(stateAfterC.activeReleaseId).toBe(h.relA.releaseId);
      expect(stateAfterC.candidateReleaseId).toBe(h.relC.releaseId);
      expect(stateAfterC.candidateStandaloneVerified).toBe(true);
      expect(stateAfterC.supersededCandidateReleaseId).toBeUndefined();
      expect(await pathExists(path.join(h.root, "releases", h.relB.releaseId))).toBe(false);
    } else if (!harnessInstalled) {
      const stateAfterC = await readRuntimeState(h.root);
      expect(stateAfterC.activeReleaseId).toBe(h.relC.releaseId);
      expect(stateAfterC.candidateReleaseId).toBeUndefined();
    }
  });

  it("restores verified baseline A from disk when B -> C rollback prunes superseded release B (R3)", async () => {
    const h = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: true });
    h.setFeed(h.relB);
    await h.manager.stageLatest();
    expect(await executeInPlaceRuntimeRefresh(h.createPorts().ports)).toEqual({ ok: true, outcome: "applied" });
    expect(h.getActiveRuntime().release.releaseId).toBe(h.relB.releaseId);

    // Stage C while B is running in lazy mode.
    h.setFeed(h.relC);
    await h.manager.stageLatest();
    expect(await pathExists(path.join(h.root, "releases", h.relB.releaseId))).toBe(true);

    // Refresh B -> C fails after prepareForLaunch() (e.g. account scope failure).
    const result = await executeInPlaceRuntimeRefresh(h.createPorts({
      configureAndLaunch: async () => {
        throw new Error("account scope incompatibility");
      }
    }).ports);

    // Rollback of C prunes B from disk, and restoreFallbackRuntime MUST use manager's returned fallback A!
    expect(result).toEqual({ ok: false, outcome: "rolled-back", detail: DEFAULT_ROLLBACK_DETAIL });
    expect(await pathExists(path.join(h.root, "releases", h.relB.releaseId))).toBe(false);
    expect(await pathExists(path.join(h.root, "releases", h.relA.releaseId))).toBe(true);
    expect(h.restoreCalls).toHaveLength(1);
    expect(h.restoreCalls[0]?.fallbackRelease?.releaseId).toBe(h.relA.releaseId);
    expect(h.getActiveRuntime().release.releaseId).toBe(h.relA.releaseId);
    expect(h.isCoreRunning()).toBe(true);
    expect(h.renderFailures).toHaveLength(0);

    // P1-2: Inner launch helper already rolled back C (pruning B) and then A's first start failed ->
    // outer catch MUST re-resolve active baseline A from disk instead of restoring pruned B!
    const hInner = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: true });
    hInner.setFeed(hInner.relB);
    await hInner.manager.stageLatest();
    expect(await executeInPlaceRuntimeRefresh(hInner.createPorts().ports)).toEqual({ ok: true, outcome: "applied" });
    hInner.setFeed(hInner.relC);
    await hInner.manager.stageLatest();

    const innerResult = await executeInPlaceRuntimeRefresh(hInner.createPorts({
      configureAndLaunch: async release => {
        // Simulate inner helper rolling back C (pruning B) and then failing to boot A on attempt 2.
        await hInner.manager.rollbackCandidate({
          phase: "harness-start",
          scope: "unknown",
          code: "STANDALONE_CORE_START_FAILED",
          reason: "C failed"
        }, release.releaseId);
        throw new Error("A transient first start failed");
      }
    }).ports);

    expect(innerResult).toEqual({ ok: false, outcome: "rolled-back", detail: DEFAULT_ROLLBACK_DETAIL });
    expect(await pathExists(path.join(hInner.root, "releases", hInner.relB.releaseId))).toBe(false);
    expect(hInner.restoreCalls).toHaveLength(1);
    expect(hInner.restoreCalls[0]?.fallbackRelease?.releaseId).toBe(hInner.relA.releaseId);
    expect(hInner.getActiveRuntime().release.releaseId).toBe(hInner.relA.releaseId);
  });

  it("isolates DSH trial commit/rollback on running lazy candidate B when C has already superseded it", async () => {
    const hSuccess = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: true });
    hSuccess.setFeed(hSuccess.relB);
    await hSuccess.manager.stageLatest();
    await executeInPlaceRuntimeRefresh(hSuccess.createPorts().ports);
    hSuccess.setFeed(hSuccess.relC);
    await hSuccess.manager.stageLatest();

    await hSuccess.manager.completeCandidate(hSuccess.relB.releaseId);
    const committedState = await readRuntimeState(hSuccess.root);
    expect(committedState.activeReleaseId).toBe(hSuccess.relB.releaseId);
    expect(committedState.previousReleaseId).toBe(hSuccess.relA.releaseId);
    expect(committedState.candidateReleaseId).toBe(hSuccess.relC.releaseId);
    expect(committedState.supersededCandidateReleaseId).toBeUndefined();

    const hFail = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: true });
    hFail.setFeed(hFail.relB);
    await hFail.manager.stageLatest();
    await executeInPlaceRuntimeRefresh(hFail.createPorts().ports);
    hFail.setFeed(hFail.relC);
    await hFail.manager.stageLatest();

    const fallback = await hFail.manager.rollbackCandidate({
      phase: "harness-start",
      scope: "unknown",
      code: "RUNTIME_START_FAILED",
      reason: "B harness failed"
    }, hFail.relB.releaseId);
    expect(fallback?.releaseId).toBe(hFail.relA.releaseId);
    const failedState = await readRuntimeState(hFail.root);
    expect(failedState.activeReleaseId).toBe(hFail.relA.releaseId);
    expect(failedState.candidateReleaseId).toBe(hFail.relC.releaseId);
    expect(failedState.deferredReleases.some(item => item.releaseId === hFail.relB.releaseId)).toBe(true);
    expect(failedState.deferredReleases.some(item => item.releaseId === hFail.relC.releaseId)).toBe(false);
  });

  it("blocks refresh fail-closed across UI, DSH, renderer guard, IndexedDB error/loading/unknown, busy-probe, and draft gates (R4)", async () => {
    const h = await createTransactionHarness({ harnessInstalled: false, dshLazyMode: false });
    h.setFeed(h.relB);
    await h.manager.stageLatest();

    const cases: Array<{
      name: string;
      overrides: Partial<InPlaceRuntimeRefreshPorts<FakeRuntime, ResolvedElectronRuntime>>;
      expectFallbackToRestart?: boolean;
      expectReasonContains?: string;
    }> = [
      { name: "canRefreshInPlace=false", overrides: { canRefreshInPlace: () => false }, expectFallbackToRestart: true },
      { name: "app update installing", overrides: { isAppUpdateInstalling: () => true }, expectReasonContains: "客户端更新" },
      { name: "app update suppressed", overrides: { isAppUpdateSuppressed: () => true }, expectReasonContains: "客户端更新" },
      { name: "account scope transition active", overrides: { isAccountScopeTransitionActive: () => true }, expectReasonContains: "切换账号" },
      { name: "DSH install in flight", overrides: { isDshHarnessInstallInFlight: () => true }, expectReasonContains: "安装本地引擎" },
      { name: "DSH engine starting", overrides: { isDshEngineStarting: () => true }, expectReasonContains: "本地引擎正在启动" },
      { name: "long article window open", overrides: { hasOpenLongArticleWindows: () => true }, expectReasonContains: "长文窗口" },
      { name: "conversation window open (P2 #8)", overrides: { hasOpenConversationWindows: () => true }, expectReasonContains: "独立会话窗口" },
      { name: "miniapp window open", overrides: { hasOpenMiniAppWindows: () => true }, expectReasonContains: "小程序窗口" },
      { name: "call window visible", overrides: { isCallWindowVisible: () => true }, expectReasonContains: "当前通话" },
      {
        name: "page state unknown fail-closed (R4)",
        overrides: { getPageState: () => ({ status: "unknown", directRecordingBusy: false, pendingLocalRecordings: false }) },
        expectReasonContains: "尚未就绪"
      },
      {
        name: "page state loading fail-closed (R4)",
        overrides: { getPageState: () => ({ status: "loading", directRecordingBusy: false, pendingLocalRecordings: false }) },
        expectReasonContains: "检查本地录音状态"
      },
      {
        name: "page state IndexedDB error fail-closed (R4)",
        overrides: { getPageState: () => ({ status: "error", directRecordingBusy: false, pendingLocalRecordings: false }) },
        expectReasonContains: "无法读取本地录音存储状态"
      },
      {
        name: "direct recording active (P1 #5)",
        overrides: { getPageState: () => ({ status: "ready", directRecordingBusy: true, pendingLocalRecordings: false }) },
        expectReasonContains: "本地录音"
      },
      {
        name: "pending IndexedDB local recordings (P1 #7)",
        overrides: { getPageState: () => ({ status: "ready", directRecordingBusy: false, pendingLocalRecordings: true }) },
        expectReasonContains: "待上传的录音"
      },
      {
        name: "renderer refresh guard rejects recording-busy before stop (R4)",
        overrides: { acquireRendererRefreshGuard: async () => ({ ok: false, reason: "recording-busy" }) },
        expectReasonContains: "本地录音"
      },
      {
        name: "renderer refresh guard rejects journal-error before stop (R4)",
        overrides: { acquireRendererRefreshGuard: async () => ({ ok: false, reason: "journal-error" }) },
        expectReasonContains: "无法读取本地录音存储状态"
      },
      {
        name: "Core busy",
        overrides: { getCoreBusyStatus: async () => ({ status: "busy", reasons: ["recording-import"] }) },
        expectReasonContains: "录音上传"
      },
      {
        name: "Core busy-status unsupported 404 -> safe restart fallback",
        overrides: { getCoreBusyStatus: async () => ({ status: "unsupported" }) },
        expectFallbackToRestart: true
      },
      {
        name: "Core busy-status error 500/timeout -> fail-closed (P1 #5)",
        overrides: { getCoreBusyStatus: async () => ({ status: "error", reason: "HTTP 500" }) },
        expectReasonContains: "无法确认本地任务状态"
      },
      {
        name: "draft flush failure",
        overrides: { prepareConversationWindowsToClose: async () => { throw new ConversationDraftSaveError(new Error("disk")); } },
        expectReasonContains: "保存当前草稿"
      }
    ];

    for (const entry of cases) {
      const result = await executeInPlaceRuntimeRefresh(h.createPorts(entry.overrides).ports);
      expect(result.ok, entry.name).toBe(false);
      if (entry.expectFallbackToRestart) {
        expect(result.ok === false && result.outcome !== "rolled-back" && result.outcome !== "recovery-failed" && result.fallbackToRestart, entry.name).toBe(true);
      } else if (entry.expectReasonContains) {
        expect(result.ok === false && result.outcome !== "rolled-back" && result.outcome !== "recovery-failed" ? result.blockedReason : "", entry.name)
          .toContain(entry.expectReasonContains);
      }
    }
    expect(h.dshStopCalls).toHaveLength(0);
    expect(h.coreStopCalls).toHaveLength(0);
    expect(h.isCoreRunning()).toBe(true);
    expect(await h.manager.stagedCandidateReleaseId()).toBe(h.relB.releaseId);
  });

  it("enforces strict DSH and Core stop barriers and releases renderer guard on abort (P1 #3, #4, R4)", async () => {
    const h = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: false });
    h.setFeed(h.relB);
    await h.manager.stageLatest();
    const prepareSpy = vi.fn(() => h.manager.prepareForLaunch());

    const dshFail = await executeInPlaceRuntimeRefresh(h.createPorts({
      stopDshEngineStrict: async () => { throw new Error("Harness process 123 did not exit after SIGKILL"); },
      prepareForLaunch: prepareSpy
    }).ports);
    expect(dshFail).toMatchObject({ ok: false, outcome: "blocked" });
    expect(h.coreStopCalls).toHaveLength(0);
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(h.getRendererGuardCounts()).toEqual({ acquire: 1, release: 1 });

    // Account transition sneaking in during DSH stop also aborts cleanly before Core stop (R1).
    let accountTransitionStarted = false;
    const accountRace = await executeInPlaceRuntimeRefresh(h.createPorts({
      isAccountScopeTransitionActive: () => accountTransitionStarted,
      stopDshEngineStrict: async () => { accountTransitionStarted = true; },
      prepareForLaunch: prepareSpy
    }).ports);
    expect(accountRace).toMatchObject({ ok: false, outcome: "blocked", blockedReason: "正在切换账号环境，请完成后再刷新" });
    expect(h.coreStopCalls).toHaveLength(0);
    expect(h.restoreDshIdleCalls).toHaveLength(1);
    expect(h.getRendererGuardCounts()).toEqual({ acquire: 2, release: 2 });

    const coreBusy = await executeInPlaceRuntimeRefresh(h.createPorts({
      stopStandaloneCoreStrict: async () => { throw new StandaloneCoreBusyError(["realtime-dictation"]); },
      prepareForLaunch: prepareSpy
    }).ports);
    expect(coreBusy).toEqual({
      ok: false,
      outcome: "blocked",
      blockedKind: "safety-gate",
      blockedReason: "正在进行实时听写，请完成后再刷新"
    });
    expect(h.restoreDshIdleCalls).toHaveLength(2);
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(h.getRendererGuardCounts()).toEqual({ acquire: 3, release: 3 });

    const coreFail = await executeInPlaceRuntimeRefresh(h.createPorts({
      stopStandaloneCoreStrict: async () => { throw new Error("Arkme standalone core process 456 did not exit after force stop"); },
      prepareForLaunch: prepareSpy
    }).ports);
    expect(coreFail).toMatchObject({ ok: false, outcome: "blocked" });
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(await h.manager.stagedCandidateReleaseId()).toBe(h.relB.releaseId);
    expect(h.getRendererGuardCounts()).toEqual({ acquire: 4, release: 4 });
  });

  it("refuses rollback/prune and returns recovery-failed when state read fails, fallback fails, or unexited Core remains (R2, R6, R7, R8)", async () => {
    // R7: activeCandidateReleaseId() throws EIO -> MUST NOT claim rolled-back!
    const hReadErr = await createTransactionHarness({ harnessInstalled: false, dshLazyMode: false });
    hReadErr.setFeed(hReadErr.relB);
    await hReadErr.manager.stageLatest();
    const rollbackSpy = vi.fn();
    const readErrResult = await executeInPlaceRuntimeRefresh(hReadErr.createPorts({
      configureAndLaunch: async () => { throw new Error("scope error"); },
      activeCandidateReleaseId: async () => { throw new Error("EIO: disk read failed"); },
      rollbackCandidate: rollbackSpy
    }).ports);
    expect(readErrResult).toEqual({ ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL });
    expect(rollbackSpy).not.toHaveBeenCalled();

    // R8: candidate rolled back, but restoreFallbackRuntime() throws -> MUST return recovery-failed (NOT rolled-back)!
    const hRestoreFail = await createTransactionHarness({ harnessInstalled: false, dshLazyMode: false });
    hRestoreFail.setFeed(hRestoreFail.relB);
    await hRestoreFail.manager.stageLatest();
    const restoreFailResult = await executeInPlaceRuntimeRefresh(hRestoreFail.createPorts({
      configureAndLaunch: async () => { throw new Error("scope error"); },
      restoreFallbackRuntime: async () => { throw new Error("fallback spawn failed"); }
    }).ports);
    expect(restoreFailResult).toEqual({ ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL });
    expect(hRestoreFail.renderFailures).toHaveLength(1);
    expect(hRestoreFail.isCoreRunning()).toBe(false);

    // R2: candidate Core refused force-stop (hasUnexitedCoreProcess=true) -> NEVER prune candidate or boot fallback!
    const hUnexited = await createTransactionHarness({ harnessInstalled: false, dshLazyMode: false });
    hUnexited.setFeed(hUnexited.relB);
    await hUnexited.manager.stageLatest();
    const unexitedRollbackSpy = vi.fn();
    const unexitedRestoreSpy = vi.fn();
    const unexitedResult = await executeInPlaceRuntimeRefresh(hUnexited.createPorts({
      configureAndLaunch: async () => { throw new Error("Arkme standalone core process 999 did not exit after force stop"); },
      hasUnexitedCoreProcess: () => true,
      rollbackCandidate: unexitedRollbackSpy,
      restoreFallbackRuntime: unexitedRestoreSpy
    }).ports);
    expect(unexitedResult).toEqual({ ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL });
    expect(unexitedRollbackSpy).not.toHaveBeenCalled();
    expect(unexitedRestoreSpy).not.toHaveBeenCalled();
    expect(hUnexited.renderFailures).toHaveLength(1);

    // R6: Core exits unexpectedly while finishing configureAndLaunch -> NEVER return applied!
    const hDeadCore = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: true });
    hDeadCore.setFeed(hDeadCore.relB);
    await hDeadCore.manager.stageLatest();
    const deadCoreResult = await executeInPlaceRuntimeRefresh(hDeadCore.createPorts({
      configureAndLaunch: async release => {
        await hDeadCore.manager.deferCandidateTrialUntilHarnessStart(release.releaseId);
        hDeadCore.setCoreRunning(false);
        return { runtime: { release }, releaseId: release.releaseId, harnessInstalled: true, port: undefined };
      }
    }).ports);
    expect(deadCoreResult.ok).toBe(false);
    expect(deadCoreResult).toEqual({ ok: false, outcome: "rolled-back", detail: DEFAULT_ROLLBACK_DETAIL });
    expect(hDeadCore.getActiveRuntime().release.releaseId).toBe(hDeadCore.relA.releaseId);
    expect(hDeadCore.isCoreRunning()).toBe(true);
  });

  it("reports rollback and recovery-failed explicitly through RuntimeUpdateNoticeCoordinator (P2 #9, #10, R8)", async () => {
    const h = await createTransactionHarness({ harnessInstalled: false, dshLazyMode: false });
    h.setFeed(h.relB);
    const harnessOrigin = "http://127.0.0.1:41730";
    const relaunch = vi.fn();
    const quit = vi.fn();
    const diagnostics: string[] = [];

    const window: RuntimeUpdateNoticeWindow = {
      getCurrentUrl: () => `${harnessOrigin}/`,
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      send: vi.fn()
    };

    let releaseRefreshGate!: () => void;
    const refreshGate = new Promise<void>(resolve => { releaseRefreshGate = resolve; });

    const coordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => window,
      createNotification: () => undefined,
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      diagnostic: event => { diagnostics.push(event); },
      refreshInPlace: async () => {
        await refreshGate;
        return await executeInPlaceRuntimeRefresh(h.createPorts({
          configureAndLaunch: async release => {
            const fallback = await h.manager.rollbackCandidate({
              phase: "plugin-health",
              scope: "artifact",
              code: "STANDALONE_CORE_START_FAILED",
              reason: "health check failed"
            }, release.releaseId);
            h.setActiveRuntime({ release: fallback! });
            h.setCoreRunning(true);
            return {
              runtime: h.getActiveRuntime(),
              releaseId: fallback?.releaseId,
              harnessInstalled: false,
              port: 41730
            };
          }
        }).ports);
      }
    });

    await stageRuntimeUpdateInBackground({
      attemptId: "attempt-rollback",
      coordinator,
      stageLatest: progress => h.manager.stageLatest(progress)
    });
    const installed = coordinator.snapshot(`${harnessOrigin}/`);
    expect(installed).toMatchObject({ kind: "installed", activationMode: "refresh", visible: true });

    expect(coordinator.restart(`${harnessOrigin}/`, installed!.messageId)).toBe(true);
    const refreshing = coordinator.snapshot(`${harnessOrigin}/`);
    expect(refreshing).toMatchObject({ kind: "refreshing", visible: true });
    expect(coordinator.open(`${harnessOrigin}/`, refreshing!.messageId)).toBe(true);

    releaseRefreshGate();
    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "failed",
      visible: true,
      detail: DEFAULT_ROLLBACK_DETAIL
    }));
    expect(diagnostics).toContain("refresh-rolled-back");
    expect(relaunch).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    // Recovery-failed outcome emits dedicated diagnostic and explicit detail.
    const recoveryDiagnostics: string[] = [];
    const recoveryCoordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => window,
      createNotification: () => undefined,
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      diagnostic: event => { recoveryDiagnostics.push(event); },
      refreshInPlace: async () => ({
        ok: false,
        outcome: "recovery-failed",
        detail: DEFAULT_RECOVERY_FAILED_DETAIL
      })
    });
    recoveryCoordinator.beginInstallation("attempt-rec-fail");
    const recInstalled = recoveryCoordinator.completeInstallation("attempt-rec-fail");
    expect(recoveryCoordinator.restart(`${harnessOrigin}/`, recInstalled.messageId)).toBe(true);
    await vi.waitFor(() => expect(recoveryCoordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "failed",
      visible: true,
      detail: DEFAULT_RECOVERY_FAILED_DETAIL
    }));
    expect(recoveryDiagnostics).toContain("refresh-recovery-failed");
  });

  it("enforces guard lease validity across reloads, releases timed-out acquire locks, and reports early Core crashes (P1-3, P1-6, P2-1)", async () => {
    const h = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: false });
    h.setFeed(h.relB);
    await h.manager.stageLatest();

    // P2-1: Timed-out acquire STILL calls releaseRendererRefreshGuard(leaseToken) in finally!
    const timeoutRes = await executeInPlaceRuntimeRefresh(h.createPorts({
      acquireRendererRefreshGuard: async () => ({ ok: false, reason: "timeout", leaseToken: "req-timeout-1" })
    }).ports);
    expect(timeoutRes).toMatchObject({ ok: false, outcome: "blocked" });
    expect(h.releasedLeaseTokens).toContain("req-timeout-1");

    // P1-3: Unexpected document reload during DSH stop invalidates guard lease -> aborts before stopping Core!
    let leaseValid = true;
    const reloadRes = await executeInPlaceRuntimeRefresh(h.createPorts({
      acquireRendererRefreshGuard: async () => ({ ok: true, leaseToken: "req-doc-1" }),
      isRendererRefreshGuardValid: () => leaseValid,
      stopDshEngineStrict: async () => { leaseValid = false; }
    }).ports);
    expect(reloadRes).toEqual({
      ok: false,
      outcome: "blocked",
      blockedReason: "页面在刷新准备期间已重新加载，请重试刷新"
    });
    expect(h.coreStopCalls).toHaveLength(0);
    expect(h.restoreDshIdleCalls).toHaveLength(1);

    // P1-6: Core crashing during early guard/DSH stop phase returns recovery-failed instead of blocked!
    const earlyCrashRes = await executeInPlaceRuntimeRefresh(h.createPorts({
      stopDshEngineStrict: async () => {
        h.setCoreRunning(false);
        throw new Error("DSH stop failed");
      }
    }).ports);
    expect(earlyCrashRes).toMatchObject({ ok: false, outcome: "recovery-failed" });

    // F2: Unexpected navigation invalidating the guard lease DURING stopStandaloneCoreStrict()
    // MUST abort BEFORE prepareForLaunch / configureAndLaunch and restore fallback Core!
    const h2 = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: false });
    h2.setFeed(h2.relB);
    await h2.manager.stageLatest();
    let f2LeaseValid = true;
    const f2PrepareSpy = vi.fn(async () => await h2.manager.prepareForLaunch());
    const f2ConfigureSpy = vi.fn();
    const f2Res = await executeInPlaceRuntimeRefresh(h2.createPorts({
      acquireRendererRefreshGuard: async () => ({ ok: true, leaseToken: "req-f2" }),
      isRendererRefreshGuardValid: () => f2LeaseValid,
      stopStandaloneCoreStrict: async () => {
        // Simulate unexpected page reload during the HTTP shutdown await window.
        f2LeaseValid = false;
        h2.setCoreRunning(false);
      },
      prepareForLaunch: f2PrepareSpy,
      configureAndLaunch: f2ConfigureSpy
    }).ports);
    expect(f2Res).toEqual({
      ok: false,
      outcome: "blocked",
      blockedReason: "页面在刷新准备期间已重新加载，已取消本次刷新，请重试"
    });
    expect(f2PrepareSpy).not.toHaveBeenCalled();
    expect(f2ConfigureSpy).not.toHaveBeenCalled();
    expect(h2.restoreCalls).toHaveLength(1);
    expect(h2.isCoreRunning()).toBe(true);

    // F1: Destructive cancellation arriving DURING restoreFallbackRuntime must abort cleanly
    // without rendering failure UI or returning recovery-failed!
    const h3 = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: false });
    h3.setFeed(h3.relB);
    await h3.manager.stageLatest();
    const f1Harness = h3.createPorts({
      configureAndLaunch: async () => { throw new Error("candidate start failed"); },
      restoreFallbackRuntime: async () => {
        f1Harness.abort.abort();
        throw new InPlaceRefreshCancelledError("应用正在退出，已取消刷新");
      }
    });
    const f1Res = await executeInPlaceRuntimeRefresh(f1Harness.ports);
    expect(f1Res).toMatchObject({ ok: false, outcome: "blocked" });
    expect(h3.renderFailures).toHaveLength(0);
  });

  it("aborts cleanly across specified orchestrator await points including inside configureAndLaunch (P1 #2, R1)", async () => {
    for (const cancelPoint of [
      "busy",
      "waitForIdle",
      "guard",
      "stopDsh",
      "stopCore",
      "recover",
      "afterPrepare",
      "insideConfigureThrow",
      "insideConfigureReturn"
    ] as const) {
      const h = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: false });
      h.setFeed(h.relB);
      await h.manager.stageLatest();
      const configureSpy = vi.fn();

      const { abort, ports } = h.createPorts({
        getCoreBusyStatus: async () => {
          if (cancelPoint === "busy") abort.abort();
          return { status: "idle" };
        },
        waitForManagerIdle: async () => {
          await h.manager.waitForIdle();
          if (cancelPoint === "waitForIdle") abort.abort();
        },
        acquireRendererRefreshGuard: async () => {
          if (cancelPoint === "guard") abort.abort();
          return { ok: true };
        },
        stopDshEngineStrict: async () => {
          if (cancelPoint === "stopDsh") abort.abort();
        },
        stopStandaloneCoreStrict: async () => {
          if (cancelPoint === "stopCore") abort.abort();
        },
        recoverBeforePrepare: async () => {
          if (cancelPoint === "recover") abort.abort();
        },
        prepareForLaunch: async () => {
          const prepared = await h.manager.prepareForLaunch();
          if (cancelPoint === "afterPrepare") abort.abort();
          return prepared;
        },
        configureAndLaunch: async release => {
          configureSpy();
          if (cancelPoint === "insideConfigureThrow") {
            abort.abort();
            throw new InPlaceRefreshCancelledError();
          }
          if (cancelPoint === "insideConfigureReturn") {
            abort.abort();
            return { runtime: { release }, releaseId: release.releaseId, harnessInstalled: true, port: 41730 };
          }
          return { runtime: { release }, releaseId: release.releaseId, harnessInstalled: true, port: 41730 };
        }
      });

      const result = await executeInPlaceRuntimeRefresh(ports);
      expect(result.ok, cancelPoint).toBe(false);
      if (cancelPoint !== "insideConfigureThrow" && cancelPoint !== "insideConfigureReturn") {
        expect(configureSpy, cancelPoint).not.toHaveBeenCalled();
      }
      expect(h.restoreCalls, cancelPoint).toHaveLength(0);
      const state = await readRuntimeState(h.root);
      expect(state.candidateAttemptedAt, cancelPoint).toBeUndefined();
    }
  });

  it("propagates candidate stop failures without dropping handles, rejects account switches during refresh, and clears crashed Core in main.ts (R1, R2, R6)", async () => {
    const mainSource = await readFile(path.join(process.cwd(), "src", "main.ts"), "utf8");
    const helperSlice = mainSource.slice(
      mainSource.indexOf("function throwIfRefreshCancelled("),
      mainSource.indexOf("async function startUprightStandaloneCore(")
    );
    const launchSlice = mainSource.slice(
      mainSource.indexOf("async function launchUprightPluginOnlyRuntime("),
      mainSource.indexOf("function canRefreshRuntimeInPlace(")
    );
    const accountSlice = mainSource.slice(
      mainSource.indexOf("async function attestDesktopAccountScope("),
      mainSource.indexOf("async function abortDesktopAccountScope(")
    );
    const compiled = ts.transpileModule(`${helperSlice}\n${launchSlice}\n${accountSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    const rollbackSpy = vi.fn();
    const startCalls: string[] = [];
    const stubbornSupervisor = {
      info: { origin: "http://127.0.0.1:41731", url: "http://127.0.0.1:41731/", port: 41731 },
      stop: vi.fn(async () => { throw new Error("Arkme standalone core process 999 did not exit after force stop"); })
    };

    const ctx: Record<string, unknown> = {
      InPlaceRefreshCancelledError,
      appExitRequested: false,
      runtimeResetInProgress: false,
      runtimeRefreshActive: true,
      accountScopeOperationsInFlight: 0,
      dshLazyMode: true,
      uprightShellMode: true,
      appUpdateNotices: { isInstalling: () => false },
      standaloneCoreSupervisor: null,
      standaloneCorePluginPath: null,
      standaloneAuthAbort: null,
      standaloneShellVerifiedUrl: null,
      standaloneShellReadiness: null,
      activeLaunchRuntime: null,
      accountScopeTransitions: { active: false },
      accountScopeStore: {},
      clearStandaloneCoreDshTargetState: vi.fn(),
      invalidateStandaloneShellReadiness: vi.fn(),
      startUprightStandaloneCore: vi.fn(async (rt: { release?: { releaseId: string } }) => {
        startCalls.push(rt.release?.releaseId ?? "unknown");
        ctx.standaloneCoreSupervisor = stubbornSupervisor;
      }),
      verifyStandaloneCoreHealth: vi.fn(async () => { throw new Error("health failed"); }),
      verifyUprightStandaloneShellReady: vi.fn(),
      runtimeManager: {
        completeCandidate: vi.fn(),
        deferCandidateTrialUntilHarnessStart: vi.fn(),
        rollbackCandidate: rollbackSpy,
        quarantineCandidate: vi.fn()
      },
      isDeterministicRuntimeArtifactError: () => false,
      runtimeArtifactFailureCode: () => "ERR",
      RuntimePluginReadinessError: class extends Error {},
      BadRuntimeReleaseBlockedError: class extends Error {},
      runtimeEnvironment: "prod",
      launchRuntimeFromRelease: (r: unknown) => ({ release: r }),
      hasStandaloneCoreBundle: () => true,
      setDesktopDshEngineState: vi.fn(),
      buildNotInstalledDshEngineState: vi.fn(),
      logDiagnostic: vi.fn(),
      maybeLogUprightRenderReady: vi.fn(),
      fetch: vi.fn()
    };

    vm.runInNewContext(compiled, ctx);

    const candidateRuntime = {
      harnessInstalled: false,
      standalonePluginPath: "/tmp/B",
      release: {
        releaseId: "rel-B",
        probation: true,
        manifest: { artifacts: { requiredPlugin: { version: "0.2.2" } } }
      }
    };

    // R2: When candidate stop() fails in launchUprightPluginOnlyRuntime, error MUST propagate,
    // supervisor handle MUST be preserved, rollbackCandidate MUST NOT run, and fallback A MUST NOT start!
    await expect(
      (ctx.launchUprightPluginOnlyRuntime as (r: unknown, p: unknown) => Promise<unknown>)(candidateRuntime, {})
    ).rejects.toThrow("did not exit after force stop");
    expect(ctx.standaloneCoreSupervisor).toBe(stubbornSupervisor);
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(startCalls).toEqual(["rel-B"]);

    // R2: Same strict barrier in launchUprightStandaloneCoreWithLazyProbation!
    await expect(
      (ctx.launchUprightStandaloneCoreWithLazyProbation as (r: unknown, p: unknown, b: boolean, o: unknown) => Promise<unknown>)(
        { ...candidateRuntime, harnessInstalled: true },
        {},
        false,
        { validateProbationAlways: true }
      )
    ).rejects.toThrow("did not exit after force stop");
    expect(ctx.standaloneCoreSupervisor).toBe(stubbornSupervisor);
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(startCalls).toEqual(["rel-B", "rel-B"]);

    // R1: Account-scope transitions MUST reject while runtimeRefreshActive === true!
    await expect((ctx.attestDesktopAccountScope as (id: unknown) => Promise<unknown>)({ kind: "guest" }))
      .rejects.toThrow("正在刷新运行环境");
    await expect((ctx.prepareDesktopAccountScope as (id: unknown) => Promise<unknown>)({ kind: "guest" }))
      .rejects.toThrow("正在刷新运行环境");
    await expect((ctx.commitDesktopAccountScope as (ref: string) => Promise<unknown>)("ref-1"))
      .rejects.toThrow("正在刷新运行环境");

    // R6 & P1-6: Verify onExit clears standaloneCoreSupervisor and records deferredCoreCrashDuringRefresh.
    const onExitStart = mainSource.indexOf("onExit: details => {");
    const onExitEnd = mainSource.indexOf("scheduleStandaloneCoreCrashRecovery(details);", onExitStart);
    const onExitBody = mainSource.slice(onExitStart, onExitEnd);
    expect(onExitBody.indexOf("standaloneCoreSupervisor = null;")).toBeGreaterThan(-1);
    expect(onExitBody).toContain("deferredCoreCrashDuringRefresh = details;");
    expect(onExitBody.indexOf("standaloneCoreSupervisor = null;"))
      .toBeLessThan(onExitBody.indexOf("if (runtimeRefreshActive)"));

    // P1-1: Verify configureAccountScopeForRuntime & startUprightStandaloneCore cancel before mutating/spawning,
    // and attestDesktopAccountScope tracks accountScopeOperationsInFlight across awaits.
    const startCoreSlice = mainSource.slice(
      mainSource.indexOf("async function startUprightStandaloneCore("),
      mainSource.indexOf("async function launchUprightPluginOnlyRuntime(")
    );
    const cfgSlice = mainSource.slice(
      mainSource.indexOf("async function configureAccountScopeForRuntime("),
      mainSource.indexOf("async function attestDesktopAccountScope(")
    );
    const attestSlice = mainSource.slice(
      mainSource.indexOf("async function attestDesktopAccountScope("),
      mainSource.indexOf("async function prepareDesktopAccountScope(")
    );
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isRendererRefreshGuardLeaseValid("),
      mainSource.indexOf("registerDesktopLocationIpc(")
    );
    const applyInPlaceSlice = mainSource.slice(
      mainSource.indexOf("async function performApplyStagedRuntimeInPlace("),
      mainSource.indexOf("function cancelBackgroundDshHarnessInstall(")
    );
    const navPolicySlice = mainSource.slice(
      mainSource.indexOf("function installNavigationPolicy("),
      mainSource.indexOf("function decideNavigation(") > mainSource.indexOf("function installNavigationPolicy(")
        ? mainSource.indexOf("function decideNavigation(")
        : mainSource.indexOf("\n}\n", mainSource.indexOf("window.webContents.setWindowOpenHandler(")) + 3
    );
    const compiledExtra = ts.transpileModule(`${helperSlice}\n${startCoreSlice}\n${cfgSlice}\n${attestSlice}\n${guardSlice}\n${applyInPlaceSlice}\n${navPolicySlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    let releaseReconcile!: () => void;
    let releaseComputerName!: () => void;
    let computerNameEntered!: () => void;
    const computerNameReached = new Promise<void>(resolve => { computerNameEntered = resolve; });
    let releaseScopeLaunch!: () => void;
    let scopeLaunchEntered!: () => void;
    const scopeLaunchReached = new Promise<void>(resolve => { scopeLaunchEntered = resolve; });
    let stopCompletedBeforeComputerName = false;
    const supervisorConstructed = vi.fn();
    const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const sentToWindow: Array<{ channel: string; payload: unknown }> = [];
    const webContentsListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const fakeWebContents = {
      id: 77,
      isDestroyed: () => false,
      isCrashed: () => false,
      mainFrame: { url: "http://127.0.0.1:41730/" },
      getURL: () => "http://127.0.0.1:41730/",
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const set = webContentsListeners.get(event) ?? new Set();
        set.add(fn);
        webContentsListeners.set(event, set);
      },
      removeListener: (event: string, fn: (...args: unknown[]) => void) => {
        webContentsListeners.get(event)?.delete(fn);
      },
      setWindowOpenHandler: vi.fn()
    };
    const fakeWindow = { isDestroyed: () => false, webContents: fakeWebContents };
    const capturedRefreshPorts: Array<Record<string, (...args: unknown[]) => unknown>> = [];
    const warmupCancelSpy = vi.fn();
    const scheduleWarmupSpy = vi.fn();
    const dshStateUpdates: unknown[] = [];
    let warmupScheduledFlag = true;
    const extraCtx: Record<string, unknown> = {
      InPlaceRefreshCancelledError,
      RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_CHANNEL: "arkme:runtime-update-notice:refresh-guard",
      RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_REPLY_CHANNEL: "arkme:runtime-update-notice:refresh-guard-reply",
      randomUUID: () => "req-guard-1",
      setTimeout,
      clearTimeout,
      path,
      process,
      URL,
      existsSync: () => true,
      readFile: vi.fn(async () => JSON.stringify({ version: "0.2.2" })),
      app: { getVersion: () => "1.2.0", isPackaged: true, getPath: () => "/tmp/user" },
      packagedLocalTest: false,
      startupEnvironment: {},
      runtimeEnvironment: "prod",
      directoryPickerBridge: null,
      desktopCapabilityBridge: null,
      standaloneCoreRecoveryTimer: null,
      standaloneCoreRecoveryGeneration: 0,
      standaloneCoreRecoveryState: "idle",
      standaloneCoreCrashRecovery: { reset: vi.fn() },
      mainRendererRecoveryTimer: null,
      mainRendererRecoveryTimerGeneration: null,
      standaloneCoreSupervisor: {
        info: { origin: "http://127.0.0.1:41730", port: 41730 },
        hasUnexitedChild: false,
        stop: vi.fn(async () => { stopCompletedBeforeComputerName = true; })
      },
      standaloneCorePluginPath: null,
      standaloneAuthAbort: null,
      startupPluginVersion: undefined,
      startupVersionReadGeneration: 0,
      cachedDesktopComputerNamePromise: new Promise<string>(resolve => {
        releaseComputerName = () => resolve("MacBook");
      }),
      standaloneCoreAssetPaths: () => {
        computerNameEntered();
        return { coreEntryPath: "/tmp/core.mjs" };
      },
      harnessNodeModulesPath: () => undefined,
      pluginHostEnvironment: () => ({}),
      invalidateStandaloneShellReadiness: vi.fn(),
      clearStandaloneCoreDshTargetState: vi.fn(),
      pluginSupportsDesktopThemePreference: () => true,
      setActiveRuntimeOwnsDesktopTheme: vi.fn(),
      StandaloneCoreSupervisor: class {
        constructor() { supervisorConstructed(); }
      },
      appExitRequested: false,
      runtimeResetInProgress: false,
      runtimeRefreshActive: false,
      runtimeRefreshOwnNavigation: false,
      unexpectedNavigationDuringRefresh: false,
      deferredCoreCrashDuringRefresh: null,
      deferredMainRendererCrashDuringRefresh: null,
      mainRendererGone: false,
      mainRendererGoneGeneration: 0,
      scheduleMainRendererRecovery: vi.fn(),
      pendingWorkspaceSelectionAfterDshReady: false,
      dshEngineGeneration: 0,
      dshLazyMode: false,
      uprightShellMode: true,
      desktopDshEngineState: { upright: true, status: "idle", installed: true, lazy: false, warmupScheduled: true },
      setDesktopDshEngineState: (next: unknown) => {
        extraCtx.desktopDshEngineState = next;
        dshStateUpdates.push(next);
      },
      dshWarmupScheduler: {
        isScheduled: () => warmupScheduledFlag,
        cancel: () => { warmupScheduledFlag = false; warmupCancelSpy(); }
      },
      scheduleDeferredDshWarmup: () => { warmupScheduledFlag = true; scheduleWarmupSpy(); },
      scheduleStandaloneCoreCrashRecovery: vi.fn(),
      activeLaunchRuntime: { harnessInstalled: true, standalonePluginPath: "/tmp/p", release: { releaseId: "rel-A" } },
      runtimeManager: {
        waitForIdle: vi.fn(async () => undefined),
        stagedCandidateReleaseId: vi.fn(async () => "rel-B"),
        activeCandidateReleaseId: vi.fn(async () => undefined),
        resolveActiveRelease: vi.fn(async () => undefined)
      },
      executeInPlaceRuntimeRefresh: async (ports: Record<string, (...args: unknown[]) => unknown>) => {
        capturedRefreshPorts.push(ports);
        return { ok: false, outcome: "blocked" };
      },
      canRefreshRuntimeInPlace: () => true,
      runtimeUpdateNotices: { isSuppressedByAppUpdate: () => false },
      dshHarnessInstallPromise: null,
      dshEngineStartPromise: null,
      longArticleWindows: { size: 0 },
      callWindow: { isVisible: () => false },
      rendererRuntimePageState: { status: "ready", directRecordingBusy: false, pendingLocalRecordings: false },
      activeHarnessOrigin: "http://127.0.0.1:41730",
      statusPageUrl: "file:///status.html",
      installGameWindowNative: () => ({ handle: () => false }),
      installAttachmentPreviewNative: () => ({ handle: () => false }),
      installDayReviewConfirmationWindow: () => ({ handle: () => false }),
      decideNavigation: () => ({ kind: "allow" }),
      enqueueAppAction: vi.fn(),
      openExternalBrowser: vi.fn(),
      showRecordingLinkError: vi.fn(),
      logDiagnostic: vi.fn(),
      renderFailure: vi.fn(),
      launchRuntimeFromRelease: (r: unknown) => ({ standalonePluginPath: "/tmp/A", harnessInstalled: true, release: r }),
      accountScopeLaunchPaths: () => ({ dshHome: "/tmp/dsh", harnessLogPath: "/tmp/dsh/harness.log", userDataPath: "/tmp/user", accountScopeRequired: false, runtimeScopeRef: "" }),
      accountScopeOperationsInFlight: 0,
      accountScopeTransitions: { active: false },
      accountScopeRelaunchScheduled: false,
      accountScopeStore: {
        reconcile: vi.fn(() => new Promise(resolve => {
          releaseReconcile = () => resolve({ status: "ready", launch: { dshHome: "/tmp/new" } });
        }))
      },
      activeAccountScope: { dshHome: "/tmp/old" },
      accountScopeReady: true,
      accountScopeChoices: [],
      masChannel: false,
      desktopSessionSelection: { invalidate: vi.fn() },
      DshAccountScopeStore: class {
        launch() {
          scopeLaunchEntered();
          return new Promise(resolve => {
            releaseScopeLaunch = () => resolve({ dshHome: "/tmp/launched" });
          });
        }
        async configured() { return false; }
        async legacyLaunch() { return { dshHome: "/tmp/legacy" }; }
      },
      arkmePluginSupportsDesktopAccountScope: async () => true,
      ensurePreviousHarnessExitedOnce: vi.fn(),
      runtimeDataStore: null,
      appUpdateNotices: { isInstalling: () => false },
      arkoQuickWindow: { invalidate: vi.fn() },
      clearRuntimeTransientRetryTimer: vi.fn(),
      conversationWindows: { size: 0, prepareToClose: vi.fn(async () => undefined) },
      renderAccountScopeWaiting: vi.fn(),
      refreshAccountScopeMenu: vi.fn(),
      revealAttestedHarness: vi.fn(),
      scheduleAccountScopeRelaunch: vi.fn(),
      mainWindow: fakeWindow,
      rendererPageStateGeneration: 1,
      activeRendererRefreshGuardLease: null,
      isCurrentHarnessSender: (id: number, url: string) => id === 77 && url.startsWith("http://127.0.0.1:41730"),
      ipcMain: {
        on: (ch: string, fn: (...args: unknown[]) => void) => {
          const set = ipcListeners.get(ch) ?? new Set();
          set.add(fn);
          ipcListeners.set(ch, set);
        },
        removeListener: (ch: string, fn: (...args: unknown[]) => void) => {
          ipcListeners.get(ch)?.delete(fn);
        }
      },
      safeSendToWindow: (_win: unknown, channel: string, payload: unknown) => {
        sentToWindow.push({ channel, payload });
        return true;
      }
    };
    vm.runInNewContext(compiledExtra, extraCtx);

    // P1-1: startUprightStandaloneCore actually passes stop() and reaches cachedDesktopComputerNamePromise,
    // THEN aborts and never instantiates StandaloneCoreSupervisor!
    const coreAbort = new AbortController();
    const startCoreTask = (extraCtx.startUprightStandaloneCore as (r: unknown, p: unknown, o: unknown) => Promise<void>)(
      { standalonePluginPath: "/tmp/p", runtimeManaged: true, release: { releaseId: "rel-B", manifest: { artifacts: { requiredPlugin: { version: "0.2.2" } } } } },
      { dshHome: "/tmp/dsh", harnessLogPath: "/tmp/dsh/harness.log", userDataPath: "/tmp/user", accountScopeRequired: false, runtimeScopeRef: "" },
      { signal: coreAbort.signal }
    );
    await computerNameReached;
    expect(stopCompletedBeforeComputerName).toBe(true);
    coreAbort.abort();
    releaseComputerName();
    await expect(startCoreTask).rejects.toBeInstanceOf(InPlaceRefreshCancelledError);
    expect(supervisorConstructed).not.toHaveBeenCalled();

    // P1-1: configureAccountScopeForRuntime aborts MID-store.launch() without mutating activeAccountScope!
    const cfgAbort = new AbortController();
    const cfgTask = (extraCtx.configureAccountScopeForRuntime as (u: string, r: unknown, s: AbortSignal) => Promise<void>)(
      "/tmp/user",
      { standalonePluginPath: "/tmp/p", runtimeManaged: true },
      cfgAbort.signal
    );
    await scopeLaunchReached;
    cfgAbort.abort();
    releaseScopeLaunch();
    await expect(cfgTask).rejects.toBeInstanceOf(InPlaceRefreshCancelledError);
    expect(extraCtx.activeAccountScope).toEqual({ dshHome: "/tmp/old" });

    // P1-1: attestDesktopAccountScope exposes accountScopeOperationsInFlight=1 while awaiting reconcile,
    // and rejects without overwriting activeAccountScope if runtimeRefreshActive flips true!
    const attestTask = (extraCtx.attestDesktopAccountScope as (id: unknown) => Promise<unknown>)({ kind: "guest" });
    await vi.waitFor(() => expect(releaseReconcile).toBeTypeOf("function"));
    expect(extraCtx.accountScopeOperationsInFlight).toBe(1);
    extraCtx.runtimeRefreshActive = true;
    releaseReconcile();
    await expect(attestTask).rejects.toThrow("正在刷新运行环境");
    expect(extraCtx.accountScopeOperationsInFlight).toBe(0);
    expect(extraCtx.activeAccountScope).toEqual({ dshHome: "/tmp/old" });
    extraCtx.runtimeRefreshActive = false;

    // F1 & F4: Capture real performApplyStagedRuntimeInPlace ports to verify:
    // (a) restoreFallbackRuntime propagates signal and aborts cleanly mid-configure without spawning Core;
    // (b) beginStopPhase cancels warmup + clears warmupScheduled, and endRefreshPhase restores warmup on early abort!
    const f1Abort = new AbortController();
    extraCtx.standaloneCoreSupervisor = { info: { origin: "http://127.0.0.1:41730", port: 41730 }, hasUnexitedChild: false };
    await (extraCtx.performApplyStagedRuntimeInPlace as (s: AbortSignal) => Promise<unknown>)(f1Abort.signal);
    const livePorts = capturedRefreshPorts.at(-1)!;

    // F4: beginStopPhase cancels scheduled warmup & updates state; endRefreshPhase restores warmup when Core is alive.
    warmupScheduledFlag = true;
    scheduleWarmupSpy.mockClear();
    warmupCancelSpy.mockClear();
    livePorts.beginStopPhase!();
    expect(warmupCancelSpy).toHaveBeenCalledTimes(1);
    expect((extraCtx.desktopDshEngineState as { warmupScheduled: boolean }).warmupScheduled).toBe(false);
    livePorts.endRefreshPhase!();
    expect(scheduleWarmupSpy).toHaveBeenCalledTimes(1);

    // F1: restoreFallbackRuntime propagates signal into configureAccountScopeForRuntime and never starts Core once aborted!
    let fallbackScopeEntered!: () => void;
    const fallbackScopeReached = new Promise<void>(resolve => { fallbackScopeEntered = resolve; });
    let releaseFallbackScope!: () => void;
    extraCtx.DshAccountScopeStore = class {
      launch() {
        fallbackScopeEntered();
        return new Promise(resolve => { releaseFallbackScope = () => resolve({ dshHome: "/tmp/fallback" }); });
      }
      async configured() { return false; }
      async legacyLaunch() { return { dshHome: "/tmp/legacy" }; }
    };
    extraCtx.standaloneCoreSupervisor = null;
    supervisorConstructed.mockClear();
    const restoreTask = livePorts.restoreFallbackRuntime!(
      { previousRuntime: null, previousReleaseId: "rel-A", previousPort: 41730, previousOrigin: "http://127.0.0.1:41730", savedRouteUrl: "" },
      { releaseId: "rel-A", standalonePluginPath: "/tmp/A", harnessInstalled: true }
    ) as Promise<void>;
    await fallbackScopeReached;
    f1Abort.abort();
    releaseFallbackScope();
    await expect(restoreTask).rejects.toBeInstanceOf(InPlaceRefreshCancelledError);
    expect(supervisorConstructed).not.toHaveBeenCalled();

    // F2: installNavigationPolicy blocks unexpected will-navigate during runtimeRefreshActive,
    // while allowing the refresh transaction's own navigation (runtimeRefreshOwnNavigation=true).
    (extraCtx.installNavigationPolicy as (w: unknown) => void)(fakeWindow);
    const willNavigateListeners = [...(webContentsListeners.get("will-navigate") ?? [])];
    expect(willNavigateListeners.length).toBeGreaterThan(0);
    const navPrevented = vi.fn();
    extraCtx.runtimeRefreshActive = true;
    extraCtx.runtimeRefreshOwnNavigation = false;
    willNavigateListeners[0]!({ preventDefault: navPrevented }, "http://127.0.0.1:41730/other");
    expect(navPrevented).toHaveBeenCalledTimes(1);
    const ownNavPrevented = vi.fn();
    extraCtx.runtimeRefreshOwnNavigation = true;
    willNavigateListeners[0]!({ preventDefault: ownNavPrevented }, "http://127.0.0.1:41730/");
    expect(ownNavPrevented).not.toHaveBeenCalled();
    extraCtx.runtimeRefreshActive = false;
    extraCtx.runtimeRefreshOwnNavigation = false;

    // P1-3 & P2-1: requestRendererRefreshGuard ignores untrusted sender, validates lease against docGen,
    // and sends release immediately on timeout!
    const acquirePromise = (extraCtx.requestRendererRefreshGuard as (a: "acquire", t: number) => Promise<{ ok: boolean; leaseToken?: string }>)("acquire", 500);
    const replyListeners = [...(ipcListeners.get("arkme:runtime-update-notice:refresh-guard-reply") ?? [])];
    expect(replyListeners).toHaveLength(1);
    // Untrusted sender must be ignored.
    replyListeners[0]!({ sender: { id: 999, mainFrame: { url: "https://evil.test/" } }, senderFrame: { url: "https://evil.test/" } }, { requestId: "req-guard-1", ok: true });
    // Trusted sender succeeds and binds leaseToken to docGen=1.
    replyListeners[0]!({ sender: { id: 77, mainFrame: fakeWebContents.mainFrame }, senderFrame: fakeWebContents.mainFrame }, { requestId: "req-guard-1", ok: true });
    const acquired = await acquirePromise;
    expect(acquired).toEqual({ ok: true, leaseToken: "req-guard-1" });
    expect((extraCtx.isRendererRefreshGuardLeaseValid as (t: string) => boolean)("req-guard-1")).toBe(true);
    // Unexpected document reload bumps rendererPageStateGeneration -> lease immediately becomes invalid!
    extraCtx.rendererPageStateGeneration = 2;
    expect((extraCtx.isRendererRefreshGuardLeaseValid as (t: string) => boolean)("req-guard-1")).toBe(false);

    // Timeout sends immediate cancel/release IPC to renderer!
    sentToWindow.length = 0;
    const timedOut = await (extraCtx.requestRendererRefreshGuard as (a: "acquire", t: number) => Promise<{ ok: boolean; reason?: string; leaseToken?: string }>)("acquire", 60);
    expect(timedOut).toEqual({ ok: false, reason: "timeout", leaseToken: "req-guard-1" });
    expect(sentToWindow).toContainEqual({
      channel: "arkme:runtime-update-notice:refresh-guard",
      payload: { requestId: "req-guard-1", action: "release" }
    });

    // P1-A: Unexpected navigation during candidate supervisor.start() OR pre-commit shell-readiness wait
    // MUST strictly stop the candidate Core, NEVER load candidate URL / NEVER commit, and reject with InPlaceRefreshCancelledError!
    const p1aLaunchSlice = mainSource.slice(
      mainSource.indexOf("async function launchUprightPluginOnlyRuntime("),
      mainSource.indexOf("function canRefreshRuntimeInPlace(")
    );
    const compiledP1a = ts.transpileModule(`${helperSlice}\n${startCoreSlice}\n${p1aLaunchSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;
    let startPendingResolve!: (v: unknown) => void;
    let startPendingEntered!: () => void;
    let startEnteredPromise = new Promise<void>(resolve => { startPendingEntered = resolve; });
    const candidateStopSpy = vi.fn(async () => undefined);
    const loadUrlSpy = vi.fn(async () => undefined);
    const completeCandidateSpy = vi.fn(async () => undefined);
    let shellReadyEntered!: () => void;
    let releaseShellReady!: () => void;
    let shellReadyReached = new Promise<void>(resolve => { shellReadyEntered = resolve; });
    let holdShellReady = true;
    let holdStart = true;
    const verifyHealthSpy = vi.fn(async () => undefined);
    let shellReadinessValue: Promise<void> | null = null;
    const p1aCtx: Record<string, unknown> = {
      InPlaceRefreshCancelledError,
      AbortController,
      path,
      process,
      URL,
      readFile: vi.fn(async () => JSON.stringify({ version: "0.2.2" })),
      app: { getVersion: () => "1.2.0", isPackaged: true },
      packagedLocalTest: false,
      startupEnvironment: {},
      runtimeEnvironment: "prod",
      masChannel: false,
      uprightShellMode: true,
      dshLazyMode: false,
      appExitRequested: false,
      runtimeResetInProgress: false,
      runtimeRefreshActive: true,
      runtimeRefreshOwnNavigation: false,
      unexpectedNavigationDuringRefresh: false,
      appUpdateNotices: { isInstalling: () => false },
      directoryPickerBridge: null,
      desktopCapabilityBridge: null,
      standaloneCoreRecoveryTimer: null,
      standaloneCoreRecoveryGeneration: 0,
      standaloneCoreRecoveryState: "idle",
      mainRendererRecoveryTimer: null,
      mainRendererRecoveryTimerGeneration: null,
      standaloneCoreSupervisor: null,
      standaloneCorePluginPath: null,
      standaloneAuthAbort: null,
      standaloneShellVerifiedUrl: null,
      dshBackgroundAuthSession: null,
      harnessAuthSession: null,
      activeHarnessOrigin: null,
      activeLaunchRuntime: null,
      startupPluginVersion: undefined,
      startupVersionReadGeneration: 0,
      mainRendererGone: false,
      mainRendererGoneGeneration: 0,
      runtimeFailureVisible: false,
      cachedDesktopComputerNamePromise: Promise.resolve("MacBook"),
      standaloneCoreAssetPaths: () => ({ coreEntryPath: "/tmp/core.mjs" }),
      harnessNodeModulesPath: () => undefined,
      pluginHostEnvironment: () => ({}),
      invalidateStandaloneShellReadiness: vi.fn(() => {
        p1aCtx.standaloneShellVerifiedUrl = null;
        shellReadinessValue = null;
      }),
      clearStandaloneCoreDshTargetState: vi.fn(),
      pluginSupportsDesktopThemePreference: () => true,
      setActiveRuntimeOwnsDesktopTheme: vi.fn(),
      armStandaloneShellReadiness: vi.fn(() => {
        if (!holdShellReady) {
          p1aCtx.standaloneShellVerifiedUrl = "http://127.0.0.1:41731/";
          shellReadinessValue = Promise.resolve();
          return;
        }
        shellReadinessValue = new Promise<void>(resolve => {
          releaseShellReady = () => {
            p1aCtx.standaloneShellVerifiedUrl = "http://127.0.0.1:41731/";
            resolve();
          };
        });
      }),
      deepLinks: { peek: () => undefined, markDelivered: vi.fn() },
      resolveInPlaceRefreshUrl: (_s: string, _p: string | null, o: string) => `${o}/`,
      resolveStandaloneLaunchNavigationMode,
      startupDiagnostics: { cancel: vi.fn() },
      logDiagnostic: vi.fn(),
      logUprightTiming: vi.fn(),
      maybeLogUprightRenderReady: vi.fn(),
      mainWindow: {
        isDestroyed: () => false,
        isVisible: () => true,
        loadURL: loadUrlSpy,
        webContents: { isDestroyed: () => false, isCrashed: () => false, getURL: () => "about:blank" }
      },
      StandaloneCoreSupervisor: class {
        info = { origin: "http://127.0.0.1:41731", url: "http://127.0.0.1:41731/", port: 41731, pid: 1234 };
        stop = candidateStopSpy;
        start() {
          if (holdStart) {
            startPendingEntered();
            return new Promise(resolve => { startPendingResolve = resolve; });
          }
          return Promise.resolve(this.info);
        }
      },
      verifyStandaloneCoreHealth: verifyHealthSpy,
      runtimeManager: {
        completeCandidate: completeCandidateSpy,
        deferCandidateTrialUntilHarnessStart: vi.fn(async () => undefined),
        rollbackCandidate: vi.fn(),
        quarantineCandidate: vi.fn()
      },
      isDeterministicRuntimeArtifactError: () => false,
      runtimeArtifactFailureCode: () => "ERR",
      RuntimePluginReadinessError: class extends Error {},
      BadRuntimeReleaseBlockedError: class extends Error {},
      launchRuntimeFromRelease: (r: unknown) => ({ release: r }),
      hasStandaloneCoreBundle: () => true,
      setDesktopDshEngineState: vi.fn(),
      buildNotInstalledDshEngineState: vi.fn(),
      fetch: vi.fn()
    };
    Object.defineProperty(p1aCtx, "standaloneShellReadiness", {
      enumerable: true,
      configurable: true,
      get() {
        // Triggered specifically when verifyUprightStandaloneShellReady() reads standaloneShellReadiness
        // AFTER verifyStandaloneCoreHealth() has already completed (P2-T2).
        if (holdShellReady && shellReadinessValue !== null) shellReadyEntered();
        return shellReadinessValue;
      },
      set(next: Promise<void> | null) {
        shellReadinessValue = next;
      }
    });
    vm.runInNewContext(compiledP1a, p1aCtx);

    const p1aRuntime = {
      harnessInstalled: false,
      standalonePluginPath: "/tmp/B",
      runtimeManaged: true,
      release: { releaseId: "rel-B", probation: true, manifest: { artifacts: { requiredPlugin: { version: "0.2.2" } } } }
    };
    const p1aPaths = { dshHome: "/tmp/dsh", harnessLogPath: "/tmp/dsh/harness.log", userDataPath: "/tmp/user", accountScopeRequired: false, runtimeScopeRef: "" };

    // Case 1: Unexpected navigation fires WHILE supervisor.start() is awaiting -> candidate stopped strictly, NEVER loads URL or commits!
    const startNavTask = (p1aCtx.launchUprightPluginOnlyRuntime as (r: unknown, p: unknown, b: boolean, o: unknown) => Promise<unknown>)(
      p1aRuntime,
      p1aPaths,
      false,
      { abortOnUnexpectedNavigation: true, signal: new AbortController().signal }
    );
    await startEnteredPromise;
    p1aCtx.unexpectedNavigationDuringRefresh = true;
    startPendingResolve({ origin: "http://127.0.0.1:41731", url: "http://127.0.0.1:41731/", port: 41731, pid: 1234 });
    await expect(startNavTask).rejects.toBeInstanceOf(InPlaceRefreshCancelledError);
    expect(candidateStopSpy).toHaveBeenCalledTimes(1);
    expect(loadUrlSpy).not.toHaveBeenCalled();
    expect(completeCandidateSpy).not.toHaveBeenCalled();
    expect(p1aCtx.standaloneCoreSupervisor).toBeNull();

    // Case 2 (P2-T2): Unexpected navigation fires AFTER verifyStandaloneCoreHealth() completes,
    // while verifyUprightStandaloneShellReady() is actively awaiting readiness!
    holdStart = false;
    holdShellReady = true;
    p1aCtx.unexpectedNavigationDuringRefresh = false;
    candidateStopSpy.mockClear();
    loadUrlSpy.mockClear();
    verifyHealthSpy.mockClear();
    completeCandidateSpy.mockClear();
    shellReadyReached = new Promise<void>(resolve => { shellReadyEntered = resolve; });
    const preCommitNavTask = (p1aCtx.launchUprightPluginOnlyRuntime as (r: unknown, p: unknown, b: boolean, o: unknown) => Promise<unknown>)(
      p1aRuntime,
      p1aPaths,
      false,
      { abortOnUnexpectedNavigation: true, signal: new AbortController().signal }
    );
    await shellReadyReached;
    expect(loadUrlSpy).toHaveBeenCalledTimes(1);
    expect(verifyHealthSpy).toHaveBeenCalledTimes(1);
    p1aCtx.unexpectedNavigationDuringRefresh = true;
    releaseShellReady();
    await expect(preCommitNavTask).rejects.toBeInstanceOf(InPlaceRefreshCancelledError);
    expect(candidateStopSpy).toHaveBeenCalledTimes(1);
    expect(completeCandidateSpy).not.toHaveBeenCalled();
    expect(p1aCtx.standaloneCoreSupervisor).toBeNull();

    // Case 3 (P1-A commit-internal race): Real ElectronRuntimeManager.completeCandidate() paused inside
    // readState() AND waiting in the state-commit queue MUST abort BEFORE promoting candidate B to active!
    const commitHarness = await createTransactionHarness({ harnessInstalled: false, dshLazyMode: false });
    commitHarness.setFeed(commitHarness.relB);
    await commitHarness.manager.stageLatest();
    const preparedB = await commitHarness.manager.prepareForLaunch();
    expect(preparedB.releaseId).toBe(commitHarness.relB.releaseId);

    // 3a: Unexpected navigation fires while completeCandidate() is awaiting readState().
    const origReadState = (commitHarness.manager as unknown as { readState(): Promise<unknown> }).readState.bind(commitHarness.manager);
    let readStateEntered!: () => void;
    let releaseReadState!: () => void;
    const readStateReached = new Promise<void>(resolve => { readStateEntered = resolve; });
    const readStateSpy = vi.spyOn(
      commitHarness.manager as unknown as { readState(): Promise<unknown> },
      "readState"
    ).mockImplementationOnce(async () => {
      const state = await origReadState();
      readStateEntered();
      await new Promise<void>(resolve => { releaseReadState = resolve; });
      return state;
    });

    holdShellReady = false;
    p1aCtx.unexpectedNavigationDuringRefresh = false;
    p1aCtx.runtimeManager = commitHarness.manager;
    candidateStopSpy.mockClear();
    const realCommitTask = (p1aCtx.launchUprightPluginOnlyRuntime as (r: unknown, p: unknown, b: boolean, o: unknown) => Promise<unknown>)(
      {
        harnessInstalled: false,
        standalonePluginPath: preparedB.standalonePluginPath,
        runtimeManaged: true,
        release: preparedB
      },
      p1aPaths,
      false,
      { abortOnUnexpectedNavigation: true, signal: new AbortController().signal }
    );
    await readStateReached;
    // Inject unexpected navigation while completeCandidate() is suspended inside readState().
    p1aCtx.unexpectedNavigationDuringRefresh = true;
    releaseReadState();
    await expect(realCommitTask).rejects.toBeInstanceOf(InPlaceRefreshCancelledError);
    expect(candidateStopSpy).toHaveBeenCalledTimes(1);
    expect(p1aCtx.standaloneCoreSupervisor).toBeNull();
    const stateAfterReadStateAbort = await readRuntimeState(commitHarness.root);
    expect(stateAfterReadStateAbort.activeReleaseId).toBe(commitHarness.relA.releaseId);
    expect(stateAfterReadStateAbort.candidateReleaseId).toBe(commitHarness.relB.releaseId);
    readStateSpy.mockRestore();

    // 3b: Unexpected navigation fires while completeCandidate() is waiting in the state-commit queue.
    let queueBlockerEntered!: () => void;
    let releaseQueueBlocker!: () => void;
    const queueBlockerReached = new Promise<void>(resolve => { queueBlockerEntered = resolve; });
    const queueSpy = vi.spyOn(
      commitHarness.manager as unknown as { readState(): Promise<unknown> },
      "readState"
    ).mockImplementationOnce(async () => {
      const state = await origReadState();
      queueBlockerEntered();
      await new Promise<void>(resolve => { releaseQueueBlocker = resolve; });
      return state;
    });
    const priorCommit = commitHarness.manager.deferCandidateTrialUntilHarnessStart("non-matching-id");
    await queueBlockerReached;
    let queueAborted = false;
    const queuedComplete = commitHarness.manager.completeCandidate(commitHarness.relB.releaseId, {
      assertCanCommit: () => {
        if (queueAborted) throw new InPlaceRefreshCancelledError("navigated while queued");
      }
    });
    queueAborted = true;
    releaseQueueBlocker();
    await priorCommit;
    await expect(queuedComplete).rejects.toBeInstanceOf(InPlaceRefreshCancelledError);
    const stateAfterQueueAbort = await readRuntimeState(commitHarness.root);
    expect(stateAfterQueueAbort.activeReleaseId).toBe(commitHarness.relA.releaseId);
    expect(stateAfterQueueAbort.candidateReleaseId).toBe(commitHarness.relB.releaseId);
    queueSpy.mockRestore();

    // 3c (P1-A writeDurableJson I/O boundaries): Injecting invalidation during open/writeFile/sync/close
    // MUST abort BEFORE renameSync, clean up the temporary file, and NEVER overwrite destination!
    const managerSource = await readFile(path.join(process.cwd(), "src", "runtime", "manager.ts"), "utf8");
    const writeDurableSlice = managerSource.slice(managerSource.indexOf("async function writeDurableJson("));
    const compiledWriteDurable = ts.transpileModule(writeDurableSlice, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;
    for (const failStage of ["open", "writeFile", "sync", "close"] as const) {
      let aborted = false;
      const renameSyncSpy = vi.fn();
      const renameSpy = vi.fn();
      const rmSpy = vi.fn(async () => undefined);
      const wdCtx: Record<string, unknown> = {
        process: { pid: 4242 },
        randomUUID: () => `uuid-${failStage}`,
        open: async () => {
          if (failStage === "open") aborted = true;
          return {
            writeFile: async () => { if (failStage === "writeFile") aborted = true; },
            sync: async () => { if (failStage === "sync") aborted = true; },
            close: async () => { if (failStage === "close") aborted = true; }
          };
        },
        renameSync: renameSyncSpy,
        rename: renameSpy,
        rm: rmSpy
      };
      vm.runInNewContext(compiledWriteDurable, wdCtx);
      await expect(
        (wdCtx.writeDurableJson as (d: string, v: unknown, a: () => void) => Promise<void>)(
          "/tmp/state.json",
          { activeReleaseId: "rel-B" },
          () => { if (aborted) throw new InPlaceRefreshCancelledError(`aborted-at-${failStage}`); }
        )
      ).rejects.toThrow(`aborted-at-${failStage}`);
      expect(renameSyncSpy, failStage).not.toHaveBeenCalled();
      expect(renameSpy, failStage).not.toHaveBeenCalled();
      expect(rmSpy, failStage).toHaveBeenCalledWith(`/tmp/state.json.4242.uuid-${failStage}.tmp`, { force: true });
    }
    // When validity holds through close(), writeDurableJson commits atomically via synchronous renameSync.
    const committedRenameSync = vi.fn();
    const validWdCtx: Record<string, unknown> = {
      process: { pid: 4242 },
      randomUUID: () => "uuid-ok",
      open: async () => ({
        writeFile: async () => undefined,
        sync: async () => undefined,
        close: async () => undefined
      }),
      renameSync: committedRenameSync,
      rename: vi.fn(),
      rm: vi.fn(async () => undefined)
    };
    vm.runInNewContext(compiledWriteDurable, validWdCtx);
    await (validWdCtx.writeDurableJson as (d: string, v: unknown, a: () => void) => Promise<void>)(
      "/tmp/state.json",
      { activeReleaseId: "rel-B" },
      () => undefined
    );
    expect(committedRenameSync).toHaveBeenCalledWith("/tmp/state.json.4242.uuid-ok.tmp", "/tmp/state.json");

    // P1-B: Early renderer crash suppressed during runtimeRefreshActive MUST replay scheduleMainRendererRecovery in endRefreshPhase()!
    const rendererRecoverySpy = extraCtx.scheduleMainRendererRecovery as ReturnType<typeof vi.fn>;
    rendererRecoverySpy.mockClear();
    extraCtx.standaloneCoreSupervisor = { info: { origin: "http://127.0.0.1:41730", port: 41730 }, hasUnexitedChild: false };
    livePorts.beginStopPhase!();
    const crashDetails = { reason: "crashed", exitCode: 11 };
    extraCtx.mainRendererGone = true;
    extraCtx.mainRendererGoneGeneration = 5;
    extraCtx.deferredMainRendererCrashDuringRefresh = { details: crashDetails, goneGeneration: 5 };
    livePorts.endRefreshPhase!();
    expect(rendererRecoverySpy).toHaveBeenCalledTimes(1);
    expect(rendererRecoverySpy).toHaveBeenCalledWith(crashDetails);

    // If page already recovered (mainRendererGone=false) before endRefreshPhase(), do NOT double-schedule recovery!
    rendererRecoverySpy.mockClear();
    livePorts.beginStopPhase!();
    extraCtx.mainRendererGone = false;
    extraCtx.mainRendererGoneGeneration = 6;
    extraCtx.deferredMainRendererCrashDuringRefresh = { details: crashDetails, goneGeneration: 6 };
    livePorts.endRefreshPhase!();
    expect(rendererRecoverySpy).not.toHaveBeenCalled();
  });

  it("waits briefly for transient active-request RPCs to settle in pre-flight and core-stop while aborting promptly on cancellation", async () => {
    const h = await createTransactionHarness({ harnessInstalled: false, dshLazyMode: true });
    h.setFeed(h.relB);
    await h.manager.stageLatest();

    // 1. Transient active-request clears on 2nd busy-status probe AND 2nd core-stop attempt -> refresh succeeds!
    let busyProbes = 0;
    let stopAttempts = 0;
    const basePorts = h.createPorts().ports;
    const settled = await executeInPlaceRuntimeRefresh(h.createPorts({
      getCoreBusyStatus: async () => {
        busyProbes += 1;
        if (busyProbes === 1) return { status: "busy", reasons: ["active-request"] };
        return { status: "idle" };
      },
      stopStandaloneCoreStrict: async options => {
        stopAttempts += 1;
        if (stopAttempts === 1) throw new StandaloneCoreBusyError(["active-request"]);
        await basePorts.stopStandaloneCoreStrict(options);
      }
    }).ports);
    expect(settled).toEqual({ ok: true, outcome: "applied" });
    expect(busyProbes).toBe(2);
    expect(stopAttempts).toBe(2);
    expect(h.getActiveRuntime().release.releaseId).toBe(h.relB.releaseId);

    // 2. Cancellation during transient active-request wait aborts immediately without waiting full settle window!
    const h2 = await createTransactionHarness({ harnessInstalled: true, dshLazyMode: false });
    h2.setFeed(h2.relB);
    await h2.manager.stageLatest();
    const startedAt = Date.now();
    const { abort, ports } = h2.createPorts({
      stopStandaloneCoreStrict: async () => {
        setTimeout(() => abort.abort(), 30);
        throw new StandaloneCoreBusyError(["active-request"]);
      }
    });
    const cancelled = await executeInPlaceRuntimeRefresh(ports);
    expect(cancelled).toMatchObject({ ok: false, outcome: "blocked" });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(h2.getActiveRuntime().release.releaseId).toBe(h2.relA.releaseId);
  });

  it("enforces shared pre-flight safety gates and renderer freeze lease for desktop restart/app-update", async () => {
    const releaseSpy = vi.fn();
    const baseSafetyPorts = {
      isAccountScopeTransitionActive: () => false,
      isDshHarnessInstallInFlight: () => false,
      isDshEngineStarting: () => false,
      hasOpenLongArticleWindows: () => false,
      hasOpenConversationWindows: () => false,
      hasOpenMiniAppWindows: () => false,
      isCallWindowVisible: () => false,
      hasActiveHarnessRenderer: () => true,
      getPageState: (): RuntimeRefreshPageState => ({ status: "ready", directRecordingBusy: false, pendingLocalRecordings: false }),
      prepareConversationWindowsToClose: async () => undefined,
      acquireRendererRefreshGuard: async () => ({ ok: true as const, leaseToken: "lease-1" }),
      isRendererRefreshGuardValid: () => true,
      releaseRendererRefreshGuard: releaseSpy
    };

    // Blocks when direct recording is busy without calling acquire.
    const recordingBlocked = await executeSafeDesktopRestartGate({
      ...baseSafetyPorts,
      getPageState: () => ({ status: "ready", directRecordingBusy: true, pendingLocalRecordings: false })
    }, "安装客户端更新");
    expect(recordingBlocked).toEqual({
      ok: false,
      blockedReason: "正在进行本地录音或保存，请完成后再安装客户端更新"
    });

    // Blocks when conversation draft save fails.
    const draftBlocked = await executeSafeDesktopRestartGate({
      ...baseSafetyPorts,
      prepareConversationWindowsToClose: async () => { throw new ConversationDraftSaveError("draft failed"); }
    }, "重启更新");
    expect(draftBlocked).toEqual({
      ok: false,
      blockedReason: "请先保存当前草稿后再重启更新"
    });

    // Acquires freeze lease on clean state and exposes idempotent releaseGuard.
    const okGate = await executeSafeDesktopRestartGate(baseSafetyPorts, "重启更新");
    expect(okGate.ok).toBe(true);
    if (okGate.ok) {
      okGate.releaseGuard();
      okGate.releaseGuard();
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledWith("lease-1");
    }

    // Activation policy sanity check: 3.0.118/3.0.119 denied, 3.0.120 allowed.
    expect(evaluateRuntimeActivationPolicy({
      inPlaceSupported: true,
      activePluginVersion: "3.0.118",
      consecutiveActiveRequestBlocks: 0
    })).toMatchObject({ primaryMode: "restart", reason: "denied-source-plugin-version" });
    expect(evaluateRuntimeActivationPolicy({
      inPlaceSupported: true,
      activePluginVersion: "3.0.120",
      consecutiveActiveRequestBlocks: 0
    })).toMatchObject({ primaryMode: "refresh", restartFallbackAvailable: false });
  });
});
