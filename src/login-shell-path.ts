// PARITY_SPEC: docs/feature-parity/desktop-dsh-login-path-and-miniapp-ux.md (跨端对齐必读：仅在真正启动 DSH 子进程时补齐用户登录 Shell PATH，不触碰桌面冷启动或 standalone-core)
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";

const PATH_MARKER_START = "__ARKME_LOGIN_PATH_START__";
const PATH_MARKER_END = "__ARKME_LOGIN_PATH_END__";
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const SYSTEM_PATHS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
const PRESERVED_SHELL_CONFIG_VARS = [
  "HOME",
  "USER",
  "LOGNAME",
  "ZDOTDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "NVM_DIR",
  "VOLTA_HOME",
  "FNM_DIR",
  "PNPM_HOME",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "MISE_DATA_DIR",
  "BUN_INSTALL",
  "GOPATH",
  "CARGO_HOME",
  "RUSTUP_HOME"
] as const;

export interface ResolveHarnessLoginShellEnvOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  shellPath?: string;
  bundledBinPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  existsSyncImpl?: (p: string) => boolean;
  readdirSyncImpl?: (p: string) => string[];
  probeShellImpl?: (
    shell: string,
    currentPath: string,
    timeoutMs: number,
    baseEnv: NodeJS.ProcessEnv,
    signal?: AbortSignal
  ) => Promise<string | undefined>;
}

