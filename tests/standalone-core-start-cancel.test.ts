import { describe, expect, it, vi, beforeEach } from "vitest";

const mkdirMock = vi.fn<() => Promise<undefined>>();
const spawnMock = vi.fn();

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: () => mkdirMock() };
});

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => spawnMock(...args) };
});

import { StandaloneCoreSupervisor } from "../src/standalone-core-supervisor.js";

describe("StandaloneCoreSupervisor start cancellation", () => {
  beforeEach(() => {
    mkdirMock.mockReset();
    spawnMock.mockReset();
  });

  it("never spawns a child when stop() runs while mkdir() is pending", async () => {
    let resolveMkdir!: () => void;
    mkdirMock.mockImplementation(() => new Promise(resolve => { resolveMkdir = () => resolve(undefined); }));

    const deactivateSession = vi.fn();
    const supervisor = new StandaloneCoreSupervisor({
      execPath: process.execPath,
      entryPath: "/tmp/unused-core.mjs",
      environment: "prod",
      dshHome: "/tmp/unused-dsh",
      logPath: "/tmp/arkme-start-cancel/standalone-core.log",
      desktopCapabilityBridge: {
        url: "http://127.0.0.1:1/bridge",
        token: "tok",
        activateSession: vi.fn(),
        deactivateSession
      }
    });

    const startPromise = supervisor.start();
    await Promise.resolve();
    const stopPromise = supervisor.stop();
    resolveMkdir();

    await expect(startPromise).rejects.toThrow(/cancelled/i);
    await stopPromise;
    expect(spawnMock).not.toHaveBeenCalled();
    expect(supervisor.hasUnexitedChild).toBe(false);
  });

  it("never spawns a child when forceKillNow() runs while mkdir() is pending", async () => {
    let resolveMkdir!: () => void;
    mkdirMock.mockImplementation(() => new Promise(resolve => { resolveMkdir = () => resolve(undefined); }));

    const supervisor = new StandaloneCoreSupervisor({
      execPath: process.execPath,
      entryPath: "/tmp/unused-core.mjs",
      environment: "prod",
      dshHome: "/tmp/unused-dsh",
      logPath: "/tmp/arkme-start-cancel/standalone-core.log"
    });

    const startPromise = supervisor.start();
    await Promise.resolve();
    supervisor.forceKillNow();
    resolveMkdir();

    await expect(startPromise).rejects.toThrow(/cancelled/i);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(supervisor.hasUnexitedChild).toBe(false);
  });
});
