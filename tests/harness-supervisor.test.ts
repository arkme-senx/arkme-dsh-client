import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";
import {
  buildProcessTerminationPlan,
  HarnessProcessSupervisor,
  type HarnessState,
  type ManagedChild
} from "../src/harness-supervisor.js";
import * as supervisorModule from "../src/harness-supervisor.js";
import {
  activateOptionalExtensionRecovery,
  prepareOptionalExtensionRecovery
} from "../src/optional-extension-recovery.js";

const bundledEnvironment = supervisorModule as typeof supervisorModule & {
  withBundledPackageManagerEnvironment(
    environment: NodeJS.ProcessEnv,
    packageManagerBinPath: string,
    nodeExecPath: string,
    packageManagerCliPath: string,
    delimiter?: string
  ): NodeJS.ProcessEnv;
};

class FakeChild extends EventEmitter implements ManagedChild {
  readonly pid = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

async function createHarness(overrides: {
  startupTimeoutMs?: number;
  coreDependencyPolicy?: {modulePath: string};
  dshBinPath?: string;
  realAuthentication?: boolean;
  noLaunchUrl?: boolean;
  validateRecoveredPage?: (session: import("../src/harness-auth-session.js").HarnessAuthSession) => Promise<void>;
  onAuthenticated?: (session: import("../src/harness-auth-session.js").HarnessAuthSession) => Promise<void>;
  health?: (context: { spawnCount: number; children: FakeChild[] }) => Promise<boolean>;
  apiReady?: () => Promise<boolean>;
  port?: number;
  useRealApiReadiness?: boolean;
  useRealWorkspaceRegistration?: boolean;
  registerWorkspace?: (url: string, workspacePath: string, signal: AbortSignal) => Promise<void>;
  waitForExit?: () => Promise<boolean>;
  signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  closeLog?: () => Promise<void>;
  managedRestartPlanExists?: () => Promise<boolean>;
  runManagedRestartHelper?: (input: {
    mode: "finalize" | "rollback";
    planPath: string;
    healthUrl?: string;
    signal: AbortSignal;
  }) => Promise<void>;
  optionalExtensionRecovery?: { environment: "prod" | "test"; runtimeReleaseId?: string };
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "jotmo-harness-supervisor-"));
  const dshHome = path.join(root, "dsh");
  const child = new FakeChild();
  const children = [child];
  const states: HarnessState[] = [];
  const signals: NodeJS.Signals[] = [];
  const activateDesktopSession = vi.fn();
  const deactivateDesktopSession = vi.fn();
  let spawnIndex = 0;
  const spawn = vi.fn((_command: string, _args: string[], _options: SpawnOptions) => {
    const spawned = children[spawnIndex] ?? new FakeChild();
    if (children[spawnIndex] === undefined) children.push(spawned);
    spawnIndex += 1;
    if (!overrides.noLaunchUrl) queueMicrotask(() => spawned.stdout.write(`dsh web: http://127.0.0.1:${overrides.port ?? 41234}/?token=test-launch-token\n`));
    return spawned;
  });
  let now = 0;
  const sleep = overrides.sleep ?? (async (milliseconds: number) => {
    now += milliseconds;
  });

  const supervisor = new HarnessProcessSupervisor(
    {
      ...(overrides.startupTimeoutMs === undefined ? {} : {startupTimeoutMs: overrides.startupTimeoutMs}),
      ...(overrides.validateRecoveredPage && {validateRecoveredPage: overrides.validateRecoveredPage}),
      ...(overrides.onAuthenticated === undefined ? {} : {onAuthenticated: overrides.onAuthenticated}),
      ...(overrides.coreDependencyPolicy === undefined ? {} : {coreDependencyPolicy: overrides.coreDependencyPolicy}),
      execPath: "/Applications/arkme.app/Contents/MacOS/arkme",
      dshBinPath: overrides.dshBinPath ?? "/runtime/@deepseek-ai/dsh/lib/bin.js",
      dshHome,
      logPath: path.join(root, "logs", "harness.log"),
      packageManagerBinPath: "/runtime/node_modules/.bin",
      packageManagerCliPath: "/runtime/node_modules/pnpm/bin/pnpm.cjs",
      inheritedEnv: { PATH: "/usr/bin" },
      managedRestart: {
        helperPath: "/arkme-plugin/lib/extension-profile-restart-helper.js",
        planPath: path.join(dshHome, "arkme-self", "desktop-managed-extension-restart.json"),
        releaseId: "electron-runtime-v1-0123456789abcdef0123456789abcdef"
      },
      ...(overrides.optionalExtensionRecovery === undefined ? {} : {
        optionalExtensionRecovery: {
          dshHome,
          ...overrides.optionalExtensionRecovery
        }
      }),
      directoryPickerBridge: { url: "http://127.0.0.1:41235/choose-directory", token: "test-token" },
      desktopCapabilityBridge: {
        url: "http://127.0.0.1:41236/v1/actions",
        token: "desktop-bridge-token",
        activateSession: activateDesktopSession,
        deactivateSession: deactivateDesktopSession
      }
    },
    {
      ...(overrides.realAuthentication ? {} : { authenticate: async (_launchUrl: string, url: string, signal: AbortSignal) => ({ url, signal, cookie: {name: "dsh-auth-test", value: "v1.body.sig", path: "/" as const, httpOnly: true as const, sameSite: "strict" as const} }) }),
      allocatePort: async () => overrides.port ?? 41234,
      spawn,
      checkHealth: overrides.health === undefined
        ? async () => true
        : async () => await overrides.health!({ spawnCount: spawnIndex, children }),
      ...(overrides.useRealApiReadiness ? {} : {
        checkApiReady: overrides.apiReady ?? (async () => true)
      }),
      sleep,
      now: () => now,
      signalProcessGroup: overrides.signalProcessGroup ?? (async (_pid, signal) => {
        signals.push(signal);
      }),
      waitForExit: overrides.waitForExit ?? (async () => true),
      ...(overrides.useRealWorkspaceRegistration ? {} : {
        registerWorkspace: overrides.registerWorkspace ?? (async () => undefined)
      }),
      ...(overrides.closeLog === undefined ? {} : { closeLog: overrides.closeLog }),
      ...(overrides.managedRestartPlanExists === undefined
        ? {}
        : { managedRestartPlanExists: overrides.managedRestartPlanExists }),
      ...(overrides.runManagedRestartHelper === undefined
        ? {}
        : { runManagedRestartHelper: overrides.runManagedRestartHelper }),
      resolveDshSpawnEnvironment: async (baseEnv) => ({ ...baseEnv })
    }
  );
  supervisor.onState((state) => states.push(state));

