// PARITY_SPEC: docs/feature-parity/runtime-inplace-refresh.md
import { execFile as nodeExecFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { RotatingLog } from "./rotating-log.js";
import { StartupProcessDiagnostics } from "./startup-process-diagnostics.js";

const execFileAsync = promisify(nodeExecFile);
const READY_PREFIX = "ARKME_STANDALONE_CORE_READY ";
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 3_000;
const FORCE_STOP_TIMEOUT_MS = 3_000;

export type DesktopDshEngineStatus =
  | "not-installed"
  | "downloading"
  | "installing"
  | "idle"
  | "starting"
  | "ready"
  | "failed";

export interface DesktopDshEngineState {
  readonly upright: boolean;
  readonly status: DesktopDshEngineStatus;
  readonly lazy: boolean;
  readonly warmupScheduled?: boolean;
  readonly installed?: boolean;
  readonly installPercent?: number;
  readonly installPhase?: "download" | "verify" | "install";
  readonly downloadSizeBytes?: number;
  readonly failureStage?: "install" | "start";
  readonly url?: string;
  readonly error?: string;
  readonly quarantinedPackages?: readonly string[];
}

export const UPRIGHT_DSH_WARMUP_DELAY_MS = 2_200;
const DEFAULT_CORE_CRASH_WINDOW_MS = 60_000;
const DEFAULT_CORE_CRASH_BACKOFFS_MS = [300, 1_000, 2_500] as const;

export class DshEngineLaunchCancelledError extends Error {
  constructor(message = "Background DSH engine launch was superseded") {
    super(message);
    this.name = "DshEngineLaunchCancelledError";
  }
}

export function resolveNativeWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#15171b" : "#ffffff";
}

export function resolveEffectiveDshLazyMode(
  envValue: string | undefined,
  persistedLazy: boolean
): boolean {
  if (envValue === "1") return true;
  if (envValue === "0") return false;
  return persistedLazy;
}

export type StandaloneCoreCrashDecision =
  | { readonly allow: true; readonly attempt: number; readonly delayMs: number }
  | { readonly allow: false; readonly recentCount: number };

/**
 * Bounded automatic crash-recovery budget for the standalone core process.
 * Allows short-backoff restarts on transient crashes without spinning forever.
 */
export class StandaloneCoreCrashRecoveryPolicy {
  private readonly crashTimestamps: number[] = [];

  constructor(
    private readonly maxRestartsInWindow = DEFAULT_CORE_CRASH_BACKOFFS_MS.length,
    private readonly windowMs = DEFAULT_CORE_CRASH_WINDOW_MS,
    private readonly backoffsMs: readonly number[] = DEFAULT_CORE_CRASH_BACKOFFS_MS
  ) {}

  recordCrash(nowMs = Date.now()): StandaloneCoreCrashDecision {
    const cutoff = nowMs - this.windowMs;
    while (this.crashTimestamps.length > 0 && this.crashTimestamps[0]! < cutoff) {
      this.crashTimestamps.shift();
    }
    this.crashTimestamps.push(nowMs);
    const count = this.crashTimestamps.length;
    if (count > this.maxRestartsInWindow) {
      return { allow: false, recentCount: count };
    }
    const delayMs = this.backoffsMs[Math.min(count - 1, this.backoffsMs.length - 1)] ?? 1_000;
    return { allow: true, attempt: count, delayMs };
  }

  reset(): void {
    this.crashTimestamps.length = 0;
  }
}

/**
 * Defers background DSH warm-up until after the standalone shell paints,
 * while letting on-demand user requests cancel the timer and boot immediately.
 */
export class DeferredDshWarmupScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;

  schedule(delayMs: number, onTrigger: () => void): void {
    this.cancel();
    const safeDelay = Math.max(0, Math.trunc(delayMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      onTrigger();
    }, safeDelay);
  }

  cancel(): boolean {
    if (this.timer === null) return false;
    clearTimeout(this.timer);
    this.timer = null;
    return true;
  }

  isScheduled(): boolean {
    return this.timer !== null;
  }
}

