import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { DshAccountScopeStore } from "../src/dsh-account-scope.js";
import { HarnessPageReadiness } from "../src/harness-page-ready.js";
import { RuntimeDataTransactionStore } from "../src/runtime-data-transaction.js";
import { beginRuntimeUpgrade, commitRuntimeUpgrade, restoreFailedRuntimeTrial } from "../src/runtime-upgrade.js";
import { hasCompletedPackagedRuntimeStartup } from "../scripts/packaged-smoke-lib.mjs";
import {
  DeferredDshWarmupScheduler,
  DshEngineLaunchCancelledError,
  formatStandaloneCoreBusyReason,
  resolveEffectiveDshLazyMode,
  resolveInPlaceRefreshUrl,
  resolveNativeWindowBackgroundColor,
  resolveStandaloneLaunchNavigationMode,
  StandaloneCoreBusyError,
  StandaloneCoreCrashRecoveryPolicy,
  StandaloneCoreSupervisor,
  hasStandaloneCoreBundle,
  parseStandaloneCoreReadyLine
} from "../src/standalone-core-supervisor.js";

describe("StandaloneCoreSupervisor", () => {
  let tmpDir: string | undefined;
  let supervisor: StandaloneCoreSupervisor | undefined;

  afterEach(async () => {
    if (supervisor) {
      await supervisor.stop();
      supervisor = undefined;
    }
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it("parses valid ready lines and rejects malformed lines", () => {
    expect(parseStandaloneCoreReadyLine("hello")).toBeUndefined();
    expect(parseStandaloneCoreReadyLine("ARKME_STANDALONE_CORE_READY not-json")).toBeUndefined();
    expect(
      parseStandaloneCoreReadyLine('ARKME_STANDALONE_CORE_READY {"url":"http://127.0.0.1:41234/","port":41234,"pid":999}')
    ).toEqual({
      url: "http://127.0.0.1:41234/",
      port: 41234,
      pid: 999,
      supportsInPlaceRefresh: false
    });
    expect(
      parseStandaloneCoreReadyLine('ARKME_STANDALONE_CORE_READY {"url":"http://127.0.0.1:41234/","port":41234,"pid":999,"inPlaceRefresh":true}')
    ).toEqual({
      url: "http://127.0.0.1:41234/",
      port: 41234,
      pid: 999,
      supportsInPlaceRefresh: true
    });
  });

  it("detects standalone core bundle presence", () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "arkme-standalone-sup-check-"));
    expect(hasStandaloneCoreBundle(tmpDir)).toBe(false);
  });

  it("starts a standalone core process, activates bridge session, updates DSH target, and stops cleanly", async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "arkme-standalone-sup-"));
    const scriptPath = path.join(tmpDir, "fake-core.mjs");
    writeFileSync(
      scriptPath,
      `
import { createServer } from "node:http";
const token = process.env.ARKME_CORE_CONTROL_TOKEN;
let target = null;
const server = createServer(async (req, res) => {
  if (req.url === "/_arkme-core/engine-target" && req.method === "POST") {
    if (req.headers["x-arkme-core-control-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    target = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, target }));
    return;
  }
  if (req.url === "/target") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ target, bridgeSession: process.env.ARKME_DESKTOP_BRIDGE_SESSION_ID }));
    return;
  }
  res.writeHead(200).end("ok");
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  process.stdout.write("ARKME_STANDALONE_CORE_READY " + JSON.stringify({ url: "http://127.0.0.1:" + port + "/", port, pid: process.pid }) + "\\n");
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
      "utf8"
    );

    const activateSession = vi.fn();
    const deactivateSession = vi.fn();
    supervisor = new StandaloneCoreSupervisor({
      execPath: process.execPath,
      entryPath: scriptPath,
      environment: "test",
      dshHome: tmpDir,
      logPath: path.join(tmpDir, "standalone-core.log"),
      desktopCapabilityBridge: {
        url: "http://127.0.0.1:9999/v1/actions",
        token: "bridge-secret",
        activateSession,
        deactivateSession
      }
    });

    const info = await supervisor.start();
    expect(info.port).toBeGreaterThan(0);
    expect(info.url).toBe(`http://127.0.0.1:${String(info.port)}/`);
    expect(activateSession).toHaveBeenCalledTimes(1);

    const attached = await supervisor.setDshEngineTarget("http://127.0.0.1:54321", "dsh_session=xyz");
    expect(attached).toBe(true);

    const check = await fetch(`${info.origin}/target`).then(r => r.json()) as {
      target: { origin: string; cookieHeader: string };
      bridgeSession: string;
    };
    expect(check.target).toEqual({ origin: "http://127.0.0.1:54321", cookieHeader: "dsh_session=xyz" });
    expect(check.bridgeSession).toBe(activateSession.mock.calls[0]?.[0]);

    await supervisor.stop();
    expect(deactivateSession).toHaveBeenCalledWith(activateSession.mock.calls[0]?.[0]);
    expect(supervisor.info).toBeNull();
  });

  it("enforces bounded rolling-window crash recovery backoff for standalone core", () => {
    const policy = new StandaloneCoreCrashRecoveryPolicy(3, 60_000, [300, 1_000, 2_500]);
    expect(policy.recordCrash(1_000)).toEqual({ allow: true, attempt: 1, delayMs: 300 });
    expect(policy.recordCrash(2_000)).toEqual({ allow: true, attempt: 2, delayMs: 1_000 });
    expect(policy.recordCrash(3_000)).toEqual({ allow: true, attempt: 3, delayMs: 2_500 });
    expect(policy.recordCrash(4_000)).toEqual({ allow: false, recentCount: 4 });
    // Once the rolling window expires, recovery budget opens again.
    expect(policy.recordCrash(70_000)).toEqual({ allow: true, attempt: 1, delayMs: 300 });
    policy.reset();
    expect(policy.recordCrash(71_000)).toEqual({ allow: true, attempt: 1, delayMs: 300 });
  });

  it("defers background DSH warm-up and allows immediate on-demand cancellation", () => {
    vi.useFakeTimers();
    try {
      const scheduler = new DeferredDshWarmupScheduler();
      const trigger = vi.fn();
      expect(scheduler.isScheduled()).toBe(false);

      scheduler.schedule(2_200, trigger);
      expect(scheduler.isScheduled()).toBe(true);
      vi.advanceTimersByTime(1_000);
      expect(trigger).not.toHaveBeenCalled();

      // Cancelling prevents deferred trigger (e.g. user clicked local computer early).
      expect(scheduler.cancel()).toBe(true);
      expect(scheduler.isScheduled()).toBe(false);
      vi.advanceTimersByTime(3_000);
      expect(trigger).not.toHaveBeenCalled();

      scheduler.schedule(500, trigger);
      vi.advanceTimersByTime(500);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(scheduler.isScheduled()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves effective DSH lazy mode with env override taking precedence over persisted setting", () => {
    expect(resolveEffectiveDshLazyMode("1", false)).toBe(true);
    expect(resolveEffectiveDshLazyMode("0", true)).toBe(false);
    expect(resolveEffectiveDshLazyMode(undefined, true)).toBe(true);
    expect(resolveEffectiveDshLazyMode(undefined, false)).toBe(false);
    expect(resolveNativeWindowBackgroundColor(true)).toBe("#15171b");
    expect(resolveNativeWindowBackgroundColor(false)).toBe("#ffffff");
  });

  it("keeps upright standalone shell isolated from DSH failure and non-blocking on critical boot path", () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const bootstrapSlice = mainSource.slice(
      mainSource.indexOf("async function bootstrap("),
      mainSource.indexOf("async function recoverUprightStandaloneCore(")
    );
    const uprightBranch = bootstrapSlice.slice(0, bootstrapSlice.indexOf("if (canUseUpright)"));
    expect(uprightBranch).not.toContain("await refreshDesktopNotificationPermission");
    expect(uprightBranch).not.toContain("await assertPreviousHarnessExited");
    expect(uprightBranch).not.toContain("await recoverRuntimeManagedProfileTransaction");

    const launchCatch = mainSource.slice(
      mainSource.indexOf("async function launchHarnessRuntime("),
      mainSource.indexOf("function finishRuntimeBootstrap(")
    );
    expect(launchCatch).toContain("const authenticated = uprightShellMode ? dshBackgroundAuthSession : harnessAuthSession");
    expect(launchCatch).toContain("if (!uprightShellMode) {\n        runtimeRecoveryRequired = true;");
    expect(launchCatch).toContain("if (!uprightShellMode) {\n        activeAccountScope = initialAccountScope;");

    // Regression checks for Codex R1 F1/F2/F3:
    // F1: beforeLegacyMigration hook enforces previous harness exit BEFORE transferCommittedIdentity and directory rename
    const scopeConfig = mainSource.slice(
      mainSource.indexOf("async function configureAccountScopeForRuntime("),
      mainSource.indexOf("async function attestDesktopAccountScope(")
    );
    expect(scopeConfig.indexOf("ensurePreviousHarnessExitedOnce")).toBeGreaterThan(-1);
    expect(scopeConfig.indexOf("ensurePreviousHarnessExitedOnce")).toBeLessThan(scopeConfig.indexOf("transferCommittedIdentity"));

    // F2: core crash recovery drains conversation drafts BEFORE replacing page; onExit preserves activeHarnessOrigin
    const recoverCore = mainSource.slice(
      mainSource.indexOf("async function recoverUprightStandaloneCore("),
      mainSource.indexOf("async function startUprightStandaloneCore(")
    );
    expect(recoverCore).toContain("await conversationWindows.prepareToClose()");
    const startCore = mainSource.slice(
      mainSource.indexOf("async function startUprightStandaloneCore("),
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted(")
    );
    const onExitBlock = startCore.slice(startCore.indexOf("onExit:"), startCore.indexOf("standaloneCoreSupervisor = supervisor;"));
    expect(onExitBlock).not.toContain("activeHarnessOrigin = null");

    // F3: stopHarnessForExit drains drafts before setting appExitRequested and rolls back on failure
    const stopExit = mainSource.slice(
      mainSource.indexOf("async function stopHarnessForExit("),
      mainSource.indexOf("async function closeDirectoryPickerForExit(")
    );
    expect(stopExit.indexOf("conversationWindows.prepareToClose()")).toBeLessThan(stopExit.indexOf("appExitRequested = true"));
    expect(stopExit).toContain("appExitRequested = false;");
  });

  it("ignores completed runtime transactions and committed-containers.json in hasPendingRecovery (Codex F4)", async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "arkme-tx-pending-"));
    const dshHome = path.join(tmpDir, "dsh-containers", "c1", "dsh");
    mkdirSync(dshHome, { recursive: true });
    writeFileSync(path.join(dshHome, "data.txt"), "hello", "utf8");

    const store = new RuntimeDataTransactionStore({ userDataPath: tmpDir, environment: "prod" });
    expect(await store.hasPendingRecovery()).toBe(false);

    const tx = await store.begin({
      dshHome,
      releaseId: "rel-1",
      harnessIdentity: "sha-1",
      allowHarnessTransition: true
    });
    expect(tx).toBeDefined();
    // Prepared transaction IS pending recovery.
    expect(await store.hasPendingRecovery()).toBe(true);

    // Commit-decided transaction IS pending recovery.
    await tx!.markCommitDecided();
    expect(await store.hasPendingRecovery()).toBe(true);

    // Once completed (leaving transaction dir + committed-containers.json), NO recovery is pending!
    await tx!.complete();
    expect(await store.hasPendingRecovery()).toBe(false);
  });

  it("reports pending legacy account migration before invoking launch directory rename (Codex F1)", async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "arkme-scope-pending-"));
    const store = new DshAccountScopeStore(tmpDir);
    expect(await store.hasPendingLegacyMigration()).toBe(false);

    const legacyHome = path.join(tmpDir, "dsh");
    mkdirSync(legacyHome, { recursive: true });
    const first = await store.launch();
    expect(first.owner.kind).toBe("legacy");
    const planned = await store.reconcile({ kind: "account", userId: 42 });
    expect(planned.status).toBe("relaunch");
    expect(await store.hasPendingLegacyMigration()).toBe(true);
  });

  it("cancels superseded DSH start paused in profile prep and recovers cleanly after failed quit stop (Codex R2 F1 & F2)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("async function closeDirectoryPickerForExit(")
    );
    const dshSlice = mainSource.slice(
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted("),
      mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
    );
    const compiled = ts.transpileModule(`${guardSlice}\n${dshSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    let releaseFirstLaunch!: () => void;
    let launchCalls = 0;
    const activeControllers: string[] = [];
    const emittedStates: Array<{ status: string; error?: string }> = [];
    let stopShouldFail = false;

    const ctx: Record<string, unknown> = {
      URL,
      DshEngineLaunchCancelledError,
      appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
      uprightShellMode: true,
      dshLazyMode: false,
      dshEngineGeneration: 0,
      dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
      dshWarmupScheduler: new DeferredDshWarmupScheduler(),
      standaloneCoreRecoveryTimer: null,
      standaloneCoreRecoveryState: "idle",
      standaloneCoreRecoveryGeneration: 0,
      mainRendererRecoveryTimer: null,
      activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin", release: undefined },
      activeAccountScope: { dshHome: "/tmp/dsh-test", settingsPath: "/tmp/settings.json", logPath: "/tmp/dsh.log", runtimeScopeRef: "web:1", owner: { kind: "account", accountRef: "a" } },
      desktopDshEngineState: { upright: true, status: "idle", lazy: false },
      dshBackgroundAuthSession: null,
      controller: null,
      standaloneAuthAbort: null,
      standaloneShellVerifiedUrl: null,
      standaloneShellReadiness: null,
      standaloneShellReadinessAbort: null,
      standaloneShellReadinessPending: false,
      standaloneShellDocumentGeneration: 0,
      standaloneCoreDshTargetBound: false,
      standaloneCoreDshTargetSeq: 0,
      standaloneCorePluginPath: "/tmp/plugin",
      hasStandaloneCoreBundle: () => true,
      mainWindow: { isDestroyed: () => false, webContents: { isCrashed: () => false } },
      verifyUprightStandaloneShellReady: vi.fn(async () => "http://127.0.0.1:41234/"),
      standaloneCoreSupervisor: {
        info: { url: "http://127.0.0.1:41234/", origin: "http://127.0.0.1:41234", port: 41234, pid: 1 },
        setDshEngineTarget: vi.fn(async () => true),
        stop: vi.fn(async () => undefined)
      },
      harnessCookieInstaller: { idle: vi.fn(async () => undefined) },
      conversationQuitPrepared: false,
      deferredAccountScopeRelaunch: false,
      holdCandidateNavigation: false,
      longArticleWindows: { size: 0 },
        miniAppWindows: { size: 0, setAccount: vi.fn(), closeAll: vi.fn() },
      conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
      desktopSessionSelection: { invalidate: vi.fn(), flush: vi.fn(async () => undefined) },
      app: { getPath: () => "/tmp/user-data" },
      accountScopeLaunchPaths: () => ({}),
      ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
      ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
      setDesktopDshEngineState: (next: { status: string; error?: string }) => {
        ctx.desktopDshEngineState = next;
        emittedStates.push(next);
      },
      logDiagnostic: vi.fn(),
      logUprightTiming: vi.fn(),
      harnessCookieHeader: () => "dsh=1",
      scheduleAccountScopeRelaunch: vi.fn(),
      clearTimeout,
      launchHarnessRuntime: async (_rt: unknown, _paths: unknown, _reload: boolean, expectedGen: number) => {
        const id = ++launchCalls;
        if (id === 1) {
          await new Promise<void>(resolve => { releaseFirstLaunch = resolve; });
        }
        (ctx.assertDshGenerationActive as (gen?: number) => void)(expectedGen);
        const name = `controller-${String(id)}`;
        activeControllers.push(name);
        ctx.controller = {
          name,
          stop: async (reason: string) => {
            if (reason === "quit" && stopShouldFail) throw new Error("process refused SIGTERM");
          },
          retry: async () => undefined
        };
        ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
        (ctx.setDesktopDshEngineState as (s: unknown) => void)({ upright: true, status: "ready", lazy: false });
        return _rt;
      }
    };

    vm.runInNewContext(compiled, ctx);

    // R2-F1: Pause launch #1, then trigger restart -> launch #1 must cancel and NEVER create controller-1.
    const firstStart = (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    const restartPromise = (ctx.restartBackgroundDshEngine as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    releaseFirstLaunch();
    await Promise.all([firstStart, restartPromise]);

    expect(activeControllers).toEqual(["controller-2"]);
    expect((ctx.controller as { name: string } | null)?.name).toBe("controller-2");
    expect((ctx.desktopDshEngineState as { status: string }).status).toBe("ready");

    // R2-F2: Failed quit stop must restore appExitRequested=false, mark engine "failed" (not stuck "ready"), and allow clean retry.
    stopShouldFail = true;
    await expect((ctx.stopHarnessForExit as () => Promise<void>)()).rejects.toThrow("process refused SIGTERM");
    expect(ctx.appExitRequested).toBe(false);
    expect((ctx.desktopDshEngineState as { status: string }).status).toBe("failed");

    stopShouldFail = false;
    await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
    expect(activeControllers).toEqual(["controller-2", "controller-3"]);
    expect((ctx.desktopDshEngineState as { status: string }).status).toBe("ready");
  });

  it("stops local writer BEFORE rolling back transactions on cancellation and aborts account switch if stop fails (Codex R3 F1 & F2)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("async function stopHarnessForExit(")
    );
    const launchSlice = mainSource.slice(
      mainSource.indexOf("async function launchHarnessRuntime("),
      mainSource.indexOf("function finishRuntimeBootstrap(")
    );
    const cancelAndSwitchSlice =
      mainSource.slice(
        mainSource.indexOf("async function cancelAndStopBackgroundDshEngine("),
        mainSource.indexOf("async function restartBackgroundDshEngine(")
      )
      + "\n"
      + mainSource.slice(
        mainSource.indexOf("async function switchAccountScopeRuntime("),
        mainSource.indexOf("function accountScopeLaunchPaths(")
      );
    const compiled = ts.transpileModule(`${guardSlice}\n${launchSlice}\n${cancelAndSwitchSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    // R3-F1a: cancellation after controller creation stops localController BEFORE rolling back profile & data.
    const events: string[] = [];
    let stopLocalShouldFail = false;
    const fakeController = {
      stop: async () => {
        if (stopLocalShouldFail) throw new Error("writer still alive");
        events.push("stop-local-controller");
      }
    };
    const fakeDataTx = {
      record: { phase: "prepared" },
      restorePrecommitFailure: async () => { events.push("restore-data"); }
    };
    const ctx: Record<string, unknown> = {
      URL,
      DshEngineLaunchCancelledError,
      appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
      uprightShellMode: true,
      dshLazyMode: false,
      dshEngineGeneration: 1,
      dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
      dshWarmupScheduler: new DeferredDshWarmupScheduler(),
      standaloneCoreRecoveryTimer: null,
      standaloneCoreCrashRecovery: new StandaloneCoreCrashRecoveryPolicy(),
      dshProfileRecoveredScope: null,
      activeAccountScope: { dshHome: "/tmp/dsh" },
      activeLaunchRuntime: { release: undefined },
      activeHarnessOrigin: "http://127.0.0.1:4000",
      accountScopeReady: true,
      lastHarnessReadyState: null,
      holdCandidateNavigation: false,
      bufferedHarnessReadyState: null,
      deferredAccountScopeRelaunch: false,
      runtimeRecoveryRequired: false,
      runtimeDataStore: {},
      runtimeManager: null,
      runtimeEnvironment: "prod",
      controller: null,
      dshBackgroundAuthSession: null,
      harnessAuthSession: null,
      accountScopeStore: { launch: vi.fn(async () => ({ dshHome: "/tmp/new", logPath: "/tmp/new.log" })) },
      accountScopeTransitions: { reset: vi.fn() },
      conversationWindows: { flush: vi.fn(async () => undefined) },
      desktopSessionSelection: { invalidate: vi.fn() },
      standaloneCoreSupervisor: { setDshEngineTarget: vi.fn(async () => true) },
      startUprightStandaloneCore: vi.fn(async () => undefined),
      scheduleDeferredDshWarmup: vi.fn(),
      ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
      setDesktopDshEngineState: vi.fn(),
      accountScopeLaunchPaths: () => ({}),
      app: { getPath: () => "/tmp/user-data" },
      path,
      beginRuntimeUpgrade: async () => fakeDataTx,
      initializeHarnessRuntime: async (
        _rt: unknown,
        _paths: unknown,
        onProfileTx: (tx: unknown) => void,
        _gen: number,
        onControllerCreated: (c: unknown) => void
      ) => {
        onProfileTx({ id: "profile-tx" });
        ctx.controller = fakeController;
        onControllerCreated(fakeController);
        // Simulate quit/restart arriving right after controller spawned.
        ctx.dshEngineGeneration = 2;
      },
      rollbackRuntimeManagedProfileTransaction: async () => { events.push("rollback-profile"); },
      restoreFailedRuntimeTrial: async (
        tx: typeof fakeDataTx | undefined,
        steps: { stopHarness: () => Promise<void>; rollbackProfile: () => Promise<void> }
      ) => {
        await steps.stopHarness();
        await steps.rollbackProfile();
        await tx?.restorePrecommitFailure();
        return true;
      },
      clearTimeout
    };

    vm.runInNewContext(compiled, ctx);

    await expect(
      (ctx.launchHarnessRuntime as (rt: unknown, paths: unknown, reload: boolean, gen: number) => Promise<unknown>)(
        { release: { releaseId: "r1", probation: false, manifest: { artifacts: { harness: { sha256: "a" }, requiredPlugin: { version: "1.0.0" } } } }, runtimeManaged: true },
        { userDataPath: "/tmp/u", dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", accountScopeRequired: true, runtimeScopeRef: "web:1" },
        false,
        1
      )
    ).rejects.toThrow(DshEngineLaunchCancelledError);
    expect(events).toEqual(["stop-local-controller", "rollback-profile", "restore-data"]);
    expect(ctx.controller).toBeNull();

    // R3-F1b: if local writer fails to stop during cancellation, NEVER roll back profile/data and keep handle.
    events.length = 0;
    ctx.dshEngineGeneration = 3;
    stopLocalShouldFail = true;
    await expect(
      (ctx.launchHarnessRuntime as (rt: unknown, paths: unknown, reload: boolean, gen: number) => Promise<unknown>)(
        { release: { releaseId: "r1", probation: false, manifest: { artifacts: { harness: { sha256: "a" }, requiredPlugin: { version: "1.0.0" } } } }, runtimeManaged: true },
        { userDataPath: "/tmp/u", dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", accountScopeRequired: true, runtimeScopeRef: "web:1" },
        false,
        3
      )
    ).rejects.toThrow("writer still alive");
    expect(events).toEqual([]);
    expect(ctx.controller).toBe(fakeController);

    // R3-F2: switchAccountScopeRuntime must abort BEFORE store.launch and preserve controller when stop fails.
    await expect((ctx.switchAccountScopeRuntime as () => Promise<void>)()).rejects.toThrow("writer still alive");
    expect((ctx.accountScopeStore as { launch: ReturnType<typeof vi.fn> }).launch).not.toHaveBeenCalled();
    expect(ctx.startUprightStandaloneCore as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    expect(ctx.controller).toBe(fakeController);
  });

  it("propagates cancelled rollback/cleanup errors and drains background DSH start before core retry (Codex R4 F1 & F2)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("async function closeDirectoryPickerForExit(")
    );
    const engineSlice = mainSource.slice(
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted("),
      mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
    );
    const switchSlice = mainSource.slice(
      mainSource.indexOf("async function switchAccountScopeRuntime("),
      mainSource.indexOf("function accountScopeLaunchPaths(")
    );
    const retrySlice = mainSource.slice(
      mainSource.indexOf("async function handleAppAction("),
      mainSource.indexOf("async function reloadCurrentRuntimeEnvironment(")
    );
    const compiled = ts.transpileModule(`${guardSlice}\n${engineSlice}\n${switchSlice}\n${retrySlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    // R4-F1: cleanup error thrown inside cancelled launch must reject cancelAndStopBackgroundDshEngine / switchAccountScopeRuntime.
    let releaseCleanupFail!: () => void;
    const ctx1: Record<string, unknown> = {
      DshEngineLaunchCancelledError,
      appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
      uprightShellMode: true,
      dshLazyMode: false,
      dshEngineGeneration: 1,
      dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
      dshWarmupScheduler: new DeferredDshWarmupScheduler(),
      standaloneCoreRecoveryTimer: null,
      standaloneCoreRecoveryState: "idle",
      standaloneCoreRecoveryGeneration: 0,
      mainRendererRecoveryTimer: null,
      standaloneCoreCrashRecovery: new StandaloneCoreCrashRecoveryPolicy(),
      dshProfileRecoveredScope: null,
      activeLaunchRuntime: { release: undefined },
      activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1", owner: { kind: "account", accountRef: "a" } },
      desktopDshEngineState: { upright: true, status: "idle", lazy: false },
      dshBackgroundAuthSession: null,
      controller: null,
      standaloneAuthAbort: null,
      standaloneShellVerifiedUrl: null,
      standaloneShellReadiness: null,
      standaloneShellReadinessAbort: null,
      standaloneShellReadinessPending: false,
      standaloneShellDocumentGeneration: 0,
      standaloneCoreDshTargetBound: false,
      standaloneCoreDshTargetSeq: 0,
      standaloneCorePluginPath: null,
      hasStandaloneCoreBundle: () => true,
      mainWindow: { isDestroyed: () => false, webContents: { isCrashed: () => false } },
      verifyUprightStandaloneShellReady: vi.fn(async () => "http://127.0.0.1:41234/"),
      standaloneCoreSupervisor: { setDshEngineTarget: vi.fn(async () => true), stop: vi.fn(async () => undefined) },
      harnessCookieInstaller: { idle: vi.fn(async () => undefined) },
      conversationQuitPrepared: false,
      deferredAccountScopeRelaunch: false,
      holdCandidateNavigation: false,
      longArticleWindows: { size: 0 },
        miniAppWindows: { size: 0, setAccount: vi.fn(), closeAll: vi.fn() },
      conversationWindows: { prepareToClose: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
      desktopSessionSelection: { invalidate: vi.fn(), flush: vi.fn(async () => undefined) },
      accountScopeStore: { launch: vi.fn(async () => ({ dshHome: "/tmp/new", logPath: "/tmp/new.log" })) },
      runtimeRecoveryRequired: false,
      runtimeFailureVisible: false,
      appUpdateNotices: { isInstalling: () => false },
      app: { getPath: () => "/tmp/user-data" },
      accountScopeLaunchPaths: () => ({}),
      ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
      ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
      setDesktopDshEngineState: (next: unknown) => { ctx1.desktopDshEngineState = next; },
      logDiagnostic: vi.fn(),
      logUprightTiming: vi.fn(),
      harnessCookieHeader: () => "dsh=1",
      scheduleAccountScopeRelaunch: vi.fn(),
      startUprightStandaloneCore: vi.fn(async () => undefined),
      scheduleDeferredDshWarmup: vi.fn(),
      bootstrap: vi.fn(async () => undefined),
      clearTimeout,
      launchHarnessRuntime: async () => {
        await new Promise<void>(resolve => { releaseCleanupFail = resolve; });
        throw new Error("profile rollback disk error");
      }
    };
    vm.runInNewContext(compiled, ctx1);

    const startTask = (ctx1.ensureBackgroundDshEngineStarted as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    const switchPromise = (ctx1.switchAccountScopeRuntime as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    releaseCleanupFail();
    await expect(switchPromise).rejects.toThrow("profile rollback disk error");
    await expect(startTask).rejects.toThrow("profile rollback disk error");
    expect((ctx1.accountScopeStore as { launch: ReturnType<typeof vi.fn> }).launch).not.toHaveBeenCalled();

    // R4-F2: handleAppAction("retry") must cancel and await in-flight background DSH start BEFORE calling bootstrap(true).
    const order: string[] = [];
    let releasePrep!: () => void;
    ctx1.dshEngineGeneration = 1;
    ctx1.dshEngineStartPromise = null;
    ctx1.desktopDshEngineState = { upright: true, status: "idle", lazy: false };
    ctx1.standaloneCoreSupervisor = null;
    ctx1.runtimeFailureVisible = true;
    ctx1.bootstrap = vi.fn(async () => { order.push("bootstrap-start"); });
    ctx1.launchHarnessRuntime = async (_rt: unknown, _paths: unknown, _reload: boolean, gen: number) => {
      await new Promise<void>(resolve => { releasePrep = resolve; });
      order.push(`old-launch-cancelled-gen-${String(gen)}->${String(ctx1.dshEngineGeneration)}`);
      (ctx1.assertDshGenerationActive as (g?: number) => void)(gen);
      return _rt;
    };

    const bgStart = (ctx1.ensureBackgroundDshEngineStarted as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    const retryPromise = (ctx1.handleAppAction as (action: string) => Promise<void>)("retry");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(order).toEqual([]); // bootstrap MUST NOT have started before in-flight DSH start finishes cancelling!
    releasePrep();
    await Promise.all([bgStart, retryPromise]);
    expect(order).toEqual(["old-launch-cancelled-gen-1->2", "bootstrap-start"]);
  });

  it("enforces previous-harness exit check before legacy rename on deferred/account-switch paths and restores lifecycle after update install failure (Commit 88dc772 F1 & F2)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const { DshAccountScopeStore } = await import("../src/dsh-account-scope.js");
    const { mkdtempSync, writeFileSync, readFileSync: readFsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const pathMod = await import("node:path");

    // F1: configureAccountScopeForRuntime wires ensurePreviousHarnessExitedOnce into beforeLegacyMigration,
    // so runtimeManaged deferred startup -> switchAccountScopeRuntime fails closed if the previous harness is still alive.
    const configSlice = mainSource.slice(
      mainSource.indexOf("async function configureAccountScopeForRuntime("),
      mainSource.indexOf("async function attestDesktopAccountScope(")
    );
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("function clearNativeBadgeForExit(")
    );
    const engineSlice = mainSource.slice(
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted("),
      mainSource.indexOf("async function restartBackgroundDshEngine(")
    );
    const switchSlice = mainSource.slice(
      mainSource.indexOf("async function switchAccountScopeRuntime("),
      mainSource.indexOf("function accountScopeLaunchPaths(")
    );
    const compiled = ts.transpileModule(`${guardSlice}\n${engineSlice}\n${configSlice}\n${switchSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    const userDataPath = mkdtempSync(pathMod.join(tmpdir(), "arkme-f1-legacy-"));
    try {
    const seedStore = new DshAccountScopeStore(userDataPath, () => "scope_migrated_01");
    const legacy = await seedStore.legacyLaunch();
    writeFileSync(pathMod.join(legacy.dshHome, "marker.txt"), "active-legacy");
    await seedStore.reconcile({ kind: "account", userId: 99 });

    let previousAlive = true;
    const ensureExitChecks: string[] = [];
    const ctx: Record<string, unknown> = {
      URL,
      DshAccountScopeStore,
      DshEngineLaunchCancelledError,
      appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
      uprightShellMode: true,
      dshLazyMode: false,
      masChannel: false,
      dshEngineGeneration: 1,
      dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
      dshWarmupScheduler: new DeferredDshWarmupScheduler(),
      standaloneCoreRecoveryTimer: null,
      standaloneCoreRecoveryState: "idle",
      standaloneCoreRecoveryGeneration: 0,
      mainRendererRecoveryTimer: null,
      standaloneCoreCrashRecovery: new StandaloneCoreCrashRecoveryPolicy(),
      dshProfileRecoveredScope: null,
      accountScopeStore: null,
      accountScopeOperationsInFlight: 0,
      throwIfRefreshCancelled: () => undefined,
      accountScopeChoices: [],
      activeAccountScope: null,
      accountScopeReady: false,
      activeHarnessOrigin: null,
      lastHarnessReadyState: null,
      activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin", runtimeManaged: true },
      runtimeDataStore: { transferCommittedIdentity: vi.fn(async () => undefined) },
      desktopDshEngineState: { upright: true, status: "idle", lazy: false },
      dshBackgroundAuthSession: null,
      controller: null,
      standaloneAuthAbort: null,
      standaloneShellVerifiedUrl: null,
      standaloneShellReadiness: null,
      standaloneShellReadinessAbort: null,
      standaloneShellReadinessPending: false,
      standaloneShellDocumentGeneration: 0,
      standaloneCoreDshTargetBound: false,
      standaloneCoreDshTargetSeq: 0,
      standaloneCorePluginPath: "/tmp/plugin",
      hasStandaloneCoreBundle: () => true,
      mainWindow: { isDestroyed: () => false, webContents: { isCrashed: () => false } },
      verifyUprightStandaloneShellReady: vi.fn(async () => "http://127.0.0.1:41234/"),
      standaloneCoreSupervisor: {
        info: { url: "http://127.0.0.1:41234/", origin: "http://127.0.0.1:41234", port: 41234, pid: 1 },
        setDshEngineTarget: vi.fn(async () => true),
        stop: vi.fn(async () => undefined)
      },
      directoryPickerBridge: { close: vi.fn(async () => undefined) },
      desktopCapabilityBridge: { close: vi.fn(async () => undefined) },
      appQuitGuard: { allowImmediateQuit: vi.fn(), restoreGuardedQuit: vi.fn() },
      harnessCookieInstaller: { idle: vi.fn(async () => undefined) },
      conversationQuitPrepared: false,
      deferredAccountScopeRelaunch: false,
      holdCandidateNavigation: false,
      longArticleWindows: { size: 0 },
        miniAppWindows: { size: 0, setAccount: vi.fn(), closeAll: vi.fn() },
      conversationWindows: { prepareToClose: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
      desktopSessionSelection: { invalidate: vi.fn(), flush: vi.fn(async () => undefined) },
      app: { getPath: () => userDataPath },
      logPath: "",
      arkmePluginSupportsDesktopAccountScope: vi.fn(async () => true),
      ensurePreviousHarnessExitedOnce: vi.fn(async (dir: string) => {
        ensureExitChecks.push(dir);
        if (previousAlive) throw new Error("previous harness still running");
      }),
      accountScopeLaunchPaths: (_dir: string, scope: { dshHome: string }) => ({ dshHome: scope.dshHome }),
      startUprightStandaloneCore: vi.fn(async () => undefined),
      scheduleDeferredDshWarmup: vi.fn(),
      ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
      setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
      logDiagnostic: vi.fn(),
      logUprightTiming: vi.fn(),
      harnessCookieHeader: () => "dsh=1",
      scheduleAccountScopeRelaunch: vi.fn(),
      clearTimeout,
      launchHarnessRuntime: vi.fn(async (rt: unknown) => {
        ctx.controller = { stop: vi.fn(async () => undefined) };
        ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
        (ctx.setDesktopDshEngineState as (s: unknown) => void)({ upright: true, status: "ready", lazy: false });
        return rt;
      })
    };
    vm.runInNewContext(compiled, ctx);

    await (ctx.configureAccountScopeForRuntime as (u: string, r: unknown) => Promise<void>)(userDataPath, ctx.activeLaunchRuntime);
    expect(ensureExitChecks).toEqual([]);
    // Menu query must not migrate or fail while deferred.
    expect(await (ctx.accountScopeStore as InstanceType<typeof DshAccountScopeStore>).accountContainers()).toEqual([]);
    // Switching account scope while previous harness is still alive must abort BEFORE renaming legacy directory.
    await expect((ctx.switchAccountScopeRuntime as () => Promise<void>)()).rejects.toThrow(/still running/i);
    expect(ensureExitChecks).toEqual([userDataPath]);
    expect(readFsSync(pathMod.join(legacy.dshHome, "marker.txt"), "utf8")).toBe("active-legacy");

    // Once previous harness exits, switchAccountScopeRuntime migrates cleanly.
    previousAlive = false;
    await (ctx.switchAccountScopeRuntime as () => Promise<void>)();
    expect(readFsSync(pathMod.join((ctx.activeAccountScope as { dshHome: string }).dshHome, "marker.txt"), "utf8")).toBe("active-legacy");

    // F2: After stopHarnessForExit() succeeds during update install, a subsequent install failure
    // calls restoreDesktopLifecycleAfterCancelledExit(), clears appExitRequested & closed bridges,
    // and allows ensureBackgroundDshEngineStarted() to launch again.
    ctx.controller = { stop: vi.fn(async () => undefined) };
    ctx.standaloneCoreSupervisor = { setDshEngineTarget: vi.fn(async () => true), stop: vi.fn(async () => undefined) };
    await (ctx.stopHarnessForExit as () => Promise<void>)();
    await (ctx.closeDirectoryPickerForExit as () => Promise<void>)();
    await (ctx.closeDesktopCapabilitiesForExit as () => Promise<void>)();
    expect(ctx.appExitRequested).toBe(true);
    expect(ctx.conversationQuitPrepared).toBe(true);
    expect(ctx.directoryPickerBridge).toBeNull();
    expect(ctx.desktopCapabilityBridge).toBeNull();

    (ctx.restoreDesktopLifecycleAfterCancelledExit as () => void)();
    expect(ctx.appExitRequested).toBe(false);
    expect(ctx.conversationQuitPrepared).toBe(false);
    expect((ctx.appQuitGuard as { restoreGuardedQuit: ReturnType<typeof vi.fn> }).restoreGuardedQuit).toHaveBeenCalledTimes(1);
    expect((ctx.desktopDshEngineState as { status: string }).status).toBe("idle");

    ctx.standaloneCoreSupervisor = {
      info: { url: "http://127.0.0.1:41234/", origin: "http://127.0.0.1:41234", port: 41234, pid: 1 },
      setDshEngineTarget: vi.fn(async () => true),
      stop: vi.fn(async () => undefined)
    };
    ctx.standaloneCorePluginPath = "/tmp/plugin";
    await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
    expect(ctx.launchHarnessRuntime as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    expect((ctx.desktopDshEngineState as { status: string }).status).toBe("ready");

    // Verify real installAppUpdateController callback + subscribe recovers BOTH upright and non-upright modes
    // on BOTH synchronous launchInstaller() throw AND asynchronous failed-install notifications (Codex R2 F1).
    const installFnSlice = mainSource.slice(
      mainSource.indexOf("async function installAppUpdateController("),
      mainSource.indexOf("function checkAutomaticUpdates(")
    );
    const installCompiled = ts.transpileModule(`${guardSlice}\n${installFnSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    for (const mode of [true, false]) {
      for (const failureKind of ["sync", "async"] as const) {
        let capturedInstallUpdate!: (target: { version: string; versionCode: number }, launch: () => void) => Promise<void>;
        const listeners: Array<(snapshot: { status: string; failureStage?: string; error?: string; latestVersionCode?: number }) => void> = [];
        const queued: Array<() => Promise<void>> = [];
        const bootstrapMock = vi.fn(async () => undefined);
        const restoreQuitMock = vi.fn();

        class FakeUpdateController {
          constructor(opts: { installUpdate?: typeof capturedInstallUpdate }) {
            capturedInstallUpdate = opts.installUpdate!;
          }
          snapshotNow() { return { status: "idle" }; }
          subscribe(fn: (snapshot: { status: string; failureStage?: string; error?: string; latestVersionCode?: number }) => void) {
            listeners.push(fn);
          }
        }

        const ic: Record<string, unknown> = {
          DshEngineLaunchCancelledError,
          ArkmeAppUpdateController: FakeUpdateController,
          packagedLocalTest: false,
          masChannel: false,
          uprightShellMode: mode,
          dshLazyMode: false,
          appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
          conversationQuitPrepared: false,
          dshEngineGeneration: 1,
          dshEngineStartPromise: null,
          dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
          dshHarnessInstallPromise: null,
          activeLaunchRuntime: null,
          dshWarmupScheduler: new DeferredDshWarmupScheduler(),
          standaloneCoreRecoveryTimer: null,
          standaloneCoreRecoveryState: "idle",
          standaloneCoreRecoveryGeneration: 0,
          mainRendererRecoveryTimer: null,
          controller: { stop: vi.fn(async () => undefined) },
          dshBackgroundAuthSession: null,
          standaloneAuthAbort: null,
          standaloneShellVerifiedUrl: null,
          standaloneShellReadiness: null,
          standaloneShellReadinessAbort: null,
          standaloneShellReadinessPending: false,
          standaloneShellDocumentGeneration: 0,
          standaloneCoreDshTargetBound: false,
          standaloneCoreDshTargetSeq: 0,
          standaloneCorePluginPath: "/tmp/plugin-v1",
          standaloneCoreSupervisor: mode ? { setDshEngineTarget: vi.fn(async () => true), stop: vi.fn(async () => undefined) } : null,
          directoryPickerBridge: { close: vi.fn(async () => undefined) },
          desktopCapabilityBridge: { close: vi.fn(async () => undefined) },
          harnessCookieInstaller: { idle: vi.fn(async () => undefined) },
          longArticleWindows: { size: 0 },
        miniAppWindows: { size: 0, setAccount: vi.fn(), closeAll: vi.fn() },
          conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
          desktopSessionSelection: { invalidate: vi.fn(), flush: vi.fn(async () => undefined) },
          desktopDshEngineState: { upright: mode, status: "ready", lazy: false },
          setDesktopDshEngineState: (next: unknown) => { ic.desktopDshEngineState = next; },
          appQuitGuard: { allowImmediateQuit: vi.fn(), restoreGuardedQuit: restoreQuitMock },
          appUpdateController: null,
          appUpdateNotices: { attach: vi.fn() },
          runtimeUpdateNotices: { setAppUpdateState: vi.fn() },
          mainWindow: { isDestroyed: () => false },
          appIdentity: { appId: "cc.jiwo.arkme" },
          runtimeServiceConfig: { serviceBaseUrl: "https://api.jotmo.cc" },
          app: { getPath: () => userDataPath, getVersion: () => "1.0.0", isPackaged: true },
          process: { platform: "darwin", arch: "arm64", resourcesPath: "/tmp" },
          resolveSupportedAppUpdateTarget: () => ({ platform: "darwin", arch: "arm64" }),
          resolveAppUpdateInstallReceiptPath: () => pathMod.join(userDataPath, "receipt.json"),
          reconcilePendingAppUpdateInstall: vi.fn(async () => ({ outcome: "none" })),
          writePendingAppUpdateInstall: vi.fn(async () => undefined),
          clearPendingAppUpdateInstall: vi.fn(async () => undefined),
          createElectronAppUpdater: vi.fn(),
          clearNativeBadgeForExit: vi.fn(),
          logDiagnostic: vi.fn(),
          clearTimeout,
          enqueueAction: (fn: () => Promise<void>) => { queued.push(fn); },
          bootstrap: bootstrapMock
        };
        vm.runInNewContext(installCompiled, ic);
        await (ic.installAppUpdateController as (v: number) => Promise<void>)(100);

        if (failureKind === "sync") {
          await expect(
            capturedInstallUpdate({ version: "1.0.1", versionCode: 101 }, () => { throw new Error("quitAndInstall failed"); })
          ).rejects.toThrow("quitAndInstall failed");
        } else {
          await capturedInstallUpdate({ version: "1.0.1", versionCode: 101 }, () => undefined);
          expect(ic.appExitRequested).toBe(true);
        }
        // Emit failed/install notification just as ArkmeAppUpdateController.fail("install", ...) does.
        for (const fn of listeners) fn({ status: "failed", failureStage: "install", error: "install failed" });

        expect(ic.appExitRequested).toBe(false);
        expect(ic.conversationQuitPrepared).toBe(false);
        expect(restoreQuitMock).toHaveBeenCalled();
        expect(queued).toHaveLength(1);
        await queued[0]!();
        expect(bootstrapMock).toHaveBeenCalledWith(true);
      }
    }
    } finally {
      rmSync(userDataPath, { recursive: true, force: true });
    }
  });

  it("schedules probation DSH validation in lazy mode and enforces verified shell, live renderer, and target binding before render-ready (Codex F1)", async () => {
    vi.useFakeTimers();
    try {
      const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
      const guardSlice = mainSource.slice(
        mainSource.indexOf("function isDshGenerationActive("),
        mainSource.indexOf("async function stopHarnessForExit(")
      );
      const warmupSlice = mainSource.slice(
        mainSource.indexOf("function scheduleDeferredDshWarmup("),
        mainSource.indexOf("async function bootstrap(")
      );
      const verifySlice = mainSource.slice(
        mainSource.indexOf("async function verifyUprightStandaloneShellReady("),
        mainSource.indexOf("async function ensureBackgroundDshEngineStarted(")
      );
      const engineSlice = mainSource.slice(
        mainSource.indexOf("async function ensureBackgroundDshEngineStarted("),
        mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
      );
      const launchSlice = mainSource.slice(
        mainSource.indexOf("async function launchHarnessRuntime("),
        mainSource.indexOf("function finishRuntimeBootstrap(")
      );
      const compiled = ts.transpileModule(`${guardSlice}\n${warmupSlice}\n${verifySlice}\n${engineSlice}\n${launchSlice}`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
      }).outputText;

      const shellUrl = "http://127.0.0.1:41234/";
      const buildContext = (options: {
        shellVerified?: boolean;
        rendererCrashed?: boolean;
        crashAfterCommit?: boolean;
        bindTargetSucceeds?: boolean;
        bindFailsAfterCommit?: boolean;
      }) => {
        const logLines: string[] = [];
        const timings: string[] = [];
        const scheduler = new DeferredDshWarmupScheduler();
        let bindCallCount = 0;
        let crashed = options.rendererCrashed === true;
        const completeCandidate = vi.fn(async () => {
          if (options.crashAfterCommit) crashed = true;
        });
        const rollbackCandidate = vi.fn(async () => undefined);
        const ctx: Record<string, unknown> = {
          URL,
          UPRIGHT_DSH_WARMUP_DELAY_MS: 2_200,
          DshEngineLaunchCancelledError,
          BadRuntimeReleaseBlockedError: class extends Error {},
          RuntimePluginReadinessError: class extends Error { code = "PLUGIN_UNHEALTHY"; },
          path,
          appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
          uprightShellMode: true,
          dshLazyMode: true,
          dshEngineGeneration: 1,
          dshEngineStartPromise: null,
          dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
          dshHarnessInstallPromise: null,
          dshWarmupScheduler: scheduler,
          activeLaunchRuntime: {
            arkmePluginPath: "/tmp/plugin-v1",
            runtimeManaged: true,
            release: {
              releaseId: "rel-probation",
              probation: true,
              manifest: { artifacts: { harness: { sha256: "h1" }, requiredPlugin: { version: "3.0.80" } } }
            }
          },
          activeAccountScope: { dshHome: "/tmp/dsh-lazy", settingsPath: "/tmp/s.json", logPath: "/tmp/dsh.log", runtimeScopeRef: "web:1" },
          desktopDshEngineState: { upright: true, status: "idle", lazy: true, warmupScheduled: false },
          dshBackgroundAuthSession: null,
          harnessAuthSession: null,
          controller: null,
          standaloneAuthAbort: null,
          standaloneShellVerifiedUrl: options.shellVerified === false ? null : shellUrl,
          standaloneShellReadiness: null,
          standaloneShellReadinessAbort: null,
          standaloneShellReadinessPending: false,
          standaloneShellDocumentGeneration: 1,
          standaloneCoreDshTargetBound: false,
          standaloneCoreDshTargetSeq: 0,
          standaloneCorePluginPath: "/tmp/plugin-v1",
          mainWindow: {
            isDestroyed: () => false,
            webContents: { isCrashed: () => crashed }
          },
          standaloneCoreSupervisor: {
            info: { url: shellUrl, origin: "http://127.0.0.1:41234", port: 41234, pid: 123 },
            setDshEngineTarget: vi.fn(async (target: string | null) => {
              if (target === null) return true;
              bindCallCount += 1;
              if (options.bindTargetSucceeds === false) return false;
              if (options.bindFailsAfterCommit && bindCallCount >= 2) return false;
              return true;
            }),
            stop: vi.fn(async () => undefined)
          },
          deferredAccountScopeRelaunch: false,
          holdCandidateNavigation: false,
          bufferedHarnessReadyState: null,
          runtimeRecoveryRequired: false,
          activeHarnessOrigin: "http://127.0.0.1:41234",
          runtimeDataStore: {},
          runtimeManager: { completeCandidate, rollbackCandidate, quarantineCandidate: vi.fn(async () => undefined) },
          runtimeEnvironment: "prod",
          accountScopeStore: null,
          accountScopeTransitions: { reset: vi.fn() },
          accountScopeReady: true,
          app: { getPath: () => "/tmp/user-data" },
          accountScopeLaunchPaths: () => ({ userDataPath: "/tmp/u", dshHome: "/tmp/dsh-lazy", settingsPath: "/tmp/s.json", accountScopeRequired: false, runtimeScopeRef: "web:1" }),
          ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
          ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
          setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
          logDiagnostic: (event: string, payload?: unknown) => {
            logLines.push(payload === undefined ? event : `${event} ${JSON.stringify(payload)}`);
          },
          logUprightTiming: (event: string) => { timings.push(event); },
          harnessCookieHeader: () => "dsh=1",
          scheduleAccountScopeRelaunch: vi.fn(),
          hasStandaloneCoreBundle: () => true,
          startUprightStandaloneCore: vi.fn(async () => undefined),
          enqueueAction: vi.fn(),
          bootstrap: vi.fn(async () => undefined),
          beginRuntimeUpgrade: vi.fn(async () => undefined),
          initializeHarnessRuntime: vi.fn(async (_rt: unknown, _paths: unknown, _onTx: unknown, _gen: unknown, onCreated: (c: unknown) => void) => {
            const ctrl = { stop: vi.fn(async () => undefined) };
            ctx.controller = ctrl;
            onCreated(ctrl);
            ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
            (ctx.setDesktopDshEngineState as (s: unknown) => void)({ upright: true, status: "ready", lazy: true });
          }),
          verifyElectronRuntimePluginHealth: vi.fn(async () => undefined),
          commitRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
          rollbackRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
          restoreFailedRuntimeTrial: vi.fn(async (_tx: unknown, steps: { stopHarness: () => Promise<void>; rollbackProfile: () => Promise<void> }) => {
            await steps.stopHarness();
            await steps.rollbackProfile();
            return true;
          }),
          releaseCandidateHarnessNavigation: vi.fn(async () => undefined),
          isDeterministicRuntimeArtifactError: () => false,
          isOptionalExtensionProfileFailure: async () => false,
          launchRuntimeFromRelease: (rel: unknown) => ({ arkmePluginPath: "/tmp/plugin-v1", runtimeManaged: true, release: rel }),
          fetch: vi.fn()
        };
        vm.runInNewContext(compiled, ctx);
        return { ctx, scheduler, logLines, timings, completeCandidate, rollbackCandidate };
      };

      // 1) Steady-state lazy mode: must NOT schedule background DSH warmup.
      const steady = buildContext({ shellVerified: true });
      steady.ctx.activeLaunchRuntime = {
        arkmePluginPath: "/tmp/plugin-v1",
        release: { releaseId: "rel-steady", probation: false }
      };
      (steady.ctx.scheduleDeferredDshWarmup as () => void)();
      expect(steady.scheduler.isScheduled()).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(steady.ctx.initializeHarnessRuntime as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();

      // 2) Probation + unverified standalone shell (mount failed): MUST NOT commit candidate or pass smoke.
      const mountFailed = buildContext({ shellVerified: false });
      await (mountFailed.ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(mountFailed.completeCandidate).not.toHaveBeenCalled();
      expect(mountFailed.rollbackCandidate).toHaveBeenCalledTimes(1);
      expect((mountFailed.ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-probation" },
        release: { releaseId: "rel-probation" },
        log: mountFailed.logLines.join("\n")
      })).toBe(false);

      // 3) Probation + renderer crashed before commit: MUST NOT commit or pass smoke.
      const crashedBefore = buildContext({ shellVerified: true, rendererCrashed: true });
      await (crashedBefore.ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(crashedBefore.completeCandidate).not.toHaveBeenCalled();
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-probation" },
        release: { releaseId: "rel-probation" },
        log: crashedBefore.logLines.join("\n")
      })).toBe(false);

      // 4) Renderer crashes right after commit: MUST NOT emit post-commit render-ready.
      const crashedAfter = buildContext({ shellVerified: true, crashAfterCommit: true });
      await (crashedAfter.ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(crashedAfter.completeCandidate).toHaveBeenCalledTimes(1);
      expect(crashedAfter.logLines.some(line => line.startsWith("render-ready "))).toBe(false);
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-probation" },
        release: { releaseId: "rel-probation" },
        log: crashedAfter.logLines.join("\n")
      })).toBe(false);

      // 5) Target binding fails (before OR after commit): MUST fail engine and NEVER emit post-commit render-ready.
      const bindFailedBefore = buildContext({ shellVerified: true, bindTargetSucceeds: false });
      await (bindFailedBefore.ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(bindFailedBefore.completeCandidate).not.toHaveBeenCalled();
      expect(bindFailedBefore.timings).not.toContain("dsh-engine-ready");
      expect((bindFailedBefore.ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-probation" },
        release: { releaseId: "rel-probation" },
        log: bindFailedBefore.logLines.join("\n")
      })).toBe(false);

      const bindFailedAfter = buildContext({ shellVerified: true, bindFailsAfterCommit: true });
      await (bindFailedAfter.ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(bindFailedAfter.timings).not.toContain("dsh-engine-ready");
      expect((bindFailedAfter.ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-probation" },
        release: { releaseId: "rel-probation" },
        log: bindFailedAfter.logLines.join("\n")
      })).toBe(false);

      // 6) Happy path in lazy mode (Finding #10): lazy mode is strictly respected during probation
      // (no automatic 2.2s warmup), while explicit user start runs probation validation, binds target,
      // commits candidate, and passes smoke!
      const happy = buildContext({ shellVerified: true });
      (happy.ctx.scheduleDeferredDshWarmup as () => void)();
      expect(happy.scheduler.isScheduled()).toBe(false);
      expect((happy.ctx.desktopDshEngineState as { lazy: boolean; warmupScheduled: boolean })).toMatchObject({
        lazy: true,
        warmupScheduled: false
      });
      await (happy.ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(happy.completeCandidate).toHaveBeenCalledTimes(1);
      expect(happy.timings).toContain("dsh-engine-ready");
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-probation" },
        release: { releaseId: "rel-probation" },
        log: happy.logLines.join("\n")
      })).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks probation commit on binding-window invalidation, stops fallback DSH before legacy bootstrap, and re-arms readiness on deep-link navigation (Codex R2 F1/F2/F3)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("async function stopHarnessForExit(")
    );
    const deepLinkSlice = mainSource.slice(
      mainSource.indexOf("async function deliverPendingDeepLink("),
      mainSource.indexOf("async function ensurePreviousHarnessExitedOnce(")
    );
    const verifySlice = mainSource.slice(
      mainSource.indexOf("async function verifyUprightStandaloneShellReady("),
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted(")
    );
    const engineSlice = mainSource.slice(
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted("),
      mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
    );
    const launchSlice = mainSource.slice(
      mainSource.indexOf("async function launchHarnessRuntime("),
      mainSource.indexOf("function finishRuntimeBootstrap(")
    );
    const compiled = ts.transpileModule(`${guardSlice}\n${deepLinkSlice}\n${verifySlice}\n${engineSlice}\n${launchSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    const shellUrl = "http://127.0.0.1:41234/";
    const shellOrigin = "http://127.0.0.1:41234";

    // R2-F1: Invalidation (crash, navigation, or core exit) during async setDshEngineTarget MUST abort before completeCandidate().
    for (const disturbance of ["crash", "navigation", "core-exit"] as const) {
      const completeCandidate = vi.fn(async () => undefined);
      const rollbackCandidate = vi.fn(async () => undefined);
      let crashed = false;
      const readiness = new HarnessPageReadiness();
      const sessionAbort = new AbortController();
      const ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        BadRuntimeReleaseBlockedError: class extends Error {},
        RuntimePluginReadinessError: class extends Error { code = "PLUGIN_UNHEALTHY"; },
        path,
        harnessPageReadiness: readiness,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: {
          arkmePluginPath: "/tmp/plugin-v2",
          runtimeManaged: true,
          release: {
            releaseId: "rel-v2",
            probation: true,
            manifest: { artifacts: { harness: { sha256: "h2" }, requiredPlugin: { version: "3.0.80" } } }
          }
        },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        harnessAuthSession: null,
        controller: null,
        standaloneAuthAbort: sessionAbort,
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2",
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        mainWindow: {
          isDestroyed: () => false,
          webContents: { id: 7, isCrashed: () => crashed },
          loadURL: vi.fn(async () => undefined)
        },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async (target: string | null) => {
            if (target === null) return true;
            if (disturbance === "crash") {
              crashed = true;
              (ctx.invalidateStandaloneShellReadiness as () => void)();
            } else if (disturbance === "navigation") {
              (ctx.handleMainFrameDocumentNavigation as (url: string) => void)(`${shellUrl}?share=abc`);
            } else {
              (ctx.invalidateStandaloneShellReadiness as () => void)();
              ctx.standaloneCoreSupervisor = null;
            }
            return true;
          }),
          stop: vi.fn(async () => undefined)
        },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        bufferedHarnessReadyState: null,
        runtimeRecoveryRequired: false,
        activeHarnessOrigin: shellOrigin,
        runtimeDataStore: {},
        runtimeManager: { completeCandidate, rollbackCandidate, quarantineCandidate: vi.fn(async () => undefined) },
        runtimeEnvironment: "prod",
        accountScopeStore: null,
        accountScopeTransitions: { reset: vi.fn() },
        accountScopeReady: true,
        deepLinks: { peek: () => undefined, markDelivered: vi.fn() },
        createExtensionShareHarnessUrl: (base: string) => `${base}?share=1`,
        focusMainWindow: vi.fn(),
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({ userDataPath: "/tmp/u", dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", accountScopeRequired: false, runtimeScopeRef: "web:1" }),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: () => true,
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: vi.fn(),
        bootstrap: vi.fn(async () => undefined),
        beginRuntimeUpgrade: vi.fn(async () => undefined),
        initializeHarnessRuntime: vi.fn(async (_rt: unknown, _paths: unknown, _onTx: unknown, _gen: unknown, onCreated: (c: unknown) => void) => {
          const ctrl = { stop: vi.fn(async () => undefined) };
          ctx.controller = ctrl;
          onCreated(ctrl);
          ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
        }),
        verifyElectronRuntimePluginHealth: vi.fn(async () => undefined),
        commitRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
        rollbackRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
        restoreFailedRuntimeTrial: vi.fn(async (_tx: unknown, steps: { stopHarness: () => Promise<void>; rollbackProfile: () => Promise<void> }) => {
          await steps.stopHarness();
          await steps.rollbackProfile();
          return true;
        }),
        releaseCandidateHarnessNavigation: vi.fn(async () => undefined),
        isDeterministicRuntimeArtifactError: () => false,
        isOptionalExtensionProfileFailure: async () => false,
        launchRuntimeFromRelease: (rel: unknown) => ({ arkmePluginPath: "/tmp/plugin-v2", runtimeManaged: true, release: rel }),
        fetch: vi.fn()
      };
      vm.runInNewContext(compiled, ctx);
      await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(completeCandidate, `disturbance=${disturbance}`).not.toHaveBeenCalled();
      expect(rollbackCandidate, `disturbance=${disturbance}`).toHaveBeenCalledTimes(1);
    }

    // R2-F2: Candidate rollback to a pre-upright release (no standalone-core.js) MUST stop the running fallback DSH controller BEFORE queuing bootstrap(true).
    {
      const events: string[] = [];
      const fallbackStop = vi.fn(async (reason: string) => { events.push(`controller.stop:${reason}`); });
      const coreStop = vi.fn(async () => { events.push("core.stop"); });
      let initializeAttempt = 0;
      const queued: Array<() => Promise<void>> = [];
      const bootstrapMock = vi.fn(async () => { events.push("bootstrap"); });
      const ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        BadRuntimeReleaseBlockedError: class extends Error {},
        RuntimePluginReadinessError: class extends Error { code = "PLUGIN_UNHEALTHY"; },
        path,
        harnessPageReadiness: new HarnessPageReadiness(),
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: {
          arkmePluginPath: "/tmp/plugin-v2-upright",
          runtimeManaged: true,
          release: {
            releaseId: "rel-v2",
            probation: true,
            manifest: { artifacts: { harness: { sha256: "h2" }, requiredPlugin: { version: "3.0.80" } } }
          }
        },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        harnessAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2",
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        mainWindow: { isDestroyed: () => false, webContents: { id: 8, isCrashed: () => false }, loadURL: vi.fn(async () => undefined) },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async () => true),
          stop: coreStop
        },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        bufferedHarnessReadyState: null,
        runtimeRecoveryRequired: false,
        activeHarnessOrigin: shellOrigin,
        runtimeDataStore: {},
        runtimeManager: {
          completeCandidate: vi.fn(async () => undefined),
          rollbackCandidate: vi.fn(async () => ({
            releaseId: "rel-v1-legacy",
            probation: false,
            manifest: { artifacts: { harness: { sha256: "h1" }, requiredPlugin: { version: "3.0.79" } } }
          })),
          quarantineCandidate: vi.fn(async () => undefined)
        },
        runtimeEnvironment: "prod",
        accountScopeStore: null,
        accountScopeTransitions: { reset: vi.fn() },
        accountScopeReady: true,
        deepLinks: { peek: () => undefined, markDelivered: vi.fn() },
        createExtensionShareHarnessUrl: (base: string) => base,
        focusMainWindow: vi.fn(),
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({ userDataPath: "/tmp/u", dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", accountScopeRequired: false, runtimeScopeRef: "web:1" }),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: (p: string) => p.includes("upright"),
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: (fn: () => Promise<void>) => { events.push("enqueue-bootstrap"); queued.push(fn); },
        bootstrap: bootstrapMock,
        beginRuntimeUpgrade: vi.fn(async () => undefined),
        initializeHarnessRuntime: vi.fn(async (_rt: unknown, _paths: unknown, _onTx: unknown, _gen: unknown, onCreated: (c: unknown) => void) => {
          initializeAttempt += 1;
          const ctrl = initializeAttempt === 1
            ? { stop: vi.fn(async () => undefined) }
            : { stop: fallbackStop };
          ctx.controller = ctrl;
          onCreated(ctrl);
          ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
        }),
        verifyElectronRuntimePluginHealth: vi.fn(async () => {
          if (initializeAttempt === 1) throw new Error("v2 plugin health failed");
        }),
        commitRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
        rollbackRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
        restoreFailedRuntimeTrial: vi.fn(async (_tx: unknown, steps: { stopHarness: () => Promise<void>; rollbackProfile: () => Promise<void> }) => {
          await steps.stopHarness();
          await steps.rollbackProfile();
          return true;
        }),
        releaseCandidateHarnessNavigation: vi.fn(async () => undefined),
        isDeterministicRuntimeArtifactError: () => false,
        isOptionalExtensionProfileFailure: async () => false,
        launchRuntimeFromRelease: (rel: { releaseId: string }) => ({
          arkmePluginPath: rel.releaseId === "rel-v1-legacy" ? "/tmp/plugin-v1-legacy" : "/tmp/plugin-v2-upright",
          runtimeManaged: true,
          release: rel
        }),
        fetch: vi.fn()
      };
      vm.runInNewContext(compiled, ctx);
      await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(fallbackStop).toHaveBeenCalledWith("restart");
      expect(ctx.controller).toBeNull();
      expect(ctx.dshBackgroundAuthSession).toBeNull();
      expect(ctx.uprightShellMode).toBe(false);
      expect(events).toEqual(["controller.stop:restart", "core.stop", "enqueue-bootstrap"]);
      expect(queued).toHaveLength(1);
      await queued[0]!();
      expect(bootstrapMock).toHaveBeenCalledWith(true);
    }

    // R2-F3: Initial mount -> extension share deep-link navigation -> new preload nonce is non-null -> readiness completes -> probation verifies cleanly.
    {
      const readiness = new HarnessPageReadiness();
      const sessionAbort = new AbortController();
      const senderFor = (url: string) => ({ webContentsId: 9, isMainFrame: true, url });
      const ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        harnessPageReadiness: readiness,
        uprightShellMode: true,
        dshLazyMode: false,
        activeLaunchRuntime: { release: { releaseId: "rel-r2-f3", probation: true } },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        activeHarnessOrigin: shellOrigin,
        standaloneAuthAbort: sessionAbort,
        standaloneShellVerifiedUrl: null,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 0,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        mainWindow: {
          isDestroyed: () => false,
          webContents: { id: 9, isCrashed: () => false },
          loadURL: vi.fn(async (url: string) => {
            (ctx.handleMainFrameDocumentNavigation as (u: string) => void)(url);
          })
        },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 }
        },
        deepLinks: {
          peek: () => ({ extensionId: "ext-1" }),
          markDelivered: vi.fn()
        },
        createExtensionShareHarnessUrl: (base: string) => `${base}/?share=ext-1`,
        focusMainWindow: vi.fn(),
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn()
      };
      vm.runInNewContext(compiled, ctx);

      // Step 1: Initial standalone shell mount completes readiness.
      (ctx.armStandaloneShellReadiness as (w: unknown, s: unknown, sig: AbortSignal) => void)(
        ctx.mainWindow,
        ctx.standaloneCoreSupervisor,
        sessionAbort.signal
      );
      (ctx.handleMainFrameDocumentNavigation as (url: string) => void)(shellUrl);
      const firstNonce = readiness.nonce(senderFor(shellUrl));
      expect(firstNonce).toEqual(expect.any(String));
      expect(readiness.accept(senderFor(shellUrl), firstNonce)).toBe(true);
      await (ctx.standaloneShellReadiness as Promise<void>);
      expect(ctx.standaloneShellVerifiedUrl).toBe(shellUrl);

      // Step 2: Extension share deep link navigates mainWindow -> MUST re-arm fresh non-null nonce.
      await (ctx.deliverPendingDeepLink as () => Promise<void>)();
      const shareUrl = `${shellOrigin}/?share=ext-1`;
      expect(ctx.standaloneShellVerifiedUrl).toBeNull();
      const secondNonce = readiness.nonce(senderFor(shareUrl));
      expect(secondNonce).toEqual(expect.any(String));
      expect(secondNonce).not.toBe(firstNonce);

      // Step 3: New document finishes mounting and accepts nonce -> verifyUprightStandaloneShellReady() succeeds.
      expect(readiness.accept(senderFor(shareUrl), secondNonce)).toBe(true);
      await expect((ctx.verifyUprightStandaloneShellReady as () => Promise<string>)()).resolves.toBe(shellUrl);
    }
  });

  it("never vetoes after commit-decided in real RuntimeDataTransactionStore and never lets reload emit render-ready after post-commit bind failure (Codex R3 F1/F2)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("async function stopHarnessForExit(")
    );
    const verifySlice = mainSource.slice(
      mainSource.indexOf("async function verifyUprightStandaloneShellReady("),
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted(")
    );
    const engineSlice = mainSource.slice(
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted("),
      mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
    );
    const launchSlice = mainSource.slice(
      mainSource.indexOf("async function launchHarnessRuntime("),
      mainSource.indexOf("function finishRuntimeBootstrap(")
    );
    const compiled = ts.transpileModule(`${guardSlice}\n${verifySlice}\n${engineSlice}\n${launchSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    const shellUrl = "http://127.0.0.1:41234/";
    const shellOrigin = "http://127.0.0.1:41234";

    // R3-F1: With real RuntimeDataTransactionStore, a crash during commitProfile (AFTER commit-decided)
    // MUST still roll forward through commitRelease and complete the transaction (not strand commit-decided!).
    tmpDir = mkdtempSync(path.join(tmpdir(), "arkme-r3-tx-"));
    const dshHome = path.join(tmpDir, "dsh");
    mkdirSync(dshHome, { recursive: true });
    writeFileSync(path.join(dshHome, "seed.txt"), "ok", "utf8");
    const settingsPath = path.join(tmpDir, "settings.json");
    writeFileSync(settingsPath, "{}", "utf8");
    const store = new RuntimeDataTransactionStore({ userDataPath: tmpDir, environment: "prod" });
    {
      let crashed = false;
      const completeCandidate = vi.fn(async () => undefined);
      const logLines: string[] = [];
      const ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        BadRuntimeReleaseBlockedError: class extends Error {},
        RuntimePluginReadinessError: class extends Error { code = "PLUGIN_UNHEALTHY"; },
        path,
        harnessPageReadiness: new HarnessPageReadiness(),
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: {
          arkmePluginPath: "/tmp/plugin-v2",
          runtimeManaged: true,
          release: {
            releaseId: "rel-r3-tx",
            probation: true,
            manifest: { artifacts: { harness: { sha256: "h-r3" }, requiredPlugin: { version: "3.0.80" } } }
          }
        },
        activeAccountScope: { dshHome, settingsPath, logPath: path.join(tmpDir, "dsh.log"), runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        harnessAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2",
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        mainWindow: { isDestroyed: () => false, webContents: { id: 10, isCrashed: () => crashed } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async () => true),
          stop: vi.fn(async () => undefined)
        },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        bufferedHarnessReadyState: null,
        runtimeRecoveryRequired: false,
        activeHarnessOrigin: shellOrigin,
        runtimeDataStore: store,
        runtimeManager: {
          completeCandidate,
          rollbackCandidate: vi.fn(async () => undefined),
          quarantineCandidate: vi.fn(async () => undefined)
        },
        runtimeEnvironment: "prod",
        accountScopeStore: null,
        accountScopeTransitions: { reset: vi.fn() },
        accountScopeReady: true,
        app: { getPath: () => tmpDir! },
        accountScopeLaunchPaths: () => ({ userDataPath: tmpDir!, dshHome, settingsPath, accountScopeRequired: false, runtimeScopeRef: "web:1" }),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
        logDiagnostic: (event: string, payload?: unknown) => {
          logLines.push(payload === undefined ? event : `${event} ${JSON.stringify(payload)}`);
        },
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: () => true,
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: vi.fn(),
        bootstrap: vi.fn(async () => undefined),
        beginRuntimeUpgrade,
        commitRuntimeUpgrade,
        restoreFailedRuntimeTrial,
        initializeHarnessRuntime: vi.fn(async (_rt: unknown, _paths: unknown, onTx: (tx: unknown) => void, _gen: unknown, onCreated: (c: unknown) => void) => {
          onTx({ id: "p-tx" });
          const ctrl = { stop: vi.fn(async () => undefined) };
          ctx.controller = ctrl;
          onCreated(ctrl);
          ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          (ctx.setDesktopDshEngineState as (s: unknown) => void)({ upright: true, status: "ready", lazy: false });
        }),
        verifyElectronRuntimePluginHealth: vi.fn(async () => undefined),
        commitRuntimeManagedProfileTransaction: vi.fn(async () => {
          // Simulate renderer crashing AFTER commit-decided was already persisted!
          crashed = true;
          (ctx.invalidateStandaloneShellReadiness as () => void)();
        }),
        rollbackRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
        releaseCandidateHarnessNavigation: vi.fn(async () => undefined),
        isDeterministicRuntimeArtifactError: () => false,
        isOptionalExtensionProfileFailure: async () => false,
        launchRuntimeFromRelease: (rel: unknown) => ({ arkmePluginPath: "/tmp/plugin-v2", runtimeManaged: true, release: rel }),
        fetch: vi.fn()
      };
      vm.runInNewContext(compiled, ctx);
      await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      // Transaction rolled forward cleanly (no stranded commit-decided pending recovery!)
      expect(completeCandidate).toHaveBeenCalledTimes(1);
      expect(await store.hasPendingRecovery()).toBe(false);
      // And because renderer crashed, post-commit render-ready is STILL not emitted!
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-r3-tx" },
        release: { releaseId: "rel-r3-tx" },
        log: logLines.join("\n")
      })).toBe(false);
    }

    // R3-F2: Candidate commits, then post-commit setDshEngineTarget fails (engine status = failed),
    // then page reloads and completes HarnessPageReadiness -> MUST NOT emit render-ready or pass smoke!
    {
      const readiness = new HarnessPageReadiness();
      const sessionAbort = new AbortController();
      const logLines: string[] = [];
      let bindCount = 0;
      const ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        BadRuntimeReleaseBlockedError: class extends Error {},
        RuntimePluginReadinessError: class extends Error { code = "PLUGIN_UNHEALTHY"; },
        path,
        harnessPageReadiness: readiness,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: {
          arkmePluginPath: "/tmp/plugin-v2",
          runtimeManaged: true,
          release: {
            releaseId: "rel-r3-f2",
            probation: true,
            manifest: { artifacts: { harness: { sha256: "h2" }, requiredPlugin: { version: "3.0.80" } } }
          }
        },
        activeAccountScope: { dshHome, settingsPath, logPath: path.join(tmpDir, "dsh2.log"), runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        harnessAuthSession: null,
        controller: null,
        standaloneAuthAbort: sessionAbort,
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2",
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        mainWindow: { isDestroyed: () => false, webContents: { id: 11, isCrashed: () => false } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async (target: string | null) => {
            if (target === null) return true;
            bindCount += 1;
            // First bind (pre-commit probation check) succeeds; post-commit bind fails!
            return bindCount === 1;
          }),
          stop: vi.fn(async () => undefined)
        },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        bufferedHarnessReadyState: null,
        runtimeRecoveryRequired: false,
        activeHarnessOrigin: shellOrigin,
        runtimeDataStore: {},
        runtimeManager: {
          completeCandidate: vi.fn(async () => undefined),
          rollbackCandidate: vi.fn(async () => undefined),
          quarantineCandidate: vi.fn(async () => undefined)
        },
        runtimeEnvironment: "prod",
        accountScopeStore: null,
        accountScopeTransitions: { reset: vi.fn() },
        accountScopeReady: true,
        app: { getPath: () => tmpDir! },
        accountScopeLaunchPaths: () => ({ userDataPath: tmpDir!, dshHome, settingsPath, accountScopeRequired: false, runtimeScopeRef: "web:1" }),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
        logDiagnostic: (event: string, payload?: unknown) => {
          logLines.push(payload === undefined ? event : `${event} ${JSON.stringify(payload)}`);
        },
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: () => true,
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: vi.fn(),
        bootstrap: vi.fn(async () => undefined),
        beginRuntimeUpgrade: vi.fn(async () => undefined),
        commitRuntimeUpgrade: vi.fn(async () => undefined),
        restoreFailedRuntimeTrial: vi.fn(async () => true),
        initializeHarnessRuntime: vi.fn(async (_rt: unknown, _paths: unknown, _onTx: unknown, _gen: unknown, onCreated: (c: unknown) => void) => {
          const ctrl = { stop: vi.fn(async () => undefined) };
          ctx.controller = ctrl;
          onCreated(ctrl);
          ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          (ctx.setDesktopDshEngineState as (s: unknown) => void)({ upright: true, status: "ready", lazy: false });
        }),
        verifyElectronRuntimePluginHealth: vi.fn(async () => undefined),
        commitRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
        rollbackRuntimeManagedProfileTransaction: vi.fn(async () => undefined),
        releaseCandidateHarnessNavigation: vi.fn(async () => undefined),
        isDeterministicRuntimeArtifactError: () => false,
        isOptionalExtensionProfileFailure: async () => false,
        launchRuntimeFromRelease: (rel: unknown) => ({ arkmePluginPath: "/tmp/plugin-v2", runtimeManaged: true, release: rel }),
        fetch: vi.fn()
      };
      vm.runInNewContext(compiled, ctx);
      await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect((ctx.desktopDshEngineState as { status: string }).status).toBe("failed");

      // Now simulate the renderer navigating/reloading and completing page readiness while engine is failed.
      (ctx.handleMainFrameDocumentNavigation as (url: string) => void)(shellUrl);
      const sender = { webContentsId: 11, isMainFrame: true, url: shellUrl };
      const nonce = readiness.nonce(sender);
      expect(nonce).toEqual(expect.any(String));
      expect(readiness.accept(sender, nonce)).toBe(true);
      await (ctx.standaloneShellReadiness as Promise<void>);

      expect(logLines.some(line => line.startsWith("render-ready "))).toBe(false);
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-r3-f2" },
        release: { releaseId: "rel-r3-f2" },
        log: logLines.join("\n")
      })).toBe(false);
    }
  });

  it("drains conversation drafts before rollback core replacement and rejects stale async renderState bind results (Codex R4 F1/F2)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("async function stopHarnessForExit(")
    );
    const verifySlice = mainSource.slice(
      mainSource.indexOf("async function verifyUprightStandaloneShellReady("),
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted(")
    );
    const engineSlice = mainSource.slice(
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted("),
      mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
    );
    const renderSlice = mainSource.slice(
      mainSource.indexOf("async function renderState("),
      mainSource.indexOf("function notificationWindow(")
    );
    const compiled = ts.transpileModule(`${guardSlice}\n${verifySlice}\n${engineSlice}\n${renderSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    const shellUrl = "http://127.0.0.1:41234/";
    const shellOrigin = "http://127.0.0.1:41234";

    // R4-F1a: Rollback to another upright plugin MUST call conversationWindows.prepareToClose() BEFORE startUprightStandaloneCore().
    // R4-F1b: If prepareToClose() fails, rollback core replacement MUST abort without stopping/replacing the live core.
    for (const draftSaveFails of [false, true]) {
      const order: string[] = [];
      const startCore = vi.fn(async () => { order.push("start-core"); });
      const ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin-v2" },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2",
        activeHarnessOrigin: shellOrigin,
        mainWindow: { isDestroyed: () => false, webContents: { id: 12, isCrashed: () => false } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async () => true),
          stop: vi.fn(async () => { order.push("stop-core"); })
        },
        conversationWindows: {
          prepareToClose: vi.fn(async () => {
            order.push("prepare-to-close");
            if (draftSaveFails) throw new Error("draft flush failed");
          })
        },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({}),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: () => true,
        startUprightStandaloneCore: startCore,
        enqueueAction: vi.fn(),
        bootstrap: vi.fn(async () => undefined),
        launchHarnessRuntime: vi.fn(async () => {
          ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          return { arkmePluginPath: "/tmp/plugin-v1-fallback" };
        })
      };
      vm.runInNewContext(compiled, ctx);
      await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      if (draftSaveFails) {
        expect(order).toEqual(["prepare-to-close"]);
        expect(startCore).not.toHaveBeenCalled();
        expect((ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      } else {
        expect(order).toEqual(["prepare-to-close", "start-core"]);
        expect(startCore).toHaveBeenCalledTimes(1);
      }
    }

    // R4-F2: Delayed async renderState({ kind: "ready" }) resolving AFTER post-commit bind failure + clear
    // MUST NOT flip standaloneCoreDshTargetBound=true or status="ready", and reload MUST NOT pass smoke.
    {
      const readiness = new HarnessPageReadiness();
      const sessionAbort = new AbortController();
      const logLines: string[] = [];
      let resolveDelayedRenderBind!: (ok: boolean) => void;
      let setTargetCall = 0;
      const ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        harnessPageReadiness: readiness,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: {
          arkmePluginPath: "/tmp/plugin-v2",
          release: { releaseId: "rel-r4-f2", probation: false }
        },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        lastHarnessReadyState: null,
        dshBackgroundAuthSession: null,
        controller: null,
        standaloneAuthAbort: sessionAbort,
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2",
        activeHarnessOrigin: shellOrigin,
        mainWindow: { isDestroyed: () => false, webContents: { id: 13, isCrashed: () => false } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn((target: string | null) => {
            if (target === null) return Promise.resolve(true);
            setTargetCall += 1;
            if (setTargetCall === 1) {
              // Call #1 from delayed renderState("ready"): stays pending until AFTER post-commit bind fails!
              return new Promise<boolean>(resolve => { resolveDelayedRenderBind = resolve; });
            }
            // Call #2 from ensureBackgroundDshEngineStarted: fails!
            return Promise.resolve(false);
          }),
          stop: vi.fn(async () => undefined)
        },
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({}),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { ctx.desktopDshEngineState = next; },
        logDiagnostic: (event: string, payload?: unknown) => {
          logLines.push(payload === undefined ? event : `${event} ${JSON.stringify(payload)}`);
        },
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: () => true,
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: vi.fn(),
        bootstrap: vi.fn(async () => undefined),
        launchHarnessRuntime: vi.fn(async (rt: unknown) => {
          ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          // Fire unawaited renderState("ready") just like DesktopController listener does.
          void (ctx.renderState as (s: unknown) => Promise<void>)({ kind: "ready", url: "http://127.0.0.1:54321/" });
          logLines.push('runtime-candidate-complete {"releaseId":"rel-r4-f2"}');
          return rt;
        })
      };
      vm.runInNewContext(compiled, ctx);

      await (ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect((ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      expect(ctx.standaloneCoreDshTargetBound).toBe(false);

      // Now let the stale delayed renderState("ready") response resolve with `true`!
      resolveDelayedRenderBind(true);
      await new Promise(resolve => setTimeout(resolve, 10));

      // Stale result MUST be ignored: status stays "failed" and target bound stays false!
      expect((ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      expect(ctx.standaloneCoreDshTargetBound).toBe(false);

      // Reload page and complete HarnessPageReadiness -> STILL must NOT emit render-ready or pass smoke!
      (ctx.handleMainFrameDocumentNavigation as (url: string) => void)(shellUrl);
      const sender = { webContentsId: 13, isMainFrame: true, url: shellUrl };
      const nonce = readiness.nonce(sender);
      expect(readiness.accept(sender, nonce)).toBe(true);
      await (ctx.standaloneShellReadiness as Promise<void>);

      expect(logLines.some(line => line.startsWith("render-ready "))).toBe(false);
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-r4-f2" },
        release: { releaseId: "rel-r4-f2" },
        log: logLines.join("\n")
      })).toBe(false);

      // Happy path when unawaited renderState("ready") is superseded by ensureBackgroundDshEngineStarted's own bind:
      // ensureBackgroundDshEngineStarted itself publishes status="ready" and emits post-commit render-ready!
      const happyLogs: string[] = [];
      let resolveSupersededBind!: (ok: boolean) => void;
      let happyCall = 0;
      const happyCtx: Record<string, unknown> = {
        ...ctx,
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        standaloneShellVerifiedUrl: shellUrl,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn((target: string | null) => {
            if (target === null) return Promise.resolve(true);
            happyCall += 1;
            if (happyCall === 1) {
              return new Promise<boolean>(resolve => { resolveSupersededBind = resolve; });
            }
            return Promise.resolve(true);
          }),
          stop: vi.fn(async () => undefined)
        },
        setDesktopDshEngineState: (next: unknown) => { happyCtx.desktopDshEngineState = next; },
        logDiagnostic: (event: string, payload?: unknown) => {
          happyLogs.push(payload === undefined ? event : `${event} ${JSON.stringify(payload)}`);
        },
        launchHarnessRuntime: vi.fn(async (rt: unknown) => {
          happyCtx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          void (happyCtx.renderState as (s: unknown) => Promise<void>)({ kind: "ready", url: "http://127.0.0.1:54321/" });
          happyLogs.push('runtime-candidate-complete {"releaseId":"rel-r4-f2"}');
          return rt;
        })
      };
      vm.runInNewContext(compiled, happyCtx);
      await (happyCtx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      resolveSupersededBind(true);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect((happyCtx.desktopDshEngineState as { status: string }).status).toBe("ready");
      expect(happyCtx.standaloneCoreDshTargetBound).toBe(true);
      expect(hasCompletedPackagedRuntimeStartup({
        state: { activeReleaseId: "rel-r4-f2" },
        release: { releaseId: "rel-r4-f2" },
        log: happyLogs.join("\n")
      })).toBe(true);
    }

    // R5-F1: First rollback attempt fails in prepareToClose() (preserving candidate core); subsequent retry via
    // restartBackgroundDshEngine() MUST still detect standaloneCorePluginPath mismatch and complete core switch
    // (for BOTH upright fallback plugin and pre-upright legacy fallback plugin without standalone-core.js!).
    for (const fallbackHasStandaloneCore of [true, false]) {
      const restartSlice = mainSource.slice(
        mainSource.indexOf("async function cancelAndStopBackgroundDshEngine("),
        mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
      );
      const retryCompiled = ts.transpileModule(`${guardSlice}\n${verifySlice}\n${engineSlice}\n${restartSlice}`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
      }).outputText;

      const candidatePlugin = "/tmp/plugin-v2-upright";
      const fallbackPlugin = fallbackHasStandaloneCore ? "/tmp/plugin-v1-upright" : "/tmp/plugin-v1-legacy";
      let failDraftFlush = true;
      const events: string[] = [];
      const queued: Array<() => Promise<void>> = [];
      const bootstrapMock = vi.fn(async () => { events.push("bootstrap"); });
      const fallbackControllerStop = vi.fn(async (reason: string) => { events.push(`controller.stop:${reason}`); });
      const startCore = vi.fn(async (rt: { arkmePluginPath: string }) => {
        events.push(`start-core:${rt.arkmePluginPath}`);
        r5Ctx.standaloneCorePluginPath = rt.arkmePluginPath;
      });
      const r5Ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: { arkmePluginPath: candidatePlugin },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: candidatePlugin,
        activeHarnessOrigin: shellOrigin,
        mainWindow: { isDestroyed: () => false, webContents: { id: 14, isCrashed: () => false } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async () => true),
          stop: vi.fn(async () => { events.push("core.stop"); })
        },
        conversationWindows: {
          prepareToClose: vi.fn(async () => {
            events.push(`prepare-to-close:${failDraftFlush ? "fail" : "ok"}`);
            if (failDraftFlush) throw new Error("draft save failed");
          })
        },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({}),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { r5Ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: (p: string) => p.includes("upright"),
        startUprightStandaloneCore: startCore,
        enqueueAction: (fn: () => Promise<void>) => { events.push("enqueue-bootstrap"); queued.push(fn); },
        bootstrap: bootstrapMock,
        launchHarnessRuntime: vi.fn(async () => {
          r5Ctx.controller = { stop: fallbackControllerStop };
          r5Ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          return { arkmePluginPath: fallbackPlugin };
        })
      };
      vm.runInNewContext(retryCompiled, r5Ctx);

      // Attempt 1: prepareToClose() fails -> candidate core stays intact, activeLaunchRuntime points to fallback.
      await (r5Ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect((r5Ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      expect(r5Ctx.standaloneCorePluginPath).toBe(candidatePlugin);
      expect(startCore).not.toHaveBeenCalled();
      expect(queued).toHaveLength(0);

      // Attempt 2: user resolves draft and retries via restartBackgroundDshEngine() -> MUST switch core or enter legacy bootstrap!
      failDraftFlush = false;
      await (r5Ctx.restartBackgroundDshEngine as () => Promise<void>)();
      if (fallbackHasStandaloneCore) {
        expect(startCore).toHaveBeenCalledTimes(1);
        expect(r5Ctx.standaloneCorePluginPath).toBe(fallbackPlugin);
        expect((r5Ctx.desktopDshEngineState as { status: string }).status).toBe("ready");
      } else {
        expect(r5Ctx.uprightShellMode).toBe(false);
        expect(r5Ctx.standaloneCorePluginPath).toBeNull();
        expect(r5Ctx.controller).toBeNull();
        expect(queued).toHaveLength(1);
        await queued[0]!();
        expect(bootstrapMock).toHaveBeenCalledWith(true);
      }
    }

    // R6-F1: If startUprightStandaloneCore fails before READY on fallback switch (leaving supervisor/pluginPath null),
    // subsequent restartBackgroundDshEngine() retry MUST re-attempt startUprightStandaloneCore() and recover!
    {
      const restartSlice = mainSource.slice(
        mainSource.indexOf("async function cancelAndStopBackgroundDshEngine("),
        mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
      );
      const retryCompiled = ts.transpileModule(`${guardSlice}\n${verifySlice}\n${engineSlice}\n${restartSlice}`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
      }).outputText;

      let coreStartCalls = 0;
      const r6F1Ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin-v2-upright" },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2-upright",
        activeHarnessOrigin: shellOrigin,
        mainWindow: { isDestroyed: () => false, webContents: { id: 15, isCrashed: () => false } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async () => true),
          stop: vi.fn(async () => undefined)
        },
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({}),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { r6F1Ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: () => true,
        startUprightStandaloneCore: vi.fn(async (rt: { arkmePluginPath: string }) => {
          coreStartCalls += 1;
          r6F1Ctx.standaloneCoreSupervisor = null;
          r6F1Ctx.standaloneCorePluginPath = null;
          if (coreStartCalls === 1) throw new Error("standalone-core exited before READY");
          r6F1Ctx.standaloneCoreSupervisor = {
            info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 456 },
            setDshEngineTarget: vi.fn(async () => true),
            stop: vi.fn(async () => undefined)
          };
          r6F1Ctx.standaloneCorePluginPath = rt.arkmePluginPath;
          r6F1Ctx.standaloneShellVerifiedUrl = shellUrl;
        }),
        enqueueAction: vi.fn(),
        bootstrap: vi.fn(async () => undefined),
        launchHarnessRuntime: vi.fn(async () => {
          r6F1Ctx.controller = { stop: vi.fn(async () => undefined) };
          r6F1Ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          return { arkmePluginPath: "/tmp/plugin-v1-upright" };
        })
      };
      vm.runInNewContext(retryCompiled, r6F1Ctx);

      await (r6F1Ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(coreStartCalls).toBe(1);
      expect((r6F1Ctx.desktopDshEngineState as { status: string }).status).toBe("failed");
      expect(r6F1Ctx.standaloneCorePluginPath).toBeNull();

      await (r6F1Ctx.restartBackgroundDshEngine as () => Promise<void>)();
      expect(coreStartCalls).toBe(2);
      expect(r6F1Ctx.standaloneCorePluginPath).toBe("/tmp/plugin-v1-upright");
      expect((r6F1Ctx.desktopDshEngineState as { status: string }).status).toBe("ready");
    }

    // R6-F2: In legacy pre-upright fallback, if activeController.stop("restart") throws, uprightShellMode and
    // standaloneCoreSupervisor MUST remain intact so restartBackgroundDshEngine() retries and completes legacy bootstrap!
    {
      const restartSlice = mainSource.slice(
        mainSource.indexOf("async function cancelAndStopBackgroundDshEngine("),
        mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
      );
      const retryCompiled = ts.transpileModule(`${guardSlice}\n${verifySlice}\n${engineSlice}\n${restartSlice}`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
      }).outputText;

      let failStopOnce = true;
      const queued: Array<() => Promise<void>> = [];
      const bootstrapMock = vi.fn(async () => undefined);
      const coreStop = vi.fn(async () => undefined);
      const controllerRetry = vi.fn(async () => undefined);
      const r6F2Ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin-v2-upright" },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2-upright",
        activeHarnessOrigin: shellOrigin,
        mainWindow: { isDestroyed: () => false, webContents: { id: 16, isCrashed: () => false } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async () => true),
          stop: coreStop
        },
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({}),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { r6F2Ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: (p: string) => p.includes("upright"),
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: (fn: () => Promise<void>) => { queued.push(fn); },
        bootstrap: bootstrapMock,
        launchHarnessRuntime: vi.fn(async () => {
          r6F2Ctx.controller = {
            stop: vi.fn(async () => {
              if (failStopOnce) {
                failStopOnce = false;
                throw new Error("DSH process refused stop");
              }
            }),
            retry: controllerRetry
          };
          r6F2Ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          return { arkmePluginPath: "/tmp/plugin-v1-legacy" };
        })
      };
      vm.runInNewContext(retryCompiled, r6F2Ctx);

      // Attempt 1: controller.stop("restart") throws -> uprightShellMode and standaloneCoreSupervisor MUST remain intact!
      await (r6F2Ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      expect(r6F2Ctx.uprightShellMode).toBe(true);
      expect(r6F2Ctx.standaloneCoreSupervisor).not.toBeNull();
      expect(coreStop).not.toHaveBeenCalled();
      expect(queued).toHaveLength(0);
      expect((r6F2Ctx.desktopDshEngineState as { status: string }).status).toBe("failed");

      // Attempt 2: restartBackgroundDshEngine() retries in upright mode -> stops controller, stops core, switches mode, enqueues bootstrap(true)!
      await (r6F2Ctx.restartBackgroundDshEngine as () => Promise<void>)();
      expect(controllerRetry).not.toHaveBeenCalled();
      expect(coreStop).toHaveBeenCalledTimes(1);
      expect(r6F2Ctx.uprightShellMode).toBe(false);
      expect(r6F2Ctx.controller).toBeNull();
      expect(queued).toHaveLength(1);
      await queued[0]!();
      expect(bootstrapMock).toHaveBeenCalledWith(true);
    }

    // R7-F1: Cancellation/exit during legacy fallback controller.stop, core.stop, or after queuing bootstrap
    // MUST NEVER invoke bootstrap(true) or reset appExitRequested!
    for (const cancelPoint of ["during-controller-stop", "during-core-stop", "after-enqueue"] as const) {
      const queued: Array<() => Promise<void>> = [];
      const bootstrapMock = vi.fn(async () => {
        r7Ctx.appExitRequested = false;
      });
      const r7Ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin-v2-upright" },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2-upright",
        activeHarnessOrigin: shellOrigin,
        mainWindow: { isDestroyed: () => false, webContents: { id: 17, isCrashed: () => false } },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn(async () => true),
          stop: vi.fn(async () => {
            if (cancelPoint === "during-core-stop") {
              r7Ctx.appExitRequested = true;
              r7Ctx.dshEngineGeneration = (r7Ctx.dshEngineGeneration as number) + 1;
            }
          })
        },
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({}),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { r7Ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: (p: string) => p.includes("upright"),
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: (fn: () => Promise<void>) => { queued.push(fn); },
        bootstrap: bootstrapMock,
        launchHarnessRuntime: vi.fn(async () => {
          r7Ctx.controller = {
            stop: vi.fn(async () => {
              if (cancelPoint === "during-controller-stop") {
                r7Ctx.appExitRequested = true;
                r7Ctx.dshEngineGeneration = (r7Ctx.dshEngineGeneration as number) + 1;
              }
            })
          };
          r7Ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: new AbortController().signal };
          return { arkmePluginPath: "/tmp/plugin-v1-legacy" };
        })
      };
      vm.runInNewContext(compiled, r7Ctx);
      await (r7Ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      if (cancelPoint === "after-enqueue") {
        expect(queued).toHaveLength(1);
        r7Ctx.appExitRequested = true;
        r7Ctx.dshEngineGeneration = (r7Ctx.dshEngineGeneration as number) + 1;
        await queued[0]!();
      } else {
        expect(queued).toHaveLength(0);
      }
      expect(bootstrapMock, `cancelPoint=${cancelPoint}`).not.toHaveBeenCalled();
      expect(r7Ctx.appExitRequested, `cancelPoint=${cancelPoint}`).toBe(true);
    }

    // R8-F1: Cancellation (both quit via stopHarnessForExit and restart via restartBackgroundDshEngine) while
    // post-commit updateStandaloneCoreDshTarget() is pending MUST resolve cleanly as cancelled, NOT throw bind failure!
    for (const trigger of ["quit", "restart"] as const) {
      const fullGuardSlice = mainSource.slice(
        mainSource.indexOf("function isDshGenerationActive("),
        mainSource.indexOf("async function closeDirectoryPickerForExit(")
      );
      const restartSlice = mainSource.slice(
        mainSource.indexOf("async function cancelAndStopBackgroundDshEngine("),
        mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
      );
      const r8Compiled = ts.transpileModule(`${fullGuardSlice}\n${verifySlice}\n${engineSlice}\n${restartSlice}`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
      }).outputText;

      let resolvePendingBind!: (ok: boolean) => void;
      let bindCalls = 0;
      let launchCalls = 0;
      const r8Ctx: Record<string, unknown> = {
        URL,
        AbortController,
        AbortSignal,
        DshEngineLaunchCancelledError,
        appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
        conversationQuitPrepared: false,
        uprightShellMode: true,
        dshLazyMode: false,
        dshEngineGeneration: 1,
        dshEngineStartPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshHarnessInstallPromise: null,
        dshWarmupScheduler: new DeferredDshWarmupScheduler(),
        standaloneCoreRecoveryTimer: null,
        standaloneCoreRecoveryState: "idle",
        standaloneCoreRecoveryGeneration: 0,
        mainRendererRecoveryTimer: null,
        activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin-v2-upright" },
        activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1" },
        desktopDshEngineState: { upright: true, status: "idle", lazy: false },
        dshBackgroundAuthSession: null,
        controller: null,
        standaloneAuthAbort: new AbortController(),
        standaloneShellVerifiedUrl: shellUrl,
        standaloneShellReadiness: null,
        standaloneShellReadinessAbort: null,
        standaloneShellReadinessPending: false,
        standaloneShellDocumentGeneration: 1,
        standaloneCoreDshTargetBound: false,
        standaloneCoreDshTargetSeq: 0,
        standaloneCorePluginPath: "/tmp/plugin-v2-upright",
        activeHarnessOrigin: shellOrigin,
        mainWindow: { isDestroyed: () => false, webContents: { id: 18, isCrashed: () => false } },
        longArticleWindows: { size: 0 },
        miniAppWindows: { size: 0, setAccount: vi.fn(), closeAll: vi.fn() },
        harnessCookieInstaller: { idle: vi.fn(async () => undefined) },
        desktopSessionSelection: { invalidate: vi.fn(), flush: vi.fn(async () => undefined) },
        conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
        standaloneCoreSupervisor: {
          info: { url: shellUrl, origin: shellOrigin, port: 41234, pid: 123 },
          setDshEngineTarget: vi.fn((target: string | null) => {
            if (target === null) return Promise.resolve(true);
            bindCalls += 1;
            if (bindCalls === 1) {
              return new Promise<boolean>(resolve => { resolvePendingBind = resolve; });
            }
            return Promise.resolve(true);
          }),
          stop: vi.fn(async () => undefined)
        },
        deferredAccountScopeRelaunch: false,
        holdCandidateNavigation: false,
        app: { getPath: () => "/tmp/u" },
        accountScopeLaunchPaths: () => ({}),
        ensurePreviousHarnessExitedOnce: vi.fn(async () => undefined),
        ensureDshProfileRecoveredForScope: vi.fn(async () => undefined),
        setDesktopDshEngineState: (next: unknown) => { r8Ctx.desktopDshEngineState = next; },
        logDiagnostic: vi.fn(),
        logUprightTiming: vi.fn(),
        harnessCookieHeader: () => "dsh=1",
        scheduleAccountScopeRelaunch: vi.fn(),
        hasStandaloneCoreBundle: () => true,
        startUprightStandaloneCore: vi.fn(async () => undefined),
        enqueueAction: vi.fn(),
        bootstrap: vi.fn(async () => undefined),
        clearTimeout,
        launchHarnessRuntime: vi.fn(async (rt: unknown) => {
          launchCalls += 1;
          const authAbort = new AbortController();
          r8Ctx.controller = {
            stop: vi.fn(async () => {
              authAbort.abort();
            })
          };
          r8Ctx.dshBackgroundAuthSession = { url: "http://127.0.0.1:54321/", signal: authAbort.signal };
          return rt;
        })
      };
      vm.runInNewContext(r8Compiled, r8Ctx);

      const initialStart = (r8Ctx.ensureBackgroundDshEngineStarted as () => Promise<void>)();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(bindCalls).toBe(1);

      const triggerPromise = trigger === "quit"
        ? (r8Ctx.stopHarnessForExit as () => Promise<void>)()
        : (r8Ctx.restartBackgroundDshEngine as () => Promise<void>)();
      await new Promise(resolve => setTimeout(resolve, 10));
      resolvePendingBind(true);

      await expect(Promise.all([initialStart, triggerPromise])).resolves.toBeDefined();
      if (trigger === "quit") {
        expect(r8Ctx.appExitRequested).toBe(true);
        expect(r8Ctx.conversationQuitPrepared).toBe(true);
        expect((r8Ctx.miniAppWindows as { closeAll: ReturnType<typeof vi.fn> }).closeAll).toHaveBeenCalledOnce();
      } else {
        expect(launchCalls).toBe(2);
        expect((r8Ctx.desktopDshEngineState as { status: string }).status).toBe("ready");
      }
    }
  });

  it("guards broken stdio EIO/EPIPE, blocks safeSendToWindow on gone renderers, and auto-recovers white-screened main renderer", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const stdioSlice = mainSource.slice(
      mainSource.indexOf("function isBrokenStdioStreamError("),
      mainSource.indexOf("installBrokenStdioErrorGuard();")
    );
    const sendSlice = mainSource.slice(
      mainSource.indexOf("function safeSendToWindow("),
      mainSource.indexOf("function setDesktopDshEngineState(")
    );
    const recoverySlice = mainSource.slice(
      mainSource.indexOf("function scheduleMainRendererRecovery("),
      mainSource.indexOf("async function startUprightStandaloneCore(")
    );
    const compiled = ts.transpileModule(`${stdioSlice}\n${sendSlice}\n${recoverySlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    const sendSpy = vi.fn();
    let crashed = false;
    let frame: object | null = {};
    const loadUrlSpy = vi.fn(async () => undefined);
    const renderFailureSpy = vi.fn(async () => undefined);
    const startCoreSpy = vi.fn(async () => undefined);
    const prepareToCloseSpy = vi.fn(async () => undefined);
    const armReadinessSpy = vi.fn();
    const queued: Array<() => Promise<void>> = [];
    const timers: Array<() => void> = [];

    const mockWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        isCrashed: () => crashed,
        get mainFrame() { return frame; },
        send: sendSpy
      },
      loadURL: loadUrlSpy
    };

    const ctx: Record<string, unknown> = {
      appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
      uprightShellMode: true,
      runtimeFailureVisible: false,
      mainWindow: mockWindow,
      mainRendererGone: false,
      mainRendererGoneGeneration: 0,
      mainRendererRecoveryTimer: null,
      mainRendererRecoveryTimerGeneration: null,
      standaloneCoreRecoveryState: "idle",
      standaloneCoreRecoveryGeneration: 0,
      standaloneCoreCrashRecovery: new StandaloneCoreCrashRecoveryPolicy(3, 60_000, [10, 20, 30]),
      mainRendererCrashRecovery: new StandaloneCoreCrashRecoveryPolicy(3, 60_000, [10, 20, 30]),
      standaloneCoreRecoveryTimer: null,
      standaloneCoreSupervisor: { info: { url: "http://127.0.0.1:41234/", origin: "http://127.0.0.1:41234", port: 41234, pid: 1 } },
      standaloneCorePluginPath: "/tmp/plugin",
      standaloneAuthAbort: new AbortController(),
      activeLaunchRuntime: { arkmePluginPath: "/tmp/plugin" },
      activeAccountScope: { dshHome: "/tmp/dsh" },
      activeHarnessOrigin: "http://127.0.0.1:41234",
      lastHarnessReadyState: null,
      harnessAuthSession: null,
      app: { getPath: () => "/tmp/user-data" },
      accountScopeLaunchPaths: () => ({ dshHome: "/tmp/dsh" }),
      hasStandaloneCoreBundle: () => true,
      conversationWindows: { prepareToClose: prepareToCloseSpy },
      armStandaloneShellReadiness: armReadinessSpy,
      startUprightStandaloneCore: startCoreSpy,
      cancelAndStopBackgroundDshEngine: vi.fn(async () => undefined),
      bootstrap: vi.fn(async () => undefined),
      renderState: vi.fn(async () => undefined),
      renderFailure: renderFailureSpy,
      logDiagnostic: vi.fn(),
      enqueueAction: (fn: () => Promise<void>) => { queued.push(fn); },
      setTimeout: (fn: () => void) => { timers.push(fn); return timers.length as unknown as ReturnType<typeof setTimeout>; },
      clearTimeout: vi.fn()
    };
    vm.runInNewContext(compiled, ctx);

    // 1) Broken stdio error classification
    const isBroken = ctx.isBrokenStdioStreamError as (e: unknown) => boolean;
    for (const code of ["EIO", "EPIPE", "EBADF", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]) {
      expect(isBroken(Object.assign(new Error("write failed"), { code }))).toBe(true);
    }
    expect(isBroken(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(false);
    expect(isBroken(new Error("generic"))).toBe(false);
    expect(isBroken(null)).toBe(false);

    // 2) safeSendToWindow blocks sends to dead/gone/crashed/no-mainFrame renderers
    const safeSend = ctx.safeSendToWindow as (w: unknown, ch: string, ...args: unknown[]) => boolean;
    expect(safeSend(mockWindow, "ch", 1)).toBe(true);
    expect(sendSpy).toHaveBeenCalledWith("ch", 1);

    sendSpy.mockClear();
    ctx.mainRendererGone = true; // e.g. clean-exit where isCrashed() is still false!
    expect(safeSend(mockWindow, "ch", 2)).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();

    ctx.mainRendererGone = false;
    crashed = true;
    expect(safeSend(mockWindow, "ch", 3)).toBe(false);
    crashed = false;
    frame = null;
    expect(safeSend(mockWindow, "ch", 4)).toBe(false);
    frame = {};
    sendSpy.mockImplementationOnce(() => { throw new Error("disposed"); });
    expect(safeSend(mockWindow, "ch", 5)).toBe(false);

    // 3) recoverMainRenderer reloads upright core URL and clears mainRendererGone
    ctx.mainRendererGone = true;
    ctx.mainRendererGoneGeneration = 1;
    (ctx.scheduleMainRendererRecovery as (d: { reason?: string; exitCode?: number }) => void)({ reason: "clean-exit", exitCode: 1 });
    expect(timers).toHaveLength(1);
    timers.shift()!();
    expect(queued).toHaveLength(1);
    await queued.shift()!();
    expect(armReadinessSpy).toHaveBeenCalledTimes(1);
    expect(loadUrlSpy).toHaveBeenCalledWith("http://127.0.0.1:41234/");
    expect(ctx.mainRendererGone).toBe(false);

    // 4) If render-process-gone fires AGAIN mid-loadURL, mainRendererGone stays true!
    ctx.mainRendererGone = true;
    ctx.mainRendererGoneGeneration = 2;
    loadUrlSpy.mockImplementationOnce(async () => {
      ctx.mainRendererGone = true;
      ctx.mainRendererGoneGeneration = 3;
    });
    await (ctx.recoverMainRenderer as () => Promise<void>)();
    expect(ctx.mainRendererGone).toBe(true);

    // 5) When core recovery is scheduled, queued, or running, recoverMainRenderer defers cleanly (Codex R1 F2).
    ctx.standaloneCoreSupervisor = null;
    for (const coreState of ["scheduled", "queued", "running"] as const) {
      ctx.standaloneCoreRecoveryState = coreState;
      ctx.runtimeFailureVisible = false;
      await (ctx.recoverMainRenderer as () => Promise<void>)();
      expect(startCoreSpy, `coreState=${coreState}`).not.toHaveBeenCalled();
      expect(renderFailureSpy, `coreState=${coreState}`).not.toHaveBeenCalled();
    }

    // 6) When core recovery is exhausted (even BEFORE onExit's queued renderFailure sets runtimeFailureVisible=true),
    // recoverMainRenderer MUST NOT bypass the core crash budget (Codex R1 F2).
    ctx.standaloneCoreRecoveryState = "exhausted";
    ctx.runtimeFailureVisible = false;
    await (ctx.recoverMainRenderer as () => Promise<void>)();
    expect(startCoreSpy).not.toHaveBeenCalled();
    expect(renderFailureSpy).not.toHaveBeenCalled();

    // Once failure page was visible and crashed again while core is exhausted, re-render failure (still never restart core).
    ctx.runtimeFailureVisible = true;
    await (ctx.recoverMainRenderer as () => Promise<void>)();
    expect(startCoreSpy).not.toHaveBeenCalled();
    expect(renderFailureSpy).toHaveBeenCalledTimes(1);

    // 7) recoverUprightStandaloneCore ALWAYS invokes prepareToClose (so live child windows flush while dead main is skipped by IPC barrier)
    // and renders failure on start error (Codex R2 F2).
    ctx.standaloneCoreRecoveryState = "idle";
    ctx.runtimeFailureVisible = false;
    ctx.mainRendererGone = true;
    startCoreSpy.mockRejectedValueOnce(new Error("core spawn failed"));
    await (ctx.recoverUprightStandaloneCore as () => Promise<void>)();
    expect(prepareToCloseSpy).toHaveBeenCalledTimes(1);
    expect(renderFailureSpy).toHaveBeenCalledTimes(2);
    expect(ctx.standaloneCoreRecoveryState).toBe("idle");

    // 8) Legacy mode auto-recovery without lastHarnessReadyState calls bootstrap(false) — NEVER resets crash budget (Codex R1 F1).
    const bootstrapSpy = ctx.bootstrap as ReturnType<typeof vi.fn>;
    bootstrapSpy.mockClear();
    ctx.uprightShellMode = false;
    ctx.lastHarnessReadyState = null;
    ctx.harnessAuthSession = null;
    ctx.mainRendererCrashRecovery = new StandaloneCoreCrashRecoveryPolicy(3, 60_000, [10, 20, 30]);
    for (let i = 1; i <= 3; i++) {
      ctx.mainRendererGone = true;
      ctx.mainRendererGoneGeneration = 10 + i;
      (ctx.scheduleMainRendererRecovery as (d: { reason?: string; exitCode?: number }) => void)({ reason: "crashed", exitCode: 1 });
      expect(timers).toHaveLength(1);
      timers.shift()!();
      expect(queued).toHaveLength(1);
      await queued.shift()!();
      expect(bootstrapSpy).toHaveBeenLastCalledWith(false);
    }
    // 4th crash within rolling window MUST exhaust budget and queue renderFailure, NOT reset to attempt=1!
    ctx.mainRendererGone = true;
    ctx.mainRendererGoneGeneration = 14;
    renderFailureSpy.mockClear();
    (ctx.scheduleMainRendererRecovery as (d: { reason?: string; exitCode?: number }) => void)({ reason: "crashed", exitCode: 1 });
    expect(queued).toHaveLength(1);

    // 9) Stale budget-exhausted renderFailure task MUST NOT clobber an already-recovered window (Codex R1 F3).
    const staleExhaustedTask = queued.shift()!;
    ctx.mainRendererGone = false; // e.g., an in-flight core recovery already reloaded the page!
    await staleExhaustedTask();
    expect(renderFailureSpy).not.toHaveBeenCalled();

    // And when the crash is STILL active and unrecovered (same window + same generation), it DOES render failure!
    ctx.mainRendererGone = true;
    ctx.mainRendererGoneGeneration = 15;
    (ctx.scheduleMainRendererRecovery as (d: { reason?: string; exitCode?: number }) => void)({ reason: "crashed", exitCode: 1 });
    await queued.shift()!();
    expect(renderFailureSpy).toHaveBeenCalledTimes(1);

    // 10) Second crash with a newer generation during the first crash's backoff timer cancels the stale timer
    // and schedules recovery for the NEW generation so the window is never left white-screened (Codex R2 F1).
    ctx.uprightShellMode = true;
    ctx.runtimeFailureVisible = false;
    ctx.standaloneCoreSupervisor = { info: { url: "http://127.0.0.1:41234/", origin: "http://127.0.0.1:41234", port: 41234, pid: 1 } };
    ctx.standaloneCorePluginPath = "/tmp/plugin";
    ctx.standaloneAuthAbort = new AbortController();
    ctx.mainRendererCrashRecovery = new StandaloneCoreCrashRecoveryPolicy(3, 60_000, [10, 20, 30]);
    const clearTimeoutSpy = ctx.clearTimeout as ReturnType<typeof vi.fn>;
    clearTimeoutSpy.mockClear();
    loadUrlSpy.mockClear();
    timers.length = 0;
    queued.length = 0;

    // Crash #1 schedules timer #1 for generation 20.
    ctx.mainRendererGone = true;
    ctx.mainRendererGoneGeneration = 20;
    (ctx.scheduleMainRendererRecovery as (d: { reason?: string; exitCode?: number }) => void)({ reason: "killed", exitCode: 9 });
    expect(timers).toHaveLength(1);
    const staleTimerId = ctx.mainRendererRecoveryTimer;

    // Deep-link navigation during backoff spawns a renderer that immediately crashes again -> generation 21.
    ctx.mainRendererGone = true;
    ctx.mainRendererGoneGeneration = 21;
    (ctx.scheduleMainRendererRecovery as (d: { reason?: string; exitCode?: number }) => void)({ reason: "crashed", exitCode: 1 });
    expect(clearTimeoutSpy).toHaveBeenCalledWith(staleTimerId);
    expect(timers).toHaveLength(2);

    // Discard cancelled timer #1; run timer #2 -> MUST recover generation 21 and clear mainRendererGone!
    timers.shift();
    timers.shift()!();
    expect(queued).toHaveLength(1);
    await queued.shift()!();
    expect(loadUrlSpy).toHaveBeenCalledWith("http://127.0.0.1:41234/");
    expect(ctx.mainRendererGone).toBe(false);
  });

  it("gates warmup/start when Harness is not installed, supports on-demand install/cancel/failure, and restores 2.2s warmup once installed", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const helpersSlice = mainSource.slice(
      mainSource.indexOf("function harnessDownloadSizeBytes("),
      mainSource.indexOf("function maybeLogUprightRenderReady(")
    );
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("function invalidateStandaloneShellReadiness(")
    );
    const warmupSlice = mainSource.slice(
      mainSource.indexOf("function scheduleDeferredDshWarmup("),
      mainSource.indexOf("async function bootstrap(")
    );
    const installSlice = mainSource.slice(
      mainSource.indexOf("function cancelBackgroundDshHarnessInstall("),
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted(")
    );
    const compiled = ts.transpileModule(`${helpersSlice}\n${guardSlice}\n${warmupSlice}\n${installSlice}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
    }).outputText;

    const states: Array<Record<string, unknown>> = [];
    const startMock = vi.fn(async () => undefined);
    let ensureCalls = 0;
    let mode: "success" | "cancel" | "fail" = "cancel";
    const scheduler = new DeferredDshWarmupScheduler();
    const baseRelease = {
      releaseId: "rel-1",
      probation: false,
      harnessInstalled: false,
      standalonePluginPath: "/tmp/releases/rel-1/plugin",
      pluginPath: "/tmp/releases/rel-1/harness/node_modules/@senguoyun/dsh-arkme",
      dshBinPath: "/tmp/releases/rel-1/harness/node_modules/@deepseek-ai/dsh/lib/bin.js",
      packageManagerBinPath: "/tmp/releases/rel-1/harness/node_modules/.bin",
      packageManagerCliPath: "/tmp/releases/rel-1/harness/node_modules/pnpm/bin/pnpm.cjs",
      manifest: { artifacts: { harness: { size: 120 * 1024 * 1024 } } }
    };

    const ctx: Record<string, unknown> = {
      AbortController,
      Date,
      Math,
      Number,
      UPRIGHT_DSH_WARMUP_DELAY_MS: 2200,
      DshEngineLaunchCancelledError,
      uprightShellMode: true,
      appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
      dshLazyMode: false,
      dshEngineGeneration: 1,
      dshEngineStartPromise: null,
      dshHarnessInstallPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshWarmupScheduler: scheduler,
      desktopDshEngineState: { upright: true, status: "not-installed", installed: false, lazy: false },
      activeLaunchRuntime: {
        harnessInstalled: false,
        standalonePluginPath: baseRelease.standalonePluginPath,
        arkmePluginPath: baseRelease.pluginPath,
        release: baseRelease
      },
      runtimeManager: {
        ensureHarnessInstalled: async (
          _id: string,
          onProgress?: (p: { kind: "runtime-installing"; phase: "download" | "verify" | "install"; harnessPercent: number; pluginPercent: number }) => void,
          signal?: AbortSignal
        ) => {
          ensureCalls += 1;
          onProgress?.({ kind: "runtime-installing", phase: "download", harnessPercent: 42, pluginPercent: 100 });
          if (mode === "cancel") {
            return await new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
            });
          }
          if (mode === "fail") {
            throw new Error("network reset");
          }
          onProgress?.({ kind: "runtime-installing", phase: "verify", harnessPercent: 100, pluginPercent: 100 });
          onProgress?.({ kind: "runtime-installing", phase: "install", harnessPercent: 100, pluginPercent: 100 });
          return { ...baseRelease, harnessInstalled: true };
        }
      },
      launchRuntimeFromRelease: (release: typeof baseRelease) => ({
        harnessInstalled: release.harnessInstalled,
        standalonePluginPath: release.standalonePluginPath,
        arkmePluginPath: release.pluginPath,
        release
      }),
      setDesktopDshEngineState: (next: Record<string, unknown>) => {
        ctx.desktopDshEngineState = next;
        states.push(next);
      },
      ensureBackgroundDshEngineStarted: startMock,
      logDiagnostic: vi.fn(),
      logUprightTiming: vi.fn()
    };

    vm.runInNewContext(compiled, ctx);

    // 1. When Harness is not installed, scheduleDeferredDshWarmup MUST NOT schedule warmup!
    (ctx.scheduleDeferredDshWarmup as () => void)();
    expect(scheduler.isScheduled()).toBe(false);
    expect(startMock).not.toHaveBeenCalled();

    // 2. User starts install and cancels -> resets cleanly to not-installed.
    const cancelTask = (ctx.installAndStartBackgroundDshEngine as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((ctx.desktopDshEngineState as { status: string; installPercent?: number }).status).toBe("downloading");
    expect((ctx.desktopDshEngineState as { installPercent?: number }).installPercent).toBe(42);
    (ctx.cancelBackgroundDshHarnessInstall as () => void)();
    await cancelTask;
    expect((ctx.desktopDshEngineState as { status: string; installed?: boolean }).status).toBe("not-installed");
    expect((ctx.desktopDshEngineState as { installed?: boolean }).installed).toBe(false);

    // 3. Install error emits failed with failureStage="install" and installed=false.
    mode = "fail";
    await (ctx.installAndStartBackgroundDshEngine as () => Promise<void>)();
    expect(ctx.desktopDshEngineState).toMatchObject({
      status: "failed",
      installed: false,
      failureStage: "install",
      error: expect.stringContaining("network reset")
    });
    expect(startMock).not.toHaveBeenCalled();

    // 4. Successful install upgrades activeLaunchRuntime and invokes ensureBackgroundDshEngineStarted!
    mode = "success";
    await (ctx.installAndStartBackgroundDshEngine as () => Promise<void>)();
    expect(ensureCalls).toBe(3);
    expect((ctx.activeLaunchRuntime as { harnessInstalled: boolean }).harnessInstalled).toBe(true);
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(states.some(s => s.status === "installing" && s.installPhase === "verify")).toBe(true);
    expect(states.some(s => s.status === "installing" && s.installPhase === "install")).toBe(true);

    // 5. Once Harness is installed, scheduleDeferredDshWarmup restores the default 2.2s automatic warmup!
    vi.useFakeTimers();
    try {
      ctx.desktopDshEngineState = { upright: true, status: "idle", installed: true, lazy: false };
      startMock.mockClear();
      (ctx.scheduleDeferredDshWarmup as () => void)();
      expect(scheduler.isScheduled()).toBe(true);
      vi.advanceTimersByTime(2200);
      expect(startMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles cancel-after-commit cleanly, stops hanging startup immediately without blocking on install, gates restart menu, and respects lazy probation (Codex Findings #5/#7/#8/#10)", async () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const helpersSlice = mainSource.slice(
      mainSource.indexOf("function harnessDownloadSizeBytes("),
      mainSource.indexOf("function maybeLogUprightRenderReady(")
    );
    const guardSlice = mainSource.slice(
      mainSource.indexOf("function isDshGenerationActive("),
      mainSource.indexOf("function invalidateStandaloneShellReadiness(")
    );
    const warmupSlice = mainSource.slice(
      mainSource.indexOf("function scheduleDeferredDshWarmup("),
      mainSource.indexOf("async function bootstrap(")
    );
    const installSlice = mainSource.slice(
      mainSource.indexOf("function cancelBackgroundDshHarnessInstall("),
      mainSource.indexOf("async function ensureBackgroundDshEngineStarted(")
    );
    const stopAndRestartSlice = mainSource.slice(
      mainSource.indexOf("async function cancelAndStopBackgroundDshEngine("),
      mainSource.indexOf("async function repairBackgroundDshEngineSafeMode(")
    );
    const compiled = ts.transpileModule(
      `${helpersSlice}\n${guardSlice}\n${warmupSlice}\n${installSlice}\n${stopAndRestartSlice}`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }
    ).outputText;

    let resolveEnsure!: (value: unknown) => void;
    let resolveHangingStart!: () => void;
    const stopControllerSpy = vi.fn(async () => { resolveHangingStart?.(); });
    const navigateSpy = vi.fn();
    const scheduler = new DeferredDshWarmupScheduler();
    const baseRelease = {
      releaseId: "rel-race",
      probation: true,
      harnessInstalled: false,
      standalonePluginPath: "/tmp/releases/rel-race/plugin",
      pluginPath: "/tmp/releases/rel-race/harness/node_modules/@senguoyun/dsh-arkme",
      dshBinPath: "/tmp/releases/rel-race/harness/node_modules/@deepseek-ai/dsh/lib/bin.js",
      packageManagerBinPath: "/tmp/releases/rel-race/harness/node_modules/.bin",
      packageManagerCliPath: "/tmp/releases/rel-race/harness/node_modules/pnpm/bin/pnpm.cjs",
      manifest: { artifacts: { harness: { size: 120 * 1024 * 1024 } } }
    };

    const ctx: Record<string, unknown> = {
      AbortController,
      Date,
      Math,
      Number,
      Promise,
      UPRIGHT_DSH_WARMUP_DELAY_MS: 2200,
      DshEngineLaunchCancelledError,
      uprightShellMode: true,
      appExitRequested: false, runtimeRefreshActive: false, runtimeRefreshAbort: null, runtimeRefreshInFlight: null,
      dshLazyMode: true,
      dshEngineGeneration: 1,
      dshEngineStartPromise: null,
      dshHarnessInstallPromise: null,
      dshHarnessInstallAbort: null,
      pendingWorkspaceSelectionAfterDshReady: false,
      harnessNodeModulesPath: () => undefined,
      dshWarmupScheduler: scheduler,
      controller: null,
      dshBackgroundAuthSession: null,
      standaloneCoreSupervisor: null,
      desktopDshEngineState: { upright: true, status: "not-installed", installed: false, lazy: true },
      activeLaunchRuntime: {
        harnessInstalled: false,
        standalonePluginPath: baseRelease.standalonePluginPath,
        arkmePluginPath: baseRelease.pluginPath,
        release: baseRelease
      },
      runtimeManager: {
        ensureHarnessInstalled: async (
          _id: string,
          onProgress?: (p: { kind: "runtime-installing"; phase: "download" | "verify" | "install"; harnessPercent: number; pluginPercent: number }) => void
        ) => {
          onProgress?.({ kind: "runtime-installing", phase: "install", harnessPercent: 100, pluginPercent: 100 });
          return await new Promise(resolve => { resolveEnsure = resolve; });
        }
      },
      launchRuntimeFromRelease: (release: typeof baseRelease) => ({
        harnessInstalled: release.harnessInstalled,
        standalonePluginPath: release.standalonePluginPath,
        arkmePluginPath: release.pluginPath,
        release
      }),
      setDesktopDshEngineState: (next: Record<string, unknown>) => { ctx.desktopDshEngineState = next; },
      navigateRendererToDshEngine: navigateSpy,
      updateStandaloneCoreDshTarget: vi.fn(async () => ({ applied: true, ok: true, seq: 1 })),
      ensureBackgroundDshEngineStarted: vi.fn(async () => {
        ctx.controller = { stop: stopControllerSpy };
        const p = new Promise<void>(resolve => { resolveHangingStart = resolve; });
        ctx.dshEngineStartPromise = p;
        await p;
        ctx.dshEngineStartPromise = null;
      }),
      logDiagnostic: vi.fn(),
      logUprightTiming: vi.fn()
    };

    vm.runInNewContext(compiled, ctx);

    // 1. Finding #8: restartBackgroundDshEngine when not-installed navigates to intro card instead of auto-downloading!
    await (ctx.restartBackgroundDshEngine as () => Promise<void>)();
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(ctx.dshHarnessInstallPromise).toBeNull();

    // 2. Finding #7: cancel arrives during final commit rename -> manager resolves with installed release ->
    // activeLaunchRuntime updates to harnessInstalled=true AND UI settles to idle/installed (never stuck at installing/100%).
    const installTask = (ctx.installAndStartBackgroundDshEngine as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((ctx.desktopDshEngineState as { status: string }).status).toBe("installing");
    (ctx.cancelBackgroundDshHarnessInstall as () => void)();
    resolveEnsure({ ...baseRelease, harnessInstalled: true });
    await installTask;
    expect((ctx.activeLaunchRuntime as { harnessInstalled: boolean }).harnessInstalled).toBe(true);
    expect(ctx.desktopDshEngineState).toMatchObject({ status: "idle", installed: true });
    expect(ctx.ensureBackgroundDshEngineStarted).not.toHaveBeenCalled();

    // 3. Finding #10: with dshLazyMode=true AND probation=true, scheduleDeferredDshWarmup MUST NOT schedule warmup!
    (ctx.scheduleDeferredDshWarmup as () => void)();
    expect(scheduler.isScheduled()).toBe(false);

    // 4. Finding #5: install finishes and enters hanging startup -> cancelAndStopBackgroundDshEngine
    // immediately invokes controller.stop() instead of deadlocking on dshHarnessInstallPromise!
    ctx.activeLaunchRuntime = {
      harnessInstalled: false,
      standalonePluginPath: baseRelease.standalonePluginPath,
      arkmePluginPath: baseRelease.pluginPath,
      release: baseRelease
    };
    const installAndHangStart = (ctx.installAndStartBackgroundDshEngine as () => Promise<void>)();
    await new Promise(resolve => setTimeout(resolve, 10));
    resolveEnsure({ ...baseRelease, harnessInstalled: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    // Install promise is already cleared while startup is hanging!
    expect(ctx.dshHarnessInstallPromise).toBeNull();
    expect(ctx.dshEngineStartPromise).not.toBeNull();
    await (ctx.cancelAndStopBackgroundDshEngine as (reason: "restart" | "failure") => Promise<void>)("restart");
    await installAndHangStart;
    expect(stopControllerSpy).toHaveBeenCalled();
    expect(ctx.controller).toBeNull();
  });

  it("passes preferredPort, distinguishes idle/busy/unsupported/error busy-status, and enforces strict shutdown barriers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "arkme-standalone-inplace-"));
    let sup: StandaloneCoreSupervisor | undefined;
    try {
      const scriptPath = path.join(dir, "busy-core.mjs");
      writeFileSync(
        scriptPath,
        `
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const token = process.env.ARKME_CORE_CONTROL_TOKEN;
let mode = process.env.TEST_BUSY_MODE ?? "busy";
const shutdownDelayMs = Number(process.env.TEST_SHUTDOWN_DELAY_MS ?? "0");
let shutdownCalls = 0;
const server = createServer(async (req, res) => {
  if (req.url === "/_arkme-core/busy-status" && req.method === "GET") {
    if (req.headers["x-arkme-core-control-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    if (mode === "legacy-404") {
      res.writeHead(404).end();
      return;
    }
    if (mode === "error-500") {
      res.writeHead(500).end("boom");
      return;
    }
    if (mode === "malformed") {
      res.writeHead(200, { "content-type": "application/json" }).end("{not-json");
      return;
    }
    if (mode === "timeout") {
      return;
    }
    if (mode === "idle") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, busy: false, reasons: [] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      ok: true,
      busy: true,
      reasons: ["recording-sync", "realtime-dictation"]
    }));
    return;
  }
  if (req.url === "/_arkme-core/shutdown" && req.method === "POST") {
    if (process.env.TEST_SHUTDOWN_LOG) {
      writeFileSync(process.env.TEST_SHUTDOWN_LOG, "called", "utf8");
    }
    if (req.headers["x-arkme-core-control-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8").trim();
    const parsed = bodyText ? JSON.parse(bodyText) : {};
    if (parsed.onlyIfIdle === true && mode === "busy") {
      res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({
        ok: false,
        busy: true,
        reasons: ["recording-import"]
      }));
      return;
    }
    if (mode === "shutdown-500") {
      res.writeHead(500).end("fail");
      return;
    }
    shutdownCalls += 1;
    res.writeHead(200, { "content-type": "application/json", connection: "close" })
      .end(JSON.stringify({ ok: true, shuttingDown: true }), () => {
        setTimeout(() => {
          server.close(() => process.exit(0));
          server.closeAllConnections?.();
        }, shutdownDelayMs);
      });
    return;
  }
  if (req.url === "/set-mode" && req.method === "POST") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    mode = Buffer.concat(chunks).toString("utf8");
    res.writeHead(200).end("ok");
    return;
  }
  if (req.url === "/env") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      preferredPort: process.env.ARKME_CORE_PREFERRED_PORT ?? null,
      shutdownCalls
    }));
    return;
  }
  res.writeHead(200).end("ok");
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  process.stdout.write("ARKME_STANDALONE_CORE_READY " + JSON.stringify({
    url: "http://127.0.0.1:" + port + "/",
    port,
    pid: process.pid,
    inPlaceRefresh: mode !== "legacy-404"
  }) + "\\n");
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
        "utf8"
      );

      sup = new StandaloneCoreSupervisor({
        execPath: process.execPath,
        entryPath: scriptPath,
        environment: "test",
        dshHome: dir,
        logPath: path.join(dir, "standalone-core.log"),
        preferredPort: 45123,
        inheritedEnv: { ...process.env, TEST_BUSY_MODE: "busy", TEST_SHUTDOWN_DELAY_MS: "120" }
      });
      const info = await sup.start();
      expect(info.supportsInPlaceRefresh).toBe(true);
      const envPayload = await fetch(`${info.origin}/env`).then(r => r.json()) as { preferredPort: string | null };
      expect(envPayload.preferredPort).toBe("45123");

      // Busy response
      await expect(sup.getBusyStatus()).resolves.toEqual({
        status: "busy",
        reasons: ["recording-sync", "realtime-dictation"]
      });
      expect(formatStandaloneCoreBusyReason(["recording-sync", "realtime-dictation"]))
        .toBe("正在进行录音笔同步、实时听写，请完成后再刷新");

      // Atomic conditional shutdown rejects with StandaloneCoreBusyError and keeps Core alive!
      await expect(sup.stop({ onlyIfIdle: true })).rejects.toBeInstanceOf(StandaloneCoreBusyError);
      expect(sup.info?.port).toBe(info.port);

      // Fail-closed on 500, malformed JSON, timeout
      await fetch(`${info.origin}/set-mode`, { method: "POST", body: "error-500" });
      await expect(sup.getBusyStatus()).resolves.toMatchObject({ status: "error", reason: "HTTP 500" });

      await fetch(`${info.origin}/set-mode`, { method: "POST", body: "malformed" });
      await expect(sup.getBusyStatus()).resolves.toMatchObject({ status: "error" });

      await fetch(`${info.origin}/set-mode`, { method: "POST", body: "timeout" });
      await expect(sup.getBusyStatus(80)).resolves.toMatchObject({ status: "error" });

      // Fail-closed on conditional shutdown 500 (must NOT kill Core)
      await fetch(`${info.origin}/set-mode`, { method: "POST", body: "shutdown-500" });
      await expect(sup.stop({ onlyIfIdle: true })).rejects.toThrow("HTTP 500");
      expect(sup.info?.port).toBe(info.port);

      // Switch to idle and verify concurrent stop() calls share one promise and wait for real exit
      await fetch(`${info.origin}/set-mode`, { method: "POST", body: "idle" });
      await expect(sup.getBusyStatus()).resolves.toEqual({ status: "idle" });

      const stopStartedAt = Date.now();
      let secondResolvedAt = 0;
      const stop1 = sup.stop();
      const stop2 = sup.stop().then(() => { secondResolvedAt = Date.now(); });
      await Promise.all([stop1, stop2]);
      expect(secondResolvedAt - stopStartedAt).toBeGreaterThanOrEqual(100);
      expect(sup.info).toBeNull();

      // Older plugin returning 404 reports unsupported (distinct from idle/error),
      // and unconditional stop() skips POST /_arkme-core/shutdown so legacy plugins never proxy control token to DSH.
      const legacyShutdownLog = path.join(dir, "legacy-shutdown-called.txt");
      sup = new StandaloneCoreSupervisor({
        execPath: process.execPath,
        entryPath: scriptPath,
        environment: "test",
        dshHome: dir,
        logPath: path.join(dir, "standalone-core-legacy.log"),
        inheritedEnv: { ...process.env, TEST_BUSY_MODE: "legacy-404", TEST_SHUTDOWN_LOG: legacyShutdownLog }
      });
      const legacyInfo = await sup.start();
      expect(legacyInfo.supportsInPlaceRefresh).toBe(false);
      await expect(sup.getBusyStatus()).resolves.toEqual({ status: "unsupported" });
      await sup.stop();
      expect(existsSync(legacyShutdownLog)).toBe(false);
      sup = undefined;
    } finally {
      await sup?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves safe standalone shell query/hash routes on in-place refresh and falls back on non-shell paths", () => {
    expect(resolveInPlaceRefreshUrl("http://127.0.0.1:4173/?tab=chat#conv-9", "http://127.0.0.1:4173", "http://127.0.0.1:4173"))
      .toBe("http://127.0.0.1:4173/?tab=chat#conv-9");
    expect(resolveInPlaceRefreshUrl("http://127.0.0.1:4173/index.html?view=records#r1", "http://127.0.0.1:4173", "http://127.0.0.1:5200"))
      .toBe("http://127.0.0.1:5200/index.html?view=records#r1");
    expect(resolveInPlaceRefreshUrl("http://127.0.0.1:4173/?arkme-harness-embed=1", "http://127.0.0.1:4173", "http://127.0.0.1:4173"))
      .toBe("http://127.0.0.1:4173/");
    expect(resolveInPlaceRefreshUrl("http://127.0.0.1:4173/arkme-self/harness-frame", "http://127.0.0.1:4173", "http://127.0.0.1:4173"))
      .toBe("http://127.0.0.1:4173/");
    expect(resolveInPlaceRefreshUrl("https://other.example/?tab=1", "http://127.0.0.1:4173", "http://127.0.0.1:4173"))
      .toBe("http://127.0.0.1:4173/");
  });

  it("forces cache-bypassing reload when in-place refresh reuses the same document URL or fragment", () => {
    expect(resolveStandaloneLaunchNavigationMode("http://127.0.0.1:4173/?e2e=inplace#tab-1", "http://127.0.0.1:4173/?e2e=inplace#tab-1"))
      .toBe("reload");
    expect(resolveStandaloneLaunchNavigationMode("http://127.0.0.1:4173/", "http://127.0.0.1:4173/"))
      .toBe("reload");
    expect(resolveStandaloneLaunchNavigationMode("http://127.0.0.1:4173/?e2e=inplace#tab-1", "http://127.0.0.1:4173/?e2e=inplace#tab-2"))
      .toBe("hash-then-reload");
    expect(resolveStandaloneLaunchNavigationMode("http://127.0.0.1:4173/?e2e=inplace#tab-1", "http://127.0.0.1:4173/?e2e=inplace"))
      .toBe("load");
    expect(resolveStandaloneLaunchNavigationMode("http://127.0.0.1:4173/?e2e=inplace#tab-1", "http://127.0.0.1:5200/?e2e=inplace#tab-1"))
      .toBe("load");
    expect(resolveStandaloneLaunchNavigationMode("http://127.0.0.1:4173/?e2e=inplace#tab-1", "http://127.0.0.1:4173/?e2e=inplace#tab-1", true))
      .toBe("load");
  });
});