function normalizePosixPath(entry: string): string {
  return entry.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isBundledHarnessBin(entry: string, bundledBinHint?: string): boolean {
  const normalized = normalizePosixPath(entry);
  if (normalized === "") return false;
  if (bundledBinHint !== undefined && normalized === normalizePosixPath(bundledBinHint)) {
    return true;
  }
  return normalized.endsWith("/harness/node_modules/.bin")
    || (normalized.includes("/Arkme Harness/") && normalized.endsWith("/node_modules/.bin"));
}

function splitPathEntries(raw: string | undefined, delimiter: string): string[] {
  if (!raw) return [];
  return raw
    .split(delimiter)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function parseMarkedPath(stdout: string): string | undefined {
  const startIdx = stdout.indexOf(PATH_MARKER_START);
  if (startIdx < 0) return undefined;
  const afterStart = startIdx + PATH_MARKER_START.length;
  const endIdx = stdout.indexOf(PATH_MARKER_END, afterStart);
  if (endIdx < 0) return undefined;
  const extracted = stdout.slice(afterStart, endIdx).trim();
  return extracted === "" ? undefined : extracted;
}

function compareSemverDirDesc(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

export function discoverCommonToolchainDirs(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
  readdir: (p: string) => string[] = (dir) => readdirSync(dir)
): string[] {
  if (platform === "win32") return [];
  const candidates: string[] = [
    path.join(homeDir, ".local", "toolchains", "node-current", "bin"),
    path.join(homeDir, ".volta", "bin"),
    path.join(homeDir, ".fnm", "current", "bin"),
    path.join(homeDir, ".local", "share", "fnm", "aliases", "default", "bin"),
    path.join(homeDir, ".asdf", "shims"),
    path.join(homeDir, ".local", "share", "mise", "shims"),
    path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, "go", "bin"),
    path.join(homeDir, ".cargo", "bin")
  ];
  if (platform === "darwin") {
    candidates.push("/opt/homebrew/bin", "/opt/homebrew/sbin");
  }
  candidates.push("/usr/local/bin");

  const nvmDir = path.join(homeDir, ".nvm", "versions", "node");
  try {
    if (exists(nvmDir)) {
      const versions = readdir(nvmDir).filter((name) => /^v?\d+/.test(name)).sort(compareSemverDirDesc);
      if (versions[0]) {
        candidates.unshift(path.join(nvmDir, versions[0], "bin"));
      }
    }
  } catch { /* ignore */ }

  return candidates.filter((dir) => {
    try { return exists(dir); } catch { return false; }
  });
}

/**
 * Merges user login-shell PATH, inherited PATH, and verified fallback toolchain dirs.
 * Ordering contract on POSIX:
 * 1. User non-system dirs (real node/npm/pnpm/brew/go/python3 win)
 * 2. Verified fallback toolchain dirs
 * 3. Standard OS system dirs (/usr/bin, /bin, /usr/sbin, /sbin)
 * 4. Bundled harness `node_modules/.bin` shims LAST (fallback only; never shadow real `node`).
 */
export function mergeLoginShellPath(input: {
  currentPath?: string;
  loginShellPath?: string;
  fallbackDirs?: readonly string[];
  bundledBinHint?: string;
  delimiter?: string;
}): string {
  const delimiter = input.delimiter ?? path.delimiter;
  const currentEntries = splitPathEntries(input.currentPath, delimiter);
  const loginEntries = splitPathEntries(input.loginShellPath, delimiter);
  const fallbackEntries = (input.fallbackDirs ?? []).map((p) => p.trim()).filter((p) => p !== "");

  const userDirs: string[] = [];
  const systemDirs: string[] = [];
  const bundledDirs: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (target: string[], entry: string) => {
    if (seen.has(entry)) return;
    seen.add(entry);
    target.push(entry);
  };

  for (const entry of [...loginEntries, ...currentEntries, ...fallbackEntries]) {
    if (isBundledHarnessBin(entry, input.bundledBinHint)) {
      pushUnique(bundledDirs, entry);
    } else if (SYSTEM_PATHS.has(entry)) {
      pushUnique(systemDirs, entry);
    } else {
      pushUnique(userDirs, entry);
    }
  }

  return [...userDirs, ...systemDirs, ...bundledDirs].join(delimiter);
}

function buildProbeEnv(shell: string, currentPath: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const probeEnv: NodeJS.ProcessEnv = {
    SHELL: shell,
    TERM: "dumb",
    PATH: currentPath || "/usr/bin:/bin:/usr/sbin:/sbin"
  };
  for (const key of PRESERVED_SHELL_CONFIG_VARS) {
    const val = baseEnv[key] ?? process.env[key];
    if (typeof val === "string" && val !== "") {
      probeEnv[key] = val;
    }
  }
  return probeEnv;
}

function runShellPathCommand(
  shell: string,
  args: string[],
  probeEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };

    const forceKill = () => {
      try {
        if (child.pid !== undefined) {
          child.kill("SIGKILL");
        }
      } catch { /* ignore already-exited */ }
    };

    const onAbort = () => {
      forceKill();
      finish(undefined);
    };

    // Interactive bash/zsh ignore SIGTERM by default, so always use SIGKILL + hard deadline timer.
    const child = execFile(
      shell,
      args,
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024,
        env: probeEnv,
        windowsHide: true
      },
      (error, stdout) => {
        if (error) {
          finish(undefined);
          return;
        }
        finish(parseMarkedPath(String(stdout ?? "")));
      }
    );
    child.stdin?.end();

    hardTimer = setTimeout(() => {
      forceKill();
      finish(undefined);
    }, Math.max(50, timeoutMs + 50));
    hardTimer.unref?.();

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function combineUniquePathSegments(parts: Array<string | undefined>): string | undefined {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const part of parts) {
    for (const seg of splitPathEntries(part, ":")) {
      if (!seen.has(seg)) {
        seen.add(seg);
        merged.push(seg);
      }
    }
  }
  return merged.length > 0 ? merged.join(":") : undefined;
}