export interface StandaloneCoreReadyInfo {
  readonly url: string;
  readonly origin: string;
  readonly port: number;
  readonly pid: number;
  readonly controlToken: string;
  readonly supportsInPlaceRefresh: boolean;
}

export type StandaloneCoreBusyReason =
  | "recording-sync"
  | "recording-import"
  | "realtime-dictation"
  | "active-request";

export class StandaloneCoreBusyError extends Error {
  constructor(readonly reasons: readonly StandaloneCoreBusyReason[]) {
    super(formatStandaloneCoreBusyReason(reasons));
    this.name = "StandaloneCoreBusyError";
  }
}

export type StandaloneCoreBusyStatus =
  | { readonly status: "idle" }
  | { readonly status: "busy"; readonly reasons: readonly StandaloneCoreBusyReason[] }
  | { readonly status: "unsupported" }
  | { readonly status: "error"; readonly reason: string };

const VALID_BUSY_REASONS = new Set<StandaloneCoreBusyReason>([
  "recording-sync",
  "recording-import",
  "realtime-dictation",
  "active-request"
]);

export function formatStandaloneCoreBusyReason(reasons: readonly StandaloneCoreBusyReason[]): string {
  const labels: string[] = [];
  for (const reason of reasons) {
    if (reason === "recording-sync") labels.push("录音笔同步");
    else if (reason === "recording-import") labels.push("录音上传");
    else if (reason === "realtime-dictation") labels.push("实时听写");
    else if (reason === "active-request") labels.push("本地请求处理");
  }
  if (labels.length === 0) return "当前有进行中的本地任务，请完成后再刷新";
  return `正在进行${labels.join("、")}，请完成后再刷新`;
}

/**
 * Preserves query/hash route state on the standalone shell document across an
 * in-place refresh while guaranteeing we never navigate to a non-shell path.
 */
