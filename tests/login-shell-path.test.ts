import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { withBundledPackageManagerEnvironment } from "../src/harness-supervisor.js";
import {
  discoverCommonToolchainDirs,
  mergeLoginShellPath,
  probeUserLoginShellPath,
  resolveHarnessLoginShellEnv
} from "../src/login-shell-path.js";

describe("DSH login-shell PATH hydration (host layer)", () => {
  test("places user toolchain dirs ahead of system dirs and bundled harness .bin LAST on POSIX", () => {
    const merged = mergeLoginShellPath({
      currentPath: "/app/runtime/harness/node_modules/.bin:/usr/bin:/bin:/usr/sbin:/sbin",
      loginShellPath: "/Users/dev/.local/toolchains/node-current/bin:/opt/homebrew/bin:/usr/bin:/bin",
      fallbackDirs: ["/usr/local/bin"],
      bundledBinHint: "/app/runtime/harness/node_modules/.bin",
      delimiter: ":"
    });
    expect(merged.split(":")).toEqual([
      "/Users/dev/.local/toolchains/node-current/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      "/app/runtime/harness/node_modules/.bin"
    ]);
  });

  test("withBundledPackageManagerEnvironment appends bundled bin when appendBundledBin is true", () => {
    const env = withBundledPackageManagerEnvironment(
      { PATH: "/Users/dev/.local/toolchains/node-current/bin:/usr/bin:/runtime/node_modules/.bin" },
      "/runtime/node_modules/.bin",
      "/Applications/arkme.app/Contents/MacOS/arkme",
      "/runtime/node_modules/pnpm/bin/pnpm.cjs",
      ":",
      { appendBundledBin: true }
    );
    expect(env.PATH).toBe("/Users/dev/.local/toolchains/node-current/bin:/usr/bin:/runtime/node_modules/.bin");
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  test("resolveHarnessLoginShellEnv is a no-op on Windows and falls back to common dirs on macOS", async () => {
    const winEnv = await resolveHarnessLoginShellEnv(
      { Path: "C:\\Windows" },
      { platform: "win32" }
    );
    expect(winEnv).toEqual({ Path: "C:\\Windows" });

    const existing = new Set([
      "/Users/dev/.local/toolchains/node-current/bin",
      "/opt/homebrew/bin"
    ]);
    const macEnv = await resolveHarnessLoginShellEnv(
      { PATH: "/usr/bin:/bin" },
      {
        platform: "darwin",
        homeDir: "/Users/dev",
        bundledBinPath: "/runtime/harness/node_modules/.bin",
        existsSyncImpl: (p) => existing.has(p),
        readdirSyncImpl: () => [],
        probeShellImpl: async () => undefined
      }
    );
    expect(macEnv.PATH?.split(":")).toEqual([
      "/Users/dev/.local/toolchains/node-current/bin",
      "/opt/homebrew/bin",
      "/usr/bin",
      "/bin"
    ]);
  });

  test("discoverCommonToolchainDirs picks newest nvm version first", () => {
    const existing = new Set([
      "/Users/dev/.nvm/versions/node",
      "/Users/dev/.nvm/versions/node/v20.11.0/bin",
      "/Users/dev/.nvm/versions/node/v22.14.0/bin",
      "/opt/homebrew/bin"
    ]);
    const dirs = discoverCommonToolchainDirs(
      "/Users/dev",
      "darwin",
      (p) => existing.has(p),
      () => ["v20.11.0", "v22.14.0"]
    );
    expect(dirs[0]).toBe("/Users/dev/.nvm/versions/node/v22.14.0/bin");
    expect(dirs).toContain("/opt/homebrew/bin");
  });

  test("never runs during desktop cold start (main.ts and standalone-core-supervisor.ts do not import login-shell-path)", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const mainSource = readFileSync(path.join(root, "src", "main.ts"), "utf8");
    const standaloneSource = readFileSync(path.join(root, "src", "standalone-core-supervisor.ts"), "utf8");
    expect(mainSource).not.toContain("login-shell-path");
    expect(standaloneSource).not.toContain("login-shell-path");
  });

  test("probes PATH configured only in .zshrc under a custom ZDOTDIR on POSIX", async () => {
    if (process.platform === "win32" || !existsSync("/bin/zsh")) return;
    const zdotdir = mkdtempSync(path.join(os.tmpdir(), "arkme-zdotdir-test-"));
    try {
      const customBin = "/tmp/arkme-custom-zshrc-bin";
      writeFileSync(path.join(zdotdir, ".zshrc"), `export PATH="${customBin}:$PATH"\n`, "utf8");
      const probed = await probeUserLoginShellPath(
        "/bin/zsh",
        "/usr/bin:/bin",
        2_000,
        { HOME: zdotdir, ZDOTDIR: zdotdir }
      );
      expect(probed).toBeDefined();
      expect(probed!.split(":")).toContain(customBin);
    } finally {
      rmSync(zdotdir, { recursive: true, force: true });
    }
  });

  test("probes PATH configured only in .bashrc when .bash_profile does not source .bashrc", async () => {
    if (process.platform === "win32" || !existsSync("/bin/bash")) return;
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "arkme-bashrc-test-"));
    try {
      const bashrcBin = "/tmp/arkme-custom-bashrc-bin";
      const profileBin = "/tmp/arkme-custom-bashprofile-bin";
      writeFileSync(path.join(fakeHome, ".bash_profile"), `export PATH="${profileBin}:$PATH"\n`, "utf8");
      writeFileSync(path.join(fakeHome, ".bashrc"), `export PATH="${bashrcBin}:$PATH"\n`, "utf8");
      const probed = await probeUserLoginShellPath(
        "/bin/bash",
        "/usr/bin:/bin",
        2_000,
        { HOME: fakeHome }
      );
      expect(probed).toBeDefined();
      const segments = probed!.split(":");
      expect(segments).toContain(bashrcBin);
      expect(segments).toContain(profileBin);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("force-kills a hung interactive shell with SIGKILL within timeout and respects AbortSignal", async () => {
    if (process.platform === "win32" || !existsSync("/bin/bash")) return;
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "arkme-hang-shell-test-"));
    try {
      // Simulate a blocking interactive .bashrc while login .bash_profile is clean
      const loginBin = "/tmp/arkme-fallback-login-bin";
      writeFileSync(path.join(fakeHome, ".bashrc"), "sleep 5\n", "utf8");
      writeFileSync(path.join(fakeHome, ".bash_profile"), `export PATH="${loginBin}:$PATH"\n`, "utf8");
      const started = Date.now();
      const probed = await probeUserLoginShellPath(
        "/bin/bash",
        "/usr/bin:/bin",
        150,
        { HOME: fakeHome }
      );
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(1_500);
      expect(probed?.split(":")).toContain(loginBin);

      // Abort cancels immediately without hanging
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 40);
      const abortStarted = Date.now();
      const abortedResult = await probeUserLoginShellPath(
        "/bin/bash",
        "/usr/bin:/bin",
        3_000,
        { HOME: fakeHome },
        abort.signal
      );
      expect(Date.now() - abortStarted).toBeLessThan(1_000);
      expect(abortedResult).toBeUndefined();
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