  return {
    activateDesktopSession,
    child,
    children,
    deactivateDesktopSession,
    dshHome,
    root,
    signals,
    spawn,
    states,
    supervisor
  };
}

async function writeBrokenOptionalExtensionProfile(dshHome: string): Promise<{
  profilePath: string;
  sourcePath: string;
  originalText: string;
}> {
  const profileDirectory = path.join(dshHome, "profiles", "web");
  const sourcePath = path.join(dshHome, "development", "dsh-arkme-peer-portrait");
  await Promise.all([
    mkdir(profileDirectory, { recursive: true }),
    mkdir(sourcePath, { recursive: true })
  ]);
  const originalText = `${JSON.stringify({
    name: "dsh-profile-web",
    private: true,
    dependencies: {
      "@deepseek-ai/dsh-base": "0.1.1-rc.2",
      "@senguoyun/dsh-arkme": "link:/runtime/dsh-arkme",
      "@senguoyun/dsh-arkme-peer-portrait": `link:${sourcePath}`
    },
    dsh: {
      profile: {
        bundles: [
          "@deepseek-ai/dsh-base",
          "@senguoyun/dsh-arkme",
          "@senguoyun/dsh-arkme-peer-portrait"
        ]
      }
    }
  }, undefined, 2)}\n`;
  const profilePath = path.join(profileDirectory, "package.json");
  await writeFile(profilePath, originalText);
  return { profilePath, sourcePath, originalText };
}