export function resolveInPlaceRefreshUrl(
  currentUrl: string,
  currentOrigin: string | null,
  nextOrigin: string
): string {
  const fallback = `${nextOrigin.replace(/\/+$/, "")}/`;
  if (!currentUrl || currentOrigin === null) return fallback;
  try {
    const parsed = new URL(currentUrl);
    if (parsed.origin !== currentOrigin) return fallback;
    if (
      (parsed.pathname === "/" || parsed.pathname === "/index.html")
      && parsed.searchParams.get("arkme-harness-embed") !== "1"
    ) {
      return `${nextOrigin.replace(/\/+$/, "")}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export type StandaloneLaunchNavigationMode = "load" | "reload" | "hash-then-reload";

/**
 * Determines how Electron should navigate `mainWindow` to `targetUrl` after
 * launching a fresh Standalone Core. Chromium treats `loadURL()` to the exact
 * same document URL (especially with a `#hash`) as a same-document fragment
 * no-op and never reloads the updated `standalone-shell.js` bundle; using
 * `reloadIgnoringCache()` guarantees a full document fetch from the new Core.
 */
export function resolveStandaloneLaunchNavigationMode(
  currentUrl: string,
  targetUrl: string,
  rendererCrashed = false
): StandaloneLaunchNavigationMode {
  if (rendererCrashed) return "load";
  try {
    const curr = new URL(currentUrl);
    const next = new URL(targetUrl);
    if (curr.origin !== next.origin || curr.pathname !== next.pathname || curr.search !== next.search) {
      return "load";
    }
    if (curr.hash === next.hash) {
      return "reload";
    }
    return next.hash !== "" ? "hash-then-reload" : "load";
  } catch {
    return "load";
  }
}

export interface StandaloneCoreSupervisorConfig {
  readonly execPath: string;
  readonly entryPath: string;
  readonly environment: "prod" | "test";
  readonly dshHome: string;
  readonly logPath: string;
  /** Optional loopback port to reuse across in-place refreshes (falls back to ephemeral port if busy). */
  readonly preferredPort?: number;
  readonly inheritedEnv?: NodeJS.ProcessEnv;
  readonly directoryPickerBridge?: { readonly url: string; readonly token: string };
  readonly desktopCapabilityBridge?: {
    readonly url: string;
    readonly token: string;
    activateSession(sessionId: string): void;
    deactivateSession(sessionId: string): void;
  };
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly forceStopTimeoutMs?: number;
  readonly onExit?: (details: { code: number | null; signal: NodeJS.Signals | null }) => void;
}

export function standaloneCoreAssetPaths(arkmePluginPath: string): {
  readonly coreEntryPath: string;
  readonly shellBundlePath: string;
} {
  return {
    coreEntryPath: path.join(arkmePluginPath, "lib", "standalone-core.js"),
    shellBundlePath: path.join(arkmePluginPath, "lib", "standalone-shell.js")
  };
}

export function hasStandaloneCoreBundle(arkmePluginPath: string): boolean {
  const { coreEntryPath, shellBundlePath } = standaloneCoreAssetPaths(arkmePluginPath);
  return existsSync(coreEntryPath) && existsSync(shellBundlePath);
}

export function parseStandaloneCoreReadyLine(
  line: string
): { url: string; port: number; pid: number; supportsInPlaceRefresh: boolean } | undefined {
  if (!line.startsWith(READY_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(line.slice(READY_PREFIX.length)) as {
      url?: unknown;
      port?: unknown;
      pid?: unknown;
      inPlaceRefresh?: unknown;
    };
    if (
      typeof parsed.url !== "string"
      || typeof parsed.port !== "number"
      || !Number.isSafeInteger(parsed.port)
      || parsed.port <= 0
      || typeof parsed.pid !== "number"
    ) {
      return undefined;
    }
    return {
      url: parsed.url,
      port: parsed.port,
      pid: parsed.pid,
      supportsInPlaceRefresh: parsed.inPlaceRefresh === true
    };
  } catch {
    return undefined;
  }
}

/**
 * Supervises the lightweight, DSH-free Arkme Standalone Core child process.
 * Runs on plain Electron-as-Node (no `--expose-internals`, no Cordis boot graph)
 * so the main Arkme Desktop shell renders immediately regardless of DSH plugin state.
 */
export class StandaloneCoreSupervisor {
  private child: ChildProcess | null = null;
  private log: RotatingLog | null = null;
  private readyInfo: StandaloneCoreReadyInfo | null = null;
  private desktopBridgeSessionId: string | undefined;
  private stopping = false;
  private startCancelled = false;
  private stopPromise: Promise<void> | null = null;
  private conditionalStopPromise: Promise<void> | null = null;

  constructor(private readonly config: StandaloneCoreSupervisorConfig) {}

  get info(): StandaloneCoreReadyInfo | null {
    return this.readyInfo;
  }

  get hasUnexitedChild(): boolean {
    return this.child !== null && !hasChildExited(this.child);
  }

  async start(): Promise<StandaloneCoreReadyInfo> {
    if (this.readyInfo !== null) return this.readyInfo;
    if (this.startCancelled) throw new Error("Arkme standalone core start cancelled");
    await mkdir(path.dirname(this.config.logPath), { recursive: true });
    if (this.stopping || this.startCancelled) throw new Error("Arkme standalone core start cancelled");
    const log = new RotatingLog(this.config.logPath);
    this.log = log;

    const controlToken = randomBytes(24).toString("base64url");
    const bridgeSessionId = this.config.desktopCapabilityBridge === undefined
      ? undefined
      : randomUUID();
    if (bridgeSessionId !== undefined) {
      this.config.desktopCapabilityBridge?.activateSession(bridgeSessionId);
      this.desktopBridgeSessionId = bridgeSessionId;
    }

    const preferredPort = this.config.preferredPort;
    const validPreferredPort = preferredPort !== undefined
      && Number.isSafeInteger(preferredPort)
      && preferredPort > 0
      && preferredPort <= 65_535
      ? preferredPort
      : undefined;

    const env: NodeJS.ProcessEnv = {
      ...(this.config.inheritedEnv ?? process.env),
      ELECTRON_RUN_AS_NODE: "1",
      DSH_HOME: this.config.dshHome,
      ARKME_CORE_ENV: this.config.environment,
      ARKME_CORE_CONTROL_TOKEN: controlToken,
      ...(validPreferredPort === undefined ? {} : { ARKME_CORE_PREFERRED_PORT: String(validPreferredPort) }),
      ...(this.config.directoryPickerBridge === undefined ? {} : {
        ARKME_DIRECTORY_PICKER_BRIDGE_URL: this.config.directoryPickerBridge.url,
        ARKME_DIRECTORY_PICKER_BRIDGE_TOKEN: this.config.directoryPickerBridge.token
      }),
      ...(this.config.desktopCapabilityBridge === undefined || bridgeSessionId === undefined ? {} : {
        ARKME_DESKTOP_BRIDGE_URL: this.config.desktopCapabilityBridge.url,
        ARKME_DESKTOP_BRIDGE_TOKEN: this.config.desktopCapabilityBridge.token,
        ARKME_DESKTOP_BRIDGE_SESSION_ID: bridgeSessionId
      })
    };

    const diagnostic = new StartupProcessDiagnostics();
    let spawned = false;
    const child = spawn(this.config.execPath, [this.config.entryPath], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.child = child;
    child.once("spawn", () => { spawned = true; });

    const timeoutMs = this.config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const stderrTail: string[] = [];

    return await new Promise<StandaloneCoreReadyInfo>((resolve, reject) => {
      let settled = false;
      let stdoutBuffer = "";

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.deactivateBridge();
        const line = `[standalone-startup] ${JSON.stringify({schema: 1, ...diagnostic.snapshot(), spawned, timeoutMs, exitCode: child.exitCode, signalCode: child.signalCode})}`;
        error.stack = `${line}\n${error.stack ?? error.message}`;
        if (!log.destroyed) log.write(`${line}\n`);
        reject(error);
      };

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        const detail = stderrTail.join("").trim();
        finishReject(new Error(
          detail
            ? `Arkme standalone core startup timed out after ${String(timeoutMs)}ms: ${detail.slice(-800)}`
            : `Arkme standalone core startup timed out after ${String(timeoutMs)}ms`
        ));
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        diagnostic.output("stdout", chunk);
        const text = chunk.toString("utf8");
        if (!log.destroyed) log.write(text);
        if (settled) return;
        stdoutBuffer += text;
        let newline = stdoutBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          const parsed = parseStandaloneCoreReadyLine(line);
          if (parsed !== undefined) {
            settled = true;
            clearTimeout(timer);
            const info: StandaloneCoreReadyInfo = {
              url: parsed.url,
              origin: new URL(parsed.url).origin,
              port: parsed.port,
              pid: parsed.pid,
              controlToken,
              supportsInPlaceRefresh: parsed.supportsInPlaceRefresh
            };
            this.readyInfo = info;
            resolve(info);
            return;
          }
          newline = stdoutBuffer.indexOf("\n");
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        diagnostic.output("stderr", chunk);
        const text = chunk.toString("utf8");
        if (!log.destroyed) log.write(text);
        if (stderrTail.length < 32) stderrTail.push(text);
      });

      child.once("error", error => {
        finishReject(error);
      });

      child.once("exit", (code, signal) => {
        const wasStopping = this.stopping;
        this.child = null;
        this.readyInfo = null;
        this.deactivateBridge();
        if (!settled) {
          const detail = stderrTail.join("").trim();
          finishReject(new Error(
            `Arkme standalone core exited before ready (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail.slice(-800)}` : ""}`
          ));
          return;
        }
        if (!wasStopping) {
          this.config.onExit?.({ code, signal });
        }
      });
    });
  }

  async setDshEngineTarget(
    origin: string | null,
    cookieHeader?: string,
    harnessNodeModules?: string
  ): Promise<boolean> {
    const info = this.readyInfo;
    if (info === null) return false;
    try {
      const response = await fetch(`${info.origin}/_arkme-core/engine-target`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-arkme-core-control-token": info.controlToken
        },
        body: JSON.stringify({
          origin,
          ...(cookieHeader ? { cookieHeader } : {}),
          ...(harnessNodeModules ? { harnessNodeModules } : {})
        })
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async getBusyStatus(timeoutMs = 1_500): Promise<StandaloneCoreBusyStatus> {
    const info = this.readyInfo;
    if (info === null) return { status: "error", reason: "Standalone core is not running" };
    try {
      const response = await fetch(`${info.origin}/_arkme-core/busy-status`, {
        method: "GET",
        headers: {
          "x-arkme-core-control-token": info.controlToken
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status === 404) {
        return { status: "unsupported" };
      }
      if (!response.ok) {
        return { status: "error", reason: `HTTP ${String(response.status)}` };
      }
      const payload = await response.json() as { ok?: unknown; busy?: unknown; reasons?: unknown } | null;
      if (
        payload === null
        || typeof payload !== "object"
        || payload.ok !== true
        || typeof payload.busy !== "boolean"
        || !Array.isArray(payload.reasons)
      ) {
        return { status: "error", reason: "Malformed busy-status payload" };
      }
      const reasons = payload.reasons.filter((item): item is StandaloneCoreBusyReason => (
        typeof item === "string" && VALID_BUSY_REASONS.has(item as StandaloneCoreBusyReason)
      ));
      if (payload.busy || reasons.length > 0) {
        return { status: "busy", reasons };
      }
      return { status: "idle" };
    } catch (error) {
      return {
        status: "error",
        reason: error instanceof Error ? error.message : String(error)
      };
    }
  }

  forceKillNow(): void {
    const child = this.child;
    this.stopping = true;
    this.startCancelled = true;
    this.deactivateBridge();
    if (child === null || hasChildExited(child)) return;
    if (process.platform === "win32" && child.pid !== undefined) {
      try {
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          detached: true,
          stdio: "ignore"
        });
        killer.on("error", () => undefined);
        killer.unref();
      } catch {}
    }
    try { child.kill("SIGKILL"); } catch {}
    if (this.readyInfo !== null) this.readyInfo = null;
  }

  stop(options?: { onlyIfIdle?: boolean }): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise;
    if (options?.onlyIfIdle === true) {
      if (this.conditionalStopPromise !== null) return this.conditionalStopPromise;
      const task = this.performStop(true).finally(() => {
        if (this.conditionalStopPromise === task) this.conditionalStopPromise = null;
      });
      this.conditionalStopPromise = task;
      return task;
    }
    this.stopping = true;
    this.startCancelled = true;
    this.deactivateBridge();
    const pendingConditional = this.conditionalStopPromise;
    const task = (async () => {
      if (pendingConditional !== null) {
        await pendingConditional.catch(() => undefined);
      }
      await this.performStop(false);
    })().finally(() => {
      if (this.stopPromise === task) this.stopPromise = null;
    });
    this.stopPromise = task;
    return task;
  }

  private async performStop(onlyIfIdle: boolean): Promise<void> {
    const child = this.child;
    const info = this.readyInfo;

    const stopTimeoutMs = this.config.stopTimeoutMs ?? STOP_TIMEOUT_MS;
    const forceStopTimeoutMs = this.config.forceStopTimeoutMs ?? FORCE_STOP_TIMEOUT_MS;

    if (child !== null && !hasChildExited(child)) {
      let httpShutdownAccepted = false;
      if (onlyIfIdle) {
        if (info === null) {
          throw new Error("Standalone core is not ready for conditional shutdown");
        }
        let response: Response;
        try {
          response = await fetch(`${info.origin}/_arkme-core/shutdown`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-arkme-core-control-token": info.controlToken
            },
            body: JSON.stringify({ onlyIfIdle: true }),
            signal: AbortSignal.timeout(Math.min(1_500, Math.max(50, stopTimeoutMs)))
          });
        } catch (error) {
          if (!hasChildExited(child)) {
            throw error instanceof Error ? error : new Error(String(error));
          }
          response = new Response(null, { status: 200 });
        }
        if (response.status === 409) {
          const payload = await response.json().catch(() => null) as { reasons?: unknown } | null;
          const reasons = Array.isArray(payload?.reasons)
            ? payload.reasons.filter((item): item is StandaloneCoreBusyReason => (
              typeof item === "string" && VALID_BUSY_REASONS.has(item as StandaloneCoreBusyReason)
            ))
            : [];
          throw new StandaloneCoreBusyError(reasons);
        }
        if (!response.ok && !hasChildExited(child)) {
          throw new Error(`Standalone core conditional shutdown rejected with HTTP ${String(response.status)}`);
        }
        if (response.ok && !hasChildExited(child)) {
          const payload = await response.json().catch(() => null) as { ok?: unknown; shuttingDown?: unknown } | null;
          if (payload?.ok !== true || payload?.shuttingDown !== true) {
            throw new Error("Standalone core conditional shutdown returned unexpected acknowledgement");
          }
        }
        httpShutdownAccepted = true;
        this.stopping = true;
        this.deactivateBridge();
      } else {
        this.stopping = true;
        this.deactivateBridge();
        if (info !== null && info.supportsInPlaceRefresh) {
          try {
            const response = await fetch(`${info.origin}/_arkme-core/shutdown`, {
              method: "POST",
              headers: {
                "x-arkme-core-control-token": info.controlToken
              },
              signal: AbortSignal.timeout(Math.min(1_500, Math.max(50, stopTimeoutMs)))
            });
            if (response.ok) {
              const payload = await response.json().catch(() => null) as { ok?: unknown; shuttingDown?: unknown } | null;
              httpShutdownAccepted = payload?.ok === true && payload?.shuttingDown === true;
            }
          } catch {
            httpShutdownAccepted = false;
          }
        }
      }

      if (!httpShutdownAccepted && !hasChildExited(child) && process.platform !== "win32") {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }

      let exited = await waitForChildExit(
        child,
        httpShutdownAccepted || process.platform !== "win32" ? stopTimeoutMs : 50
      );

      if (!exited && !hasChildExited(child)) {
        if (process.platform === "win32" && child.pid !== undefined) {
          await execFileAsync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]).catch(() => undefined);
        }
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        exited = await waitForChildExit(child, forceStopTimeoutMs);
        if (!exited && !hasChildExited(child)) {
          // Process was force-killed and is no longer healthy/ready, while child handle
          // stays intact so callers can retry stop() and refuse concurrent fallback boot.
          if (this.readyInfo === info) this.readyInfo = null;
          throw new Error(`Arkme standalone core process ${String(child.pid ?? "unknown")} did not exit after force stop`);
        }
      }
    } else {
      this.stopping = true;
      this.deactivateBridge();
    }

    if (this.child === child) this.child = null;
    if (this.readyInfo === info) this.readyInfo = null;

    const log = this.log;
    this.log = null;
    if (log !== null && !log.destroyed) {
      await new Promise<void>(resolve => {
        log.end(() => { resolve(); });
      });
    }
  }

  private deactivateBridge(): void {
    const sessionId = this.desktopBridgeSessionId;
    if (sessionId === undefined) return;
    this.desktopBridgeSessionId = undefined;
    this.config.desktopCapabilityBridge?.deactivateSession(sessionId);
  }
}

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasChildExited(child)) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(exited);
    };
    const onExit = () => { finish(true); };
    const timer = setTimeout(() => { finish(hasChildExited(child)); }, Math.max(1, timeoutMs));
    child.once("exit", onExit);
  });
}