export async function probeUserLoginShellPath(
  shell: string,
  currentPath: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  baseEnv: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal
): Promise<string | undefined> {
  const safeShell = shell.trim();
  if (safeShell === "" || signal?.aborted) return undefined;

  const probeEnv = buildProbeEnv(safeShell, currentPath, baseEnv);
  const printCmd = `printf "${PATH_MARKER_START}%s${PATH_MARKER_END}" "$PATH"`;
  const shellBase = path.basename(safeShell).toLowerCase();

  // Bash `-i -l` only reads login profiles (~/.bash_profile / ~/.profile) and skips ~/.bashrc
  // unless explicitly sourced. Probe BOTH interactive non-login (`-i -c` for ~/.bashrc) and
  // login (`-l -c` for ~/.bash_profile / ~/.profile) in parallel with SIGKILL timeout protection.
  if (shellBase === "bash") {
    const [interactiveRcPath, loginProfilePath] = await Promise.all([
      runShellPathCommand(safeShell, ["-i", "-c", printCmd], probeEnv, timeoutMs, signal),
      runShellPathCommand(safeShell, ["-l", "-c", printCmd], probeEnv, timeoutMs, signal)
    ]);
    if (signal?.aborted) return undefined;
    return combineUniquePathSegments([interactiveRcPath, loginProfilePath]);
  }

  // zsh & fish: `-i -l -c` loads both login and interactive startup files (.zshenv/.zprofile/.zshrc/.zlogin);
  // fall back to `-l -c` if interactive rc hangs or errors.
  if (shellBase === "zsh" || shellBase === "fish") {
    const interactiveResult = await runShellPathCommand(
      safeShell,
      ["-i", "-l", "-c", printCmd],
      probeEnv,
      timeoutMs,
      signal
    );
    if (interactiveResult !== undefined) {
      return interactiveResult;
    }
    if (signal?.aborted) return undefined;
  }

  return await runShellPathCommand(
    safeShell,
    ["-l", "-c", printCmd],
    probeEnv,
    timeoutMs,
    signal
  );
}

const cachedLoginShellPathByKey = new Map<string, string>();

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(undefined);
      }
    );
  });
}

export async function resolveHarnessLoginShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: ResolveHarnessLoginShellEnvOptions = {}
): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return { ...baseEnv };

  const currentPath = baseEnv.PATH ?? "";
  const resolvedHome = options.homeDir ?? baseEnv.HOME ?? homedir();
  const shell = options.shellPath
    ?? (baseEnv.SHELL?.trim() || (() => { try { return userInfo().shell; } catch { return undefined; } })() || (platform === "darwin" ? "/bin/zsh" : "/bin/sh"));
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const signal = options.signal;

  let loginShellPath: string | undefined;
  try {
    if (options.probeShellImpl !== undefined) {
      loginShellPath = await raceWithAbort(
        options.probeShellImpl(shell, currentPath, timeoutMs, baseEnv, signal),
        signal
      );
    } else {
      const cacheKey = `${shell}\0${resolvedHome}\0${baseEnv.ZDOTDIR ?? ""}`;
      const cached = cachedLoginShellPathByKey.get(cacheKey);
      if (cached !== undefined) {
        loginShellPath = cached;
      } else {
        const probed = await probeUserLoginShellPath(shell, currentPath, timeoutMs, baseEnv, signal);
        // Only cache non-empty successful probe results so aborted/timed-out attempts never poison later starts.
        if (probed !== undefined && probed !== "" && !signal?.aborted) {
          cachedLoginShellPathByKey.set(cacheKey, probed);
        }
        loginShellPath = probed;
      }
    }
  } catch {
    loginShellPath = undefined;
  }

  const fallbackDirs = discoverCommonToolchainDirs(
    resolvedHome,
    platform,
    options.existsSyncImpl ?? existsSync,
    options.readdirSyncImpl ?? ((dir) => readdirSync(dir))
  );

  const merged = mergeLoginShellPath({
    currentPath,
    ...(loginShellPath === undefined ? {} : { loginShellPath }),
    fallbackDirs,
    ...(options.bundledBinPath === undefined ? {} : { bundledBinHint: options.bundledBinPath }),
    delimiter: ":"
  });

  return merged === ""
    ? { ...baseEnv }
    : { ...baseEnv, PATH: merged };
}