describe("HarnessProcessSupervisor", () => {
  test("replaces the Windows Path key without leaving a competing PATH value", () => {
    expect(bundledEnvironment.withBundledPackageManagerEnvironment?.(
      { Path: "C:\\Windows", PATH: "C:\\stale" },
      "C:\\arkme\\runtime-bin",
      "C:\\arkme\\arkme.exe",
      "C:\\arkme\\resources\\pnpm\\bin\\pnpm.cjs",
      ";"
    )).toEqual({
      Path: "C:\\arkme\\runtime-bin;C:\\Windows",
      ARKME_NODE_EXEC_PATH: "C:\\arkme\\arkme.exe",
      ARKME_PNPM_CLI_PATH: "C:\\arkme\\resources\\pnpm\\bin\\pnpm.cjs",
      ELECTRON_RUN_AS_NODE: "1"
    });
  });

  test("uses taskkill for a Windows process tree", () => {
    expect(buildProcessTerminationPlan(4242, "SIGTERM", "win32")).toEqual({
      kind: "taskkill",
      args: ["/PID", "4242", "/T"]
    });
    expect(buildProcessTerminationPlan(4242, "SIGKILL", "win32")).toEqual({
      kind: "taskkill",
      args: ["/PID", "4242", "/T", "/F"]
    });
  });

  test("starts dsh web without opening an external browser and reports readiness", async () => {
    const {
      activateDesktopSession,
      dshHome,
      root,
      spawn,
      states,
      supervisor
    } = await createHarness();

    await supervisor.start("/Users/test/project");

    expect(spawn).toHaveBeenCalledWith(
      "/Applications/arkme.app/Contents/MacOS/arkme",
      [
        "--expose-internals",
        "/runtime/@deepseek-ai/dsh/lib/bin.js",
        "web",
        "--no-open",
        "--host",
        "127.0.0.1",
        "--port",
        "41234"
      ],
      expect.objectContaining({
        cwd: "/Users/test/project",
        detached: true,
        env: expect.objectContaining({
          DSH_HOME: dshHome,
          ELECTRON_RUN_AS_NODE: "1",
          ARKME_DIRECTORY_PICKER_BRIDGE_URL: "http://127.0.0.1:41235/choose-directory",
          ARKME_DIRECTORY_PICKER_BRIDGE_TOKEN: "test-token",
          ARKME_DESKTOP_BRIDGE_URL: "http://127.0.0.1:41236/v1/actions",
          ARKME_DESKTOP_BRIDGE_TOKEN: "desktop-bridge-token",
          ARKME_DESKTOP_BRIDGE_SESSION_ID: expect.any(String),
          ARKME_NODE_EXEC_PATH: "/Applications/arkme.app/Contents/MacOS/arkme",
          ARKME_PNPM_CLI_PATH: "/runtime/node_modules/pnpm/bin/pnpm.cjs",
          ARKME_DESKTOP_MANAGED_RESTART: "1",
          ARKME_DESKTOP_MANAGED_RESTART_PLAN_PATH: path.join(
            dshHome,
            "arkme-self",
            "desktop-managed-extension-restart.json"
          ),
          ARKME_HARNESS_LOG_PATH: path.join(root, "logs", "harness.log"),
          DSH_PROFILE_FIRST_BUNDLES: "@senguoyun/dsh-arkme",
          DSH_INSTALLED_MODULE_BASE_PATH: "/runtime/@deepseek-ai/dsh/lib/bin.js",
          PATH: process.platform === "win32"
            ? `/runtime/node_modules/.bin${path.delimiter}/usr/bin`
            : `/usr/bin${path.delimiter}/runtime/node_modules/.bin`
        })
      })
    );
    const spawnedEnvironment = spawn.mock.calls[0]?.[2].env as NodeJS.ProcessEnv;
    expect(activateDesktopSession).toHaveBeenCalledWith(spawnedEnvironment.ARKME_DESKTOP_BRIDGE_SESSION_ID);
    expect(states).toEqual([
      { kind: "starting", workspacePath: "/Users/test/project" },
      {
        kind: "ready",
        workspacePath: "/Users/test/project",
        url: "http://127.0.0.1:41234/"
      }
    ]);
  });

  test("invalidates the exact desktop bridge lease when Harness stops", async () => {
    const {
      activateDesktopSession,
      deactivateDesktopSession,
      spawn,
      supervisor
    } = await createHarness();
    await supervisor.start("/Users/test/project");
    const sessionId = (spawn.mock.calls[0]?.[2].env as NodeJS.ProcessEnv).ARKME_DESKTOP_BRIDGE_SESSION_ID;

    await supervisor.stop("quit");

    expect(activateDesktopSession).toHaveBeenCalledWith(sessionId);
    expect(deactivateDesktopSession).toHaveBeenCalledWith(sessionId);
  });

  test("keeps the same revoked child available for a second stop when signaling fails", async () => {
    let harness!: Awaited<ReturnType<typeof createHarness>>;
    let signalAttempts = 0;
    const closeLog = vi.fn(async () => undefined);
    harness = await createHarness({
      closeLog,
      signalProcessGroup: async () => {
        signalAttempts += 1;
        expect(harness.deactivateDesktopSession).toHaveBeenCalledOnce();
        if (signalAttempts === 1) throw new Error("signal failed");
      }
    });
    await harness.supervisor.start("/Users/test/project");
    const sessionId = (harness.spawn.mock.calls[0]?.[2].env as NodeJS.ProcessEnv)
      .ARKME_DESKTOP_BRIDGE_SESSION_ID;

    await expect(harness.supervisor.stop("quit")).rejects.toThrow("signal failed");
    expect(harness.deactivateDesktopSession).toHaveBeenCalledOnce();
    expect(harness.deactivateDesktopSession).toHaveBeenCalledWith(sessionId);
    expect(closeLog).not.toHaveBeenCalled();
    expect(harness.spawn).toHaveBeenCalledTimes(1);

    await expect(harness.supervisor.stop("quit")).resolves.toBeUndefined();
    expect(signalAttempts).toBe(2);
    expect(harness.deactivateDesktopSession).toHaveBeenCalledOnce();
    expect(closeLog).toHaveBeenCalledOnce();
    expect(harness.spawn).toHaveBeenCalledTimes(1);
  });

  test("waits for a complete DSH API response before registering the startup workspace", async () => {
    let hostDescribeAttempts = 0;
    let workspaceRegistrationAttempts = 0;
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = chunks.length === 0
          ? undefined
          : JSON.parse(Buffer.concat(chunks).toString("utf8")) as { rpcId?: string };

        if (request.url === "/api/session/list") {
          hostDescribeAttempts += 1;
          if (hostDescribeAttempts === 1) {
            response.writeHead(404).end();
            return;
          }
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            type: "server-response",
            rpcId: body?.rpcId,
            result: {
              ok: true,
              value: {
                items: []
              }
            }
          }));
          return;
        }

        if (request.url === "/api/workspace/create") {
          workspaceRegistrationAttempts += 1;
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            type: "server-response",
            rpcId: body?.rpcId,
            result: {
              ok: true,
              value: {
                workspace: {
                  workspaceId: "workspace-1",
                  path: "/Users/test/project",
                  title: "project",
                  sessionIds: [],
                  createdAt: "2026-08-20T00:00:00.000Z",
                  updatedAt: "2026-08-20T00:00:00.000Z"
                },
                created: true
              }
            }
          }));
          return;
        }

        response.writeHead(404).end();
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("API readiness test server did not bind");

    try {
      const { states, supervisor } = await createHarness({
        port: address.port,
        useRealApiReadiness: true,
        useRealWorkspaceRegistration: true
      });

      await supervisor.start("/Users/test/project", { timeoutMs: 1_000, pollIntervalMs: 10 });

      expect(hostDescribeAttempts).toBe(2);
      expect(workspaceRegistrationAttempts).toBe(1);
      expect(states.at(-1)).toMatchObject({ kind: "ready" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("falls back to manual workspace selection immediately on HTTP 404", async () => {
    let workspaceRegistrationAttempts = 0;
    const server = createServer((request, response) => {
      void (async () => {
        for await (const _chunk of request) {
          // Consume the request before replying, as the real DSH server does.
        }
        workspaceRegistrationAttempts += 1;
        response.writeHead(404).end();
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("workspace retry test server did not bind");

    try {
      const { states, supervisor } = await createHarness({
        port: address.port,
        useRealWorkspaceRegistration: true
      });

      await supervisor.start("/Users/test/project", { timeoutMs: 1_000, pollIntervalMs: 10 });

      expect(workspaceRegistrationAttempts).toBe(1);
      expect(states.at(-1)).toEqual({
        kind: "ready",
        workspacePath: "/Users/test/project",
        url: `http://127.0.0.1:${address.port}/`,
        requiresWorkspaceSelection: true
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("degrades to a usable Harness when its API never becomes ready", async () => {
    const apiReady = vi.fn(async () => false);
    const registerWorkspace = vi.fn(async () => undefined);
    const { signals, states, supervisor } = await createHarness({ apiReady, registerWorkspace });

    await supervisor.start("/Users/test/project", { timeoutMs: 500, pollIntervalMs: 250 });

    expect(apiReady).toHaveBeenCalledTimes(2);
    expect(registerWorkspace).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
    expect(states.at(-1)).toEqual({
      kind: "ready",
      workspacePath: "/Users/test/project",
      url: "http://127.0.0.1:41234/",
      requiresWorkspaceSelection: true
    });
  });

  test("registers the startup workspace before reporting readiness", async () => {
    let receivedRequest: Record<string, unknown> | undefined;
    let releaseRegistration!: () => void;
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        receivedRequest = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        await new Promise<void>((registrationComplete) => {
          releaseRegistration = registrationComplete;
        });
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          type: "server-response",
          rpcId: receivedRequest?.rpcId,
          result: {
            ok: true,
            value: {
              workspace: {
                workspaceId: "workspace-1",
                path: "/Users/test/project",
                title: "project",
                sessionIds: [],
                createdAt: "2026-08-20T00:00:00.000Z",
                updatedAt: "2026-08-20T00:00:00.000Z"
              },
              created: true
            }
          }
        }));
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("workspace test server did not bind");

    try {
      const { states, supervisor } = await createHarness({
        port: address.port,
        useRealWorkspaceRegistration: true
      });
      const starting = supervisor.start("/Users/test/project");

      await vi.waitFor(() => expect(receivedRequest).toBeDefined());
      expect(receivedRequest).toMatchObject({
        type: "client-request",
        rpcId: expect.any(String),
        method: "workspace/create",
        payload: { args: { request: { path: "/Users/test/project" } } }
      });
      expect(states).toEqual([{ kind: "starting", workspacePath: "/Users/test/project" }]);

      releaseRegistration();
      await starting;
      expect(states.at(-1)).toEqual({
        kind: "ready",
        workspacePath: "/Users/test/project",
        url: `http://127.0.0.1:${address.port}/`
      });
    } finally {
      releaseRegistration?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("stops before readiness when DSH rejects workspace registration", async () => {
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { rpcId: string };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          type: "server-response",
          rpcId: body.rpcId,
          result: {
            ok: false,
            error: {
              code: "workspace-unavailable",
              message: "workspace registry unavailable",
              details: {}
            }
          }
        }));
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("workspace test server did not bind");

    try {
      const { signals, states, supervisor } = await createHarness({
        port: address.port,
        useRealWorkspaceRegistration: true
      });

      await expect(supervisor.start("/Users/test/project")).rejects.toThrow(
        "Workspace registration failed: workspace registry unavailable"
      );
      expect(signals).toEqual(["SIGTERM"]);
      expect(states).toHaveLength(2);
      expect(states[0]).toEqual({ kind: "starting", workspacePath: "/Users/test/project" });
      expect(states[1]).toMatchObject({
        kind: "failed",
        workspacePath: "/Users/test/project",
        message: "Workspace registration failed: workspace registry unavailable"
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("stops before readiness when DSH returns an incomplete workspace registration", async () => {
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { rpcId: string };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          type: "server-response",
          rpcId: body.rpcId,
          result: { ok: true, value: { created: true } }
        }));
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("workspace test server did not bind");

    try {
      const { signals, states, supervisor } = await createHarness({
        port: address.port,
        useRealWorkspaceRegistration: true
      });

      await expect(supervisor.start("/Users/test/project")).rejects.toThrow(
        "Workspace registration returned an invalid response"
      );
      expect(signals).toEqual(["SIGTERM"]);
      expect(states.at(-1)).toMatchObject({ kind: "failed" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("stops before readiness when DSH exits during workspace registration", async () => {
    let receivedRequest: Record<string, unknown> | undefined;
    let releaseRegistration!: () => void;
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        receivedRequest = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        await new Promise<void>((registrationComplete) => {
          releaseRegistration = registrationComplete;
        });
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          type: "server-response",
          rpcId: receivedRequest?.rpcId,
          result: {
            ok: true,
            value: {
              workspace: {
                workspaceId: "workspace-1",
                path: "/Users/test/project",
                title: "project",
                sessionIds: [],
                createdAt: "2026-08-20T00:00:00.000Z",
                updatedAt: "2026-08-20T00:00:00.000Z"
              },
              created: true
            }
          }
        }));
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("workspace test server did not bind");

    try {
      const { child, signals, states, supervisor } = await createHarness({
        port: address.port,
        useRealWorkspaceRegistration: true
      });
      const starting = supervisor.start("/Users/test/project");

      await vi.waitFor(() => expect(receivedRequest).toBeDefined());
      child.exit(17);
      releaseRegistration();

      await expect(starting).rejects.toThrow(
        "Harness exited before workspace registration with code 17"
      );
      expect(signals).toEqual([]);
      expect(states).toEqual([
        { kind: "starting", workspacePath: "/Users/test/project" },
        expect.objectContaining({
          kind: "failed",
          workspacePath: "/Users/test/project",
          message: "Harness exited before workspace registration with code 17"
        })
      ]);
    } finally {
      releaseRegistration?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("reports stderr and revokes native capabilities when the process exits after becoming ready", async () => {
    const {
      child,
      deactivateDesktopSession,
      spawn,
      states,
      supervisor
    } = await createHarness();
    await supervisor.start("/Users/test/project");
    const sessionId = (spawn.mock.calls[0]?.[2].env as NodeJS.ProcessEnv)
      .ARKME_DESKTOP_BRIDGE_SESSION_ID;

    expect(child.stderr.listenerCount("data")).toBe(1);
    child.stderr.emit("data", Buffer.from("provider crashed\n"));
    child.exit(17);
    await new Promise((resolve) => setImmediate(resolve));

    expect(states.at(-1)).toMatchObject({
      kind: "failed",
      workspacePath: "/Users/test/project",
      message: expect.stringContaining("provider crashed")
    });
    expect(deactivateDesktopSession).toHaveBeenCalledWith(sessionId);
  });

  test("automatically replaces a Harness process that requests a supervised restart", async () => {
    const { child, spawn, states, supervisor } = await createHarness();
    await supervisor.start("/Users/test/project");

    expect(spawn.mock.calls[0]?.[2]?.env).toMatchObject({
      ARKME_DESKTOP_MANAGED_RESTART: "1"
    });
    child.exit(75);

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(states.some((state) => state.kind === "failed")).toBe(false);
    expect(states.at(-1)).toMatchObject({
      kind: "ready",
      workspacePath: "/Users/test/project"
    });
  });

  test("does not spawn a replacement when app shutdown races the managed handoff", async () => {
    let releaseLog!: () => void;
    const closeLog = vi.fn(async () => {
      await new Promise<void>((resolve) => { releaseLog = resolve; });
    });
    const { child, spawn, supervisor } = await createHarness({ closeLog });
    await supervisor.start("/Users/test/project");

    child.exit(75);
    await vi.waitFor(() => expect(closeLog).toHaveBeenCalled());
    const stopping = supervisor.stop("quit");
    releaseLog();
    await stopping;
    await new Promise((resolve) => setImmediate(resolve));

    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test("rolls back a pending extension plan and starts the previous profile when validation fails", async () => {
    const runManagedRestartHelper = vi.fn(async (input: { mode: "finalize" | "rollback" }) => {
      if (input.mode === "finalize") throw new Error("extension did not become active");
    });
    const { spawn, states, supervisor } = await createHarness({
      managedRestartPlanExists: async () => true,
      runManagedRestartHelper,
    });

    await supervisor.start("/Users/test/project");

    expect(runManagedRestartHelper.mock.calls.map(([input]) => input.mode)).toEqual([
      "finalize",
      "rollback"
    ]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(states.some((state) => state.kind === "failed")).toBe(false);
    expect(states.at(-1)).toMatchObject({ kind: "ready" });
  });

  test("re-applies an active quarantine after managed runtime rollback restores its Profile", async () => {
    let planExists = true;
    let profilePath = "";
    let originalText = "";
    const runManagedRestartHelper = vi.fn(async (input: { mode: "finalize" | "rollback" }) => {
      if (input.mode === "finalize") throw new Error("candidate runtime health failed");
      await writeFile(profilePath, originalText);
      planExists = false;
    });
    const harness = await createHarness({
      optionalExtensionRecovery: { environment: "test" },
      managedRestartPlanExists: async () => planExists,
      runManagedRestartHelper
    });
    const profile = await writeBrokenOptionalExtensionProfile(harness.dshHome);
    profilePath = profile.profilePath;
    originalText = profile.originalText;
    const quarantine = await prepareOptionalExtensionRecovery({
      dshHome: harness.dshHome,
      environment: "test",
      failureText: `Bundle failed to load ${path.join(profile.sourcePath, "index.js")}`
    });
    await activateOptionalExtensionRecovery(quarantine!);

    await harness.supervisor.start("/Users/test/project");

    expect(runManagedRestartHelper.mock.calls.map(([input]) => input.mode)).toEqual([
      "finalize",
      "rollback"
    ]);
    const manifest = JSON.parse(await readFile(profile.profilePath, "utf8")) as {
      dsh: { profile: { bundles: string[] } };
    };
    expect(manifest.dsh.profile.bundles).not.toContain("@senguoyun/dsh-arkme-peer-portrait");
    const receipt = JSON.parse(await readFile(quarantine!.receiptPath, "utf8")) as { phase: string };
    expect(receipt.phase).toBe("active");
  });

  test("archives an unmanaged restart plan without executing it in the current Release Set", async () => {
    const runManagedRestartHelper = vi.fn(async () => undefined);
    const { dshHome, supervisor } = await createHarness({ runManagedRestartHelper });
    const planPath = path.join(dshHome, "arkme-self", "desktop-managed-extension-restart.json");
    const businessStatePath = path.join(dshHome, "arkme-self", "test", "state.json");
    await mkdir(path.dirname(businessStatePath), { recursive: true });
    await writeFile(planPath, '{"schemaVersion":1,"targetVersion":"0.1.19"}\n', { flag: "wx" });
    await writeFile(businessStatePath, '{"pendingByUser":{"7":[]}}\n', { flag: "wx" });

    await supervisor.start("/Users/test/project");

    expect(runManagedRestartHelper).not.toHaveBeenCalled();
    await expect(access(planPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(businessStatePath, "utf8")).resolves.toBe('{"pendingByUser":{"7":[]}}\n');
    const archiveDirectory = path.join(dshHome, "arkme-self", "restart-plan-archive");
    const archived = await readdir(archiveDirectory);
    expect(archived).toHaveLength(1);
    await expect(readFile(path.join(archiveDirectory, archived[0]!), "utf8"))
      .resolves.toBe('{"schemaVersion":1,"targetVersion":"0.1.19"}\n');
  });

  test("retains and finalizes a restart plan created by the current Release Set", async () => {
    let planPath = "";
    const runManagedRestartHelper = vi.fn(async (_input: {
      mode: "finalize" | "rollback";
      planPath: string;
      healthUrl?: string;
      signal: AbortSignal;
    }) => { await unlink(planPath); });
    const { dshHome, supervisor } = await createHarness({ runManagedRestartHelper });
    planPath = path.join(dshHome, "arkme-self", "desktop-managed-extension-restart.json");
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify({
      schemaVersion: 3,
      runtimeReleaseId: "electron-runtime-v1-0123456789abcdef0123456789abcdef"
    }), { flag: "wx" });
    await supervisor.start("/Users/test/project");

    expect(runManagedRestartHelper).toHaveBeenCalledTimes(1);
    expect(runManagedRestartHelper.mock.calls[0]?.[0]).toMatchObject({ mode: "finalize", planPath });
    await expect(access(planPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(dshHome, "arkme-self", "restart-plan-archive")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rolls back a pending extension plan when the changed profile cannot start", async () => {
    let healthChecks = 0;
    let planExists = true;
    const runManagedRestartHelper = vi.fn(async (_input: { mode: "finalize" | "rollback" }) => {
      planExists = false;
    });
    const { spawn, states, supervisor } = await createHarness({
      health: async () => {
        healthChecks += 1;
        return healthChecks > 120;
      },
      managedRestartPlanExists: async () => planExists,
      runManagedRestartHelper,
    });

    await supervisor.start("/Users/test/project", { timeoutMs: 30_000, pollIntervalMs: 250 });

    expect(runManagedRestartHelper).toHaveBeenCalledTimes(1);
    expect(runManagedRestartHelper.mock.calls[0]?.[0]).toMatchObject({ mode: "rollback" });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(states.some((state) => state.kind === "failed")).toBe(false);
    expect(states.at(-1)).toMatchObject({ kind: "ready" });
  });

  test.each([true, false])("ordinary Web activation failure targets the named bundle and verifies the retry (healthy=%s)", async healthy => {
    let session!: import("../src/harness-auth-session.js").HarnessAuthSession;
    const validation = vi.fn(async () => { if (!healthy) throw new Error("retry Web boot failed"); });
    const harness = await createHarness({
      optionalExtensionRecovery: {environment: "test"},
      onAuthenticated: async authenticated => { session = authenticated; },
      validateRecoveredPage: validation
    });
    const profile = await writeBrokenOptionalExtensionProfile(harness.dshHome);
    const plugin = "@local/arkme-arrangement-line";
    const manifest = JSON.parse(profile.originalText);
    manifest.dependencies[plugin] = "file:../arrangement";
    manifest.dsh.profile.bundles.push(plugin);
    const original = JSON.stringify(manifest);
    await writeFile(profile.profilePath, original);
    await harness.supervisor.start(harness.root);
    const header = "web boot: 1 entry did not activate\n";
    for (const name of ["@deepseek-ai/dsh-base", "@local/unknown", "@senguoyun/dsh-arkme"]) {
      await harness.supervisor.recoverWebBootFailure(session, header + name + ": loading");
    }
    expect(harness.spawn).toHaveBeenCalledTimes(1);
    const previous = session;
    const recovery = harness.supervisor.recoverWebBootFailure(previous, header + plugin + ": loading");
    await harness.supervisor.recoverWebBootFailure(previous, header + plugin + ": loading");
    if (healthy) await recovery;
    else await expect(recovery).rejects.toThrow("retry Web boot failed");
    expect(validation).toHaveBeenCalledOnce();
    expect(harness.spawn).toHaveBeenCalledTimes(2);
    const current = await readFile(profile.profilePath, "utf8");
    if (healthy) {
      expect(JSON.parse(current).dsh.profile.bundles).toEqual(manifest.dsh.profile.bundles.slice(0, -1));
      expect(JSON.parse(current).dependencies).toEqual(manifest.dependencies);
    } else expect(current).toBe(original);
    const directory = path.join(harness.dshHome, "arkme-self", "desktop-extension-quarantine");
    const receipts = await readdir(directory);
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(directory, receipts[0]!, "receipt.json"), "utf8"))).toMatchObject({
      phase: healthy ? "active" : "restored", source: "web-activation", entries: [{packageName: plugin}]
    });
    expect(harness.states.at(-1)?.kind).toBe(healthy ? "ready" : "failed");
    await harness.supervisor.stop("quit");
  });

  test("quarantines one optional extension and retries the same Harness once", async () => {
    const failedSpawns = new Set<number>();
    let sourcePath = "";
    const harness = await createHarness({
      optionalExtensionRecovery: {
        environment: "test",
        runtimeReleaseId: "electron-runtime-v1-0123456789abcdef0123456789abcdef"
      },
      health: async ({ spawnCount, children }) => {
        if (spawnCount === 1 && !failedSpawns.has(spawnCount)) {
          failedSpawns.add(spawnCount);
          children[0]!.stderr.emit("data", Buffer.from(
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@senguoyun/dsh-arkme'\n"
          ));
          children[0]!.stderr.emit("data", Buffer.from(
            `imported from ${path.join(sourcePath, "lib", "index.js")}\n`
          ));
          children[0]!.stderr.emit("data", Buffer.from("Cordis bundle loader failed\n"));
          children[0]!.exit(1);
          return false;
        }
        return spawnCount === 2;
      }
    });
    const profile = await writeBrokenOptionalExtensionProfile(harness.dshHome);
    sourcePath = profile.sourcePath;

    await harness.supervisor.start("/Users/test/project");

    expect(harness.spawn).toHaveBeenCalledTimes(2);
    expect(harness.states.at(-1)).toMatchObject({ kind: "ready" });
    const manifest = JSON.parse(await readFile(profile.profilePath, "utf8")) as {
      dsh: { profile: { bundles: string[] } };
    };
    expect(manifest.dsh.profile.bundles).toEqual([
      "@deepseek-ai/dsh-base",
      "@senguoyun/dsh-arkme"
    ]);
    const quarantineRoot = path.join(
      harness.dshHome,
      "arkme-self",
      "desktop-extension-quarantine"
    );
    const quarantineDirectories = await readdir(quarantineRoot);
    expect(quarantineDirectories).toHaveLength(1);
    const receipt = JSON.parse(await readFile(path.join(
      quarantineRoot,
      quarantineDirectories[0]!,
      "receipt.json"
    ), "utf8")) as { phase: string; entries: Array<{ packageName: string }> };
    expect(receipt).toMatchObject({
      phase: "active",
      entries: [{ packageName: "@senguoyun/dsh-arkme-peer-portrait" }]
    });
  });

  test("restores the Profile when the optional-extension retry also fails", async () => {
    const failedSpawns = new Set<number>();
    let sourcePath = "";
    const harness = await createHarness({
      optionalExtensionRecovery: { environment: "prod" },
      health: async ({ spawnCount, children }) => {
        if (!failedSpawns.has(spawnCount)) {
          failedSpawns.add(spawnCount);
          const child = children[spawnCount - 1]!;
          child.stderr.emit("data", Buffer.from(
            `Cordis bundle loader failed importing ${path.join(sourcePath, "lib", "index.js")}\n`
          ));
          child.exit(1);
        }
        return false;
      }
    });
    const profile = await writeBrokenOptionalExtensionProfile(harness.dshHome);
    sourcePath = profile.sourcePath;

    await expect(harness.supervisor.start("/Users/test/project")).rejects.toThrow();

    expect(harness.spawn).toHaveBeenCalledTimes(2);
    expect(await readFile(profile.profilePath, "utf8")).toBe(profile.originalText);
    const quarantineRoot = path.join(
      harness.dshHome,
      "arkme-self",
      "desktop-extension-quarantine"
    );
    const quarantineDirectories = await readdir(quarantineRoot);
    const receipt = JSON.parse(await readFile(path.join(
      quarantineRoot,
      quarantineDirectories[0]!,
      "receipt.json"
    ), "utf8")) as { phase: string };
    expect(receipt.phase).toBe("restored");
  });

  test("rolls back a managed restart before considering optional-extension recovery", async () => {
    let planExists = true;
    const runManagedRestartHelper = vi.fn(async () => { planExists = false; });
    let sourcePath = "";
    const harness = await createHarness({
      optionalExtensionRecovery: { environment: "prod" },
      managedRestartPlanExists: async () => planExists,
      runManagedRestartHelper,
      health: async ({ spawnCount, children }) => {
        if (spawnCount === 1) {
          children[0]!.stderr.emit("data", Buffer.from(
            `Cordis bundle loader failed importing ${path.join(sourcePath, "index.js")}\n`
          ));
          children[0]!.exit(1);
          return false;
        }
        return true;
      }
    });
    const profile = await writeBrokenOptionalExtensionProfile(harness.dshHome);
    sourcePath = profile.sourcePath;

    await harness.supervisor.start("/Users/test/project");

    expect(runManagedRestartHelper).toHaveBeenCalledTimes(1);
    expect(runManagedRestartHelper).toHaveBeenCalledWith(expect.objectContaining({ mode: "rollback" }));
    expect(await readFile(profile.profilePath, "utf8")).toBe(profile.originalText);
    await expect(access(path.join(
      harness.dshHome,
      "arkme-self",
      "desktop-extension-quarantine"
    ))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("does not retry or mutate the Profile for a non-loader startup failure", async () => {
    const harness = await createHarness({
      optionalExtensionRecovery: { environment: "prod" },
      health: async ({ children }) => {
        children[0]!.stderr.emit("data", Buffer.from("connect ECONNREFUSED 127.0.0.1:443\n"));
        children[0]!.exit(1);
        return false;
      }
    });
    const profile = await writeBrokenOptionalExtensionProfile(harness.dshHome);

    await expect(harness.supervisor.start("/Users/test/project")).rejects.toThrow("ECONNREFUSED");

    expect(harness.spawn).toHaveBeenCalledTimes(1);
    expect(await readFile(profile.profilePath, "utf8")).toBe(profile.originalText);
  });

  test("times out when the web server never becomes healthy", async () => {
    const { states, supervisor } = await createHarness({
      health: async () => false,
      waitForExit: async () => true
    });

    await expect(
      supervisor.start("/Users/test/project", { timeoutMs: 500, pollIntervalMs: 250 })
    ).rejects.toThrow("did not become ready within 500ms");
    expect(states.at(-1)).toMatchObject({
      kind: "failed",
      message: expect.stringContaining("did not become ready within 500ms")
    });
  });

  test("allows slow startup within the configured budget and preserves explicit timeout overrides", async () => {
    let checks = 0;
    const { supervisor, states } = await createHarness({
      startupTimeoutMs: 120_000,
      health: async () => ++checks > 400
    });
    await supervisor.start("/Users/test/project", {pollIntervalMs: 250});
    expect(states.at(-1)?.kind).toBe("ready");
    await supervisor.stop("quit");
    checks = 0;
    await expect(supervisor.start("/Users/test/project", {timeoutMs: 500, pollIntervalMs: 250}))
      .rejects.toThrow("did not become ready within 500ms");
  });

  test("escalates from SIGTERM to SIGKILL after the shutdown timeout", async () => {
    let waits = 0;
    const { signals, supervisor } = await createHarness({
      waitForExit: async () => {
        waits += 1;
        return waits > 1;
      }
    });
    await supervisor.start("/Users/test/project");

    await supervisor.stop("quit");

    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

test("disk log flushing cannot indefinitely block stopping the Harness", async () => {
  const closeLog = vi.fn(() => new Promise<void>(() => undefined));
  const { supervisor } = await createHarness({ closeLog });
  await supervisor.start("/Users/test/project");
  vi.useFakeTimers();
  try {
    const stopping = supervisor.stop("quit");
    await vi.advanceTimersByTimeAsync(2_001);
    await stopping;
    expect(closeLog).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

test('real rc2 auth protects RPC, installs cookie before ready, and revokes each restart generation', async () => {
  const sessions: import('../src/harness-auth-session.js').HarnessAuthSession[] = [];
  const methods: string[] = [];
  let authCount = 0;
  const server = createServer((req, res) => { void (async () => {
    if (req.url === '/?token=test-launch-token') {
      authCount++;
      res.writeHead(303, {location: '/', 'set-cookie': `dsh-auth-test=v1.body.${authCount}; Path=/; HttpOnly; SameSite=Strict`}).end(); return;
    }
    if (req.headers.cookie !== `dsh-auth-test=v1.body.${authCount}`) { res.writeHead(401).end(); return; }
    if (req.url === '/') { res.writeHead(200).end('ready'); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    methods.push(body.method);
    expect(req.url).toBe(`/api/${body.method}`);
    expect(body.payload).toEqual(body.method === 'session/list' ? {args:{_request:{}}} : {args:{request:{path:'/Users/test/project'}}});
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({type:'server-response', rpcId:body.rpcId, result:{ok:true, value: body.method === 'session/list' ? {items:[]} : {created:true, workspace:{workspaceId:'w', path:'/Users/test/project', title:'project', sessionIds:[], createdAt:'now',updatedAt:'now'}}}}));
  })().catch(e => res.destroy(e)); });
  await new Promise<void>((resolve, reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  const harness = await createHarness({port:(server.address() as {port:number}).port, realAuthentication:true, useRealApiReadiness:true, useRealWorkspaceRegistration:true, onAuthenticated:async session => {sessions.push(session);}});
  try {
    await harness.supervisor.start('/Users/test/project');
    expect(sessions).toHaveLength(1);
    expect(harness.supervisor.getState()?.kind).toBe('ready');
    await harness.supervisor.restart('/Users/test/project');
    expect(sessions[0]!.signal.aborted).toBe(true);
    expect(sessions[0]!.cookie.value).toBe('');
    expect(sessions[1]!.signal.aborted).toBe(false);
    expect(authCount).toBe(2);
    expect(methods).toEqual(['session/list','workspace/create','session/list','workspace/create']);
    await harness.supervisor.stop('quit');
    expect(sessions[1]!.signal.aborted).toBe(true);
    const log = await readFile(path.join(harness.root, 'logs','harness.log'), 'utf8');
    expect(log).not.toContain('test-launch-token');
    expect(log).not.toContain('v1.body.');
  } finally { await harness.supervisor.stop('quit'); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('stop while authentication callback is pending never reports ready or failed and clears credentials', async () => {
  let entered!: () => void;
  let release!: () => void;
  const installed = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const harness = await createHarness({onAuthenticated: async () => {entered(); await gate;}});
  const starting = harness.supervisor.start('/Users/test/project');
  const rejected = expect(starting).rejects.toThrow();
  await installed;
  await harness.supervisor.stop('quit');
  release();
  await rejected;
  expect(harness.states.map(state => state.kind)).toEqual(['starting','stopping']);
});

test('child exit revokes an authenticated session even while browser installation is pending', async () => {
  let session!: import('../src/harness-auth-session.js').HarnessAuthSession;
  let entered!: () => void;
  let release!: () => void;
  const installed = new Promise<void>(resolve => {entered = resolve;});
  const gate = new Promise<void>(resolve => {release = resolve;});
  const harness = await createHarness({onAuthenticated: async value => {session = value; entered(); await gate;}});
  const starting = harness.supervisor.start('/Users/test/project');
  const rejected = expect(starting).rejects.toThrow();
  await installed;
  harness.child.exit(1);
  const revokedAtExit = session.signal.aborted;
  release();
  await rejected;
  expect(revokedAtExit).toBe(true);
});


test.each([true, false])("preflights legacy core conflicts before spawning and restores on startup failure (healthy=%s)", async healthy => {
  const runtime = await mkdtemp(path.join(tmpdir(), "supervisor core runtime-"));
  const modules = path.join(runtime, "node_modules/@deepseek-ai");
  for (const name of ["dsh", "dsh-llm"]) {
    await mkdir(path.join(modules, name), {recursive: true});
    await writeFile(path.join(modules, name, "package.json"), JSON.stringify({name: `@deepseek-ai/${name}`, version: "0.2.1-rc.2"}));
  }
  const harness = await createHarness({
    dshBinPath: path.join(modules, "dsh/lib/bin.js"), coreDependencyPolicy: {modulePath: "/app/dist/harness-core-dependencies.js"},
    optionalExtensionRecovery: {environment: "test"},
    health: async ({children}) => {
      if (!healthy) { children.at(-1)!.exit(1); return false; }
      return true;
    }
  });
  const profile = path.join(harness.dshHome, "profiles/web");
  await mkdir(path.join(profile, "node_modules/dsh-llm-codex"), {recursive: true});
  const original = JSON.stringify({dependencies: {"dsh-llm-codex": "0.1.2"}, dsh: {profile: {bundles: ["dsh-llm-codex"]}}});
  await writeFile(path.join(profile, "package.json"), original);
  await writeFile(path.join(profile, "node_modules/dsh-llm-codex/package.json"), JSON.stringify({name: "dsh-llm-codex", version: "0.1.2", dependencies: {"@deepseek-ai/dsh-llm": "0.1.0-rc.6"}}));
  if (healthy) {
    await harness.supervisor.start("/tmp/workspace");
    expect(JSON.parse(await readFile(path.join(profile, "package.json"), "utf8")).dsh.profile.bundles).toEqual([]);
    expect(harness.states.at(-1)).toMatchObject({kind: "ready"});
    const [, args, options] = harness.spawn.mock.calls[0]!;
    expect(args).toContain(pathToFileURL("/app/dist/harness-core-dependencies.js").href);
    expect(options.env?.ARKME_CORE_POLICY_BIN).toBe(path.join(modules, "dsh/lib/bin.js"));
    await harness.supervisor.stop("restart");
  } else {
    await expect(harness.supervisor.start("/tmp/workspace")).rejects.toThrow();
    expect(await readFile(path.join(profile, "package.json"), "utf8")).toBe(original);
  }
  expect(harness.spawn).toHaveBeenCalledTimes(1);
});


async function preflightHarness(overrides: Parameters<typeof createHarness>[0] = {}) {
  const runtime = await mkdtemp(path.join(tmpdir(), "supervisor preflight review-"));
  const modules = path.join(runtime, "node_modules/@deepseek-ai");
  for (const name of ["dsh", "dsh-llm"]) {
    await mkdir(path.join(modules, name), {recursive: true});
    await writeFile(path.join(modules, name, "package.json"), JSON.stringify({name: `@deepseek-ai/${name}`, version: "0.2.1-rc.2"}));
  }
  const harness = await createHarness({...overrides, dshBinPath: path.join(modules, "dsh/lib/bin.js"),
    coreDependencyPolicy: {modulePath:"/app/dist/harness-core-dependencies.js"}, optionalExtensionRecovery:{environment:"test"}});
  const profile = await writeBrokenOptionalExtensionProfile(harness.dshHome);
  const manifest = JSON.parse(profile.originalText);
  manifest.dependencies["dsh-llm-codex"] = "0.1.2";
  manifest.dsh.profile.bundles.push("dsh-llm-codex");
  const original = JSON.stringify(manifest);
  await writeFile(profile.profilePath, original);
  // A real compatible manifest keeps the other optional extension out of preflight.
  const other = path.join(harness.dshHome, "profiles/web/node_modules/@senguoyun/dsh-arkme-peer-portrait");
  await mkdir(other, {recursive:true});
  await writeFile(path.join(other,"package.json"), JSON.stringify({name:"@senguoyun/dsh-arkme-peer-portrait",version:"1.0.0"}));
  const codex = path.join(harness.dshHome,"profiles/web/node_modules/dsh-llm-codex");
  await mkdir(codex,{recursive:true});
  await writeFile(path.join(codex,"package.json"),JSON.stringify({name:"dsh-llm-codex",version:"0.1.2",dependencies:{"@deepseek-ai/dsh-llm":"0.1.0-rc.6"}}));
  return {...harness, profilePath:profile.profilePath, sourcePath:profile.sourcePath, original};
}

test.each([true,false])("preflight quarantine leaves one loader recovery for another optional extension (retry healthy=%s)", async healthy => {
  let sourcePath = "";
  const harness = await preflightHarness({health:async ({spawnCount,children}) => {
    if (spawnCount === 1 || !healthy) {
      children.at(-1)!.stderr.emit("data",Buffer.from(`Cordis bundle loader failed importing ${path.join(sourcePath,"lib/index.js")}\n`));
      children.at(-1)!.exit(1); return false;
    }
    return true;
  }});
  sourcePath=harness.sourcePath;
  if (healthy) {
    await harness.supervisor.start("/tmp/workspace");
    expect(JSON.parse(await readFile(harness.profilePath,"utf8")).dsh.profile.bundles).toEqual(["@deepseek-ai/dsh-base","@senguoyun/dsh-arkme"]);
    const receiptDir=path.join(harness.dshHome,"arkme-self/desktop-extension-quarantine");
    const receipts=await readdir(receiptDir);
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(await readFile(path.join(receiptDir,receipts[0]!,"receipt.json"),"utf8"))).toMatchObject({phase:"active",runtimeRetryAttempted:true,entries:expect.arrayContaining([
      expect.objectContaining({packageName:"dsh-llm-codex"}),expect.objectContaining({packageName:"@senguoyun/dsh-arkme-peer-portrait"})])});
    await harness.supervisor.stop("restart");
  } else {
    await expect(harness.supervisor.start("/tmp/workspace")).rejects.toThrow();
    expect(await readFile(harness.profilePath,"utf8")).toBe(harness.original);
  }
  expect(harness.spawn).toHaveBeenCalledTimes(2);
});

test("restores preflight Profile when workspace registration fails after launch", async () => {
  const harness = await preflightHarness({registerWorkspace:async()=>{throw new Error("workspace rejected");}});
  await expect(harness.supervisor.start("/tmp/workspace")).rejects.toThrow("workspace rejected");
  expect(await readFile(harness.profilePath,"utf8")).toBe(harness.original);
  const receiptDir=path.join(harness.dshHome,"arkme-self/desktop-extension-quarantine");
  for (const name of await readdir(receiptDir)) expect(JSON.parse(await readFile(path.join(receiptDir,name,"receipt.json"),"utf8")).phase).toBe("restored");
});


test('timeout distinguishes polling without a launch URL from actual health requests', async () => {
  const {supervisor, root} = await createHarness({noLaunchUrl: true});
  await expect(supervisor.start(root, {timeoutMs: 100, pollIntervalMs: 25})).rejects.toThrow('did not become ready');
  const log = await readFile(path.join(root, 'logs', 'harness.log'), 'utf8');
  const line = log.split('\n').find(line => line.startsWith('[supervisor] startup-timeout '))!;
  expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({pollCount: 4, healthChecks: 0, phase: 'waiting-launch-url', lastHealthReason: 'not-attempted'});
});

test('timeout records completed authentication separately from unhealthy responses', async () => {
  const {supervisor, root} = await createHarness({health: async () => false});
  await expect(supervisor.start(root, {timeoutMs: 100, pollIntervalMs: 25})).rejects.toThrow('did not become ready');
  const log = await readFile(path.join(root, 'logs', 'harness.log'), 'utf8');
  expect(log).toContain('[supervisor] authentication-ready ');
  const line = log.split('\n').find(line => line.startsWith('[supervisor] startup-timeout '))!;
  expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({healthChecks: 3, pollCount: 4, phase: 'health-check', lastHealthReason: 'unhealthy'});
});

test('records both signal and exit wait outcomes without changing failed cleanup ownership',async()=>{
 const h=await createHarness({noLaunchUrl:true,startupTimeoutMs:10,waitForExit:async()=>false});
 await h.supervisor.start(h.root,{timeoutMs:10,pollIntervalMs:5}).catch(()=>{});
 await new Promise(resolve=>setTimeout(resolve,50));
 const log=await readFile(path.join(h.root,'logs','harness.log'),'utf8');
 expect(log).toContain('startup-timeout');expect(log).toContain('startup-operation-failed');
 expect(log).toContain('process-signal-result');expect(log).toContain('"exited":false');
 expect(log).toContain('process-cleanup-failed');
 h.child.exit(1);await h.supervisor.stop('quit');
});


test('retains safe child-output diagnostics in the upload lifecycle after missing dependency failure', async () => {
  const { supervisor, children, root } = await createHarness({ noLaunchUrl: true,
    sleep: async () => {
      children[0]!.stderr.write("Cannot find package 'C:\\Users\\private\\node_modules\\ali-oss\\index.js' ERR_MODULE_NOT_FOUND");
      children[0]!.exit(1);
    }
  });
  await expect(supervisor.start('/private/workspace', { timeoutMs: 500 })).rejects.toThrow();
  const { startupLifecycleTail } = await import('../src/startup-diagnostics.js');
  const tail = await startupLifecycleTail(path.join(root, "logs", "harness.log"));
  expect(tail).toContain('"moduleError":"ERR_MODULE_NOT_FOUND"');
  expect(tail).toContain('"missingDependency":"ali-oss"');
  expect(tail).toMatch(/"stderrBytes":[1-9]/);
  expect(tail).not.toContain('private');
});
