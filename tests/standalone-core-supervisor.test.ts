import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { DshAccountScopeStore } from "../src/dsh-account-scope.js";
import { RuntimeDataTransactionStore } from "../src/runtime-data-transaction.js";
import {
  DeferredDshWarmupScheduler,
  DshEngineLaunchCancelledError,
  resolveEffectiveDshLazyMode,
  resolveNativeWindowBackgroundColor,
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
      pid: 999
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
    // F1: pendingLegacy checks previous harness exit BEFORE store.launch renames directories
    const scopeConfig = mainSource.slice(
      mainSource.indexOf("async function configureAccountScopeForRuntime("),
      mainSource.indexOf("async function attestDesktopAccountScope(")
    );
    expect(scopeConfig.indexOf("hasPendingLegacyMigration")).toBeGreaterThan(-1);
    expect(scopeConfig.indexOf("ensurePreviousHarnessExitedOnce")).toBeLessThan(scopeConfig.indexOf("store.launch("));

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
      DshEngineLaunchCancelledError,
      appExitRequested: false,
      uprightShellMode: true,
      dshLazyMode: false,
      dshEngineGeneration: 0,
      dshEngineStartPromise: null,
      dshWarmupScheduler: new DeferredDshWarmupScheduler(),
      standaloneCoreRecoveryTimer: null,
      activeLaunchRuntime: { release: undefined },
      activeAccountScope: { dshHome: "/tmp/dsh-test", settingsPath: "/tmp/settings.json", logPath: "/tmp/dsh.log", runtimeScopeRef: "web:1", owner: { kind: "account", accountRef: "a" } },
      desktopDshEngineState: { upright: true, status: "idle", lazy: false },
      dshBackgroundAuthSession: null,
      controller: null,
      standaloneAuthAbort: null,
      standaloneCoreSupervisor: {
        setDshEngineTarget: vi.fn(async () => true),
        stop: vi.fn(async () => undefined)
      },
      harnessCookieInstaller: { idle: vi.fn(async () => undefined) },
      conversationQuitPrepared: false,
      longArticleWindows: { size: 0 },
      conversationWindows: { prepareToClose: vi.fn(async () => undefined) },
      desktopSessionSelection: { invalidate: vi.fn(), flush: vi.fn(async () => undefined) },
      deferredAccountScopeRelaunch: false,
      holdCandidateNavigation: false,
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
      DshEngineLaunchCancelledError,
      appExitRequested: false,
      uprightShellMode: true,
      dshLazyMode: false,
      dshEngineGeneration: 1,
      dshEngineStartPromise: null,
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
      appExitRequested: false,
      uprightShellMode: true,
      dshLazyMode: false,
      dshEngineGeneration: 1,
      dshEngineStartPromise: null,
      dshWarmupScheduler: new DeferredDshWarmupScheduler(),
      standaloneCoreRecoveryTimer: null,
      standaloneCoreCrashRecovery: new StandaloneCoreCrashRecoveryPolicy(),
      dshProfileRecoveredScope: null,
      activeLaunchRuntime: { release: undefined },
      activeAccountScope: { dshHome: "/tmp/dsh", settingsPath: "/tmp/s.json", logPath: "/tmp/l.log", runtimeScopeRef: "web:1", owner: { kind: "account", accountRef: "a" } },
      desktopDshEngineState: { upright: true, status: "idle", lazy: false },
      dshBackgroundAuthSession: null,
      controller: null,
      standaloneAuthAbort: null,
      standaloneCoreSupervisor: { setDshEngineTarget: vi.fn(async () => true), stop: vi.fn(async () => undefined) },
      harnessCookieInstaller: { idle: vi.fn(async () => undefined) },
      conversationQuitPrepared: false,
      longArticleWindows: { size: 0 },
      conversationWindows: { prepareToClose: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
      desktopSessionSelection: { invalidate: vi.fn(), flush: vi.fn(async () => undefined) },
      accountScopeStore: { launch: vi.fn(async () => ({ dshHome: "/tmp/new", logPath: "/tmp/new.log" })) },
      deferredAccountScopeRelaunch: false,
      holdCandidateNavigation: false,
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
});
