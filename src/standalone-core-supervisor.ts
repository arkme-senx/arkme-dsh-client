import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { RotatingLog } from "./rotating-log.js";

import { StartupProcessDiagnostics } from "./startup-process-diagnostics.js";

const READY_PREFIX = "ARKME_STANDALONE_CORE_READY ";
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 3_000;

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
}

export interface StandaloneCoreSupervisorConfig {
  readonly execPath: string;
  readonly entryPath: string;
  readonly environment: "prod" | "test";
  readonly dshHome: string;
  readonly logPath: string;
  readonly inheritedEnv?: NodeJS.ProcessEnv;
  readonly directoryPickerBridge?: { readonly url: string; readonly token: string };
  readonly desktopCapabilityBridge?: {
    readonly url: string;
    readonly token: string;
    activateSession(sessionId: string): void;
    deactivateSession(sessionId: string): void;
  };
  readonly startupTimeoutMs?: number;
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
): { url: string; port: number; pid: number } | undefined {
  if (!line.startsWith(READY_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(line.slice(READY_PREFIX.length)) as {
      url?: unknown;
      port?: unknown;
      pid?: unknown;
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
    return { url: parsed.url, port: parsed.port, pid: parsed.pid };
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

  constructor(private readonly config: StandaloneCoreSupervisorConfig) {}

  get info(): StandaloneCoreReadyInfo | null {
    return this.readyInfo;
  }

  async start(): Promise<StandaloneCoreReadyInfo> {
    if (this.readyInfo !== null) return this.readyInfo;
    this.stopping = false;
    await mkdir(path.dirname(this.config.logPath), { recursive: true });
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

    const env: NodeJS.ProcessEnv = {
      ...(this.config.inheritedEnv ?? process.env),
      ELECTRON_RUN_AS_NODE: "1",
      DSH_HOME: this.config.dshHome,
      ARKME_CORE_ENV: this.config.environment,
      ARKME_CORE_CONTROL_TOKEN: controlToken,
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
              controlToken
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

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    this.readyInfo = null;
    this.deactivateBridge();

    if (child !== null && child.exitCode === null && !child.killed) {
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(forceKill);
          resolve();
        };
        const forceKill = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          finish();
        }, STOP_TIMEOUT_MS);
        child.once("exit", finish);
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
      });
    }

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
