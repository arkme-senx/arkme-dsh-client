import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ExternalAiEnvironment = "prod" | "test";

export interface ExternalAiLocalToolsSnapshot {
  codexCli: boolean;
  claudeCodeCli: boolean;
  antigravityApp: boolean;
}

export type ExternalAiConnectOutcome =
  | { status: "awaiting-approval"; requestId: string; callbackPrefix: string }
  | { status: "launched" }
  | { status: "not-installed" }
  | { status: "failed"; code: "oauth-rejected" | "cli-failed" | "already-exists" }
  | { status: "unavailable" };

export type ExternalAiCodexWaitOutcome =
  | { status: "connected" }
  | { status: "failed"; code: "oauth-rejected" | "cli-failed" }
  | { status: "unavailable" };

export type ExternalAiTrustCheck = boolean | (() => boolean);

const MCP_URLS: Record<ExternalAiEnvironment, string> = {
  prod: "https://openapi.jotmo.cc/mcp",
  test: "https://jotmo-openapi.senguo.me/mcp"
};

const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";
const CODEX_STARTUP_SETTLE_MS = 1_200;
const CODEX_AUTH_URL_TIMEOUT_MS = 10_000;
const CODEX_LOGIN_LIFETIME_MS = 300_000;
const CODEX_COMPLETION_TIMEOUT_MS = 15_000;
const CODEX_EXITED_SESSION_RETAIN_MS = 60_000;
const MAX_STDERR_BYTES = 2_048;
const GRANT_ID_RE = /^[A-Za-z0-9_-]{43}$/;

export interface ExternalAiAuthorizeRedirectResponse {
  status: number;
  location: string | null;
}

export function extractConsentRequestId(locationHeader: string, allowedOrigin: string): string | null {
  let resolved: URL;
  try {
    resolved = new URL(locationHeader.trim(), allowedOrigin);
  } catch {
    return null;
  }
  if (resolved.origin !== allowedOrigin || resolved.pathname !== "/oauth/consent") {
    return null;
  }
  const hashId = resolved.hash.startsWith("#") ? resolved.hash.slice(1) : "";
  return GRANT_ID_RE.test(hashId) ? hashId : null;
}

export type CodexConfigTomlResult =
  | { kind: "unchanged" }
  | { kind: "updated"; content: string }
  | { kind: "custom" };

export function ensureCodexJotmoConfigToml(rawToml: string | null, targetUrl: string): CodexConfigTomlResult {
  const newline = rawToml !== null && rawToml.includes("\r\n") ? "\r\n" : "\n";
  const normalized = (rawToml ?? "").replace(/\r\n/g, "\n");
  if (/^\[mcp_servers\.jotmo\.[^\]]+\]/m.test(normalized)) {
    return { kind: "custom" };
  }
  const sectionPattern = /^\[mcp_servers\.jotmo\][ \t]*(?:#[^\n]*)?(?:\n|$)([\s\S]*?)(?=^\[|(?![\s\S]))/m;
  const match = sectionPattern.exec(normalized);
  if (match === null) {
    const trimmedEnd = normalized.trimEnd();
    const block = `[mcp_servers.jotmo]\nurl = "${targetUrl}"\n`;
    const next = trimmedEnd === "" ? block : `${trimmedEnd}\n\n${block}`;
    return { kind: "updated", content: newline === "\r\n" ? next.replace(/\n/g, "\r\n") : next };
  }

  const body = match[1] ?? "";
  const contentLines = body
    .split("\n")
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("#"));
  if (contentLines.length !== 1) return { kind: "custom" };
  const urlMatch = /^url\s*=\s*"([^"\r\n]+)"(?:\s*#.*)?$/.exec(contentLines[0] ?? "");
  if (urlMatch === null) return { kind: "custom" };

  const existingUrl = urlMatch[1]!.trim();
  if (existingUrl === targetUrl) return { kind: "unchanged" };
  if (!Object.values(MCP_URLS).includes(existingUrl)) return { kind: "custom" };

  const replacement = `[mcp_servers.jotmo]\nurl = "${targetUrl}"\n\n`;
  const start = match.index;
  const end = match.index + match[0].length;
  const before = normalized.slice(0, start);
  const after = normalized.slice(end);
  const merged = after === ""
    ? `${before}[mcp_servers.jotmo]\nurl = "${targetUrl}"\n`
    : `${before}${replacement}${after.replace(/^\n+/, "")}`;
  return { kind: "updated", content: newline === "\r\n" ? merged.replace(/\n/g, "\r\n") : merged };
}

export function validateCodexAuthorizeUrl(
  rawUrl: string,
  environment: ExternalAiEnvironment
): { authorizeUrl: string; allowedOrigin: string; callbackPrefix: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const expectedOrigin = new URL(externalAiMcpUrl(environment)).origin;
  if (parsed.origin !== expectedOrigin || parsed.pathname !== "/oauth/authorize") {
    return null;
  }
  const rawRedirect = parsed.searchParams.get("redirect_uri");
  if (!rawRedirect) return null;
  let redirect: URL;
  try {
    redirect = new URL(rawRedirect);
  } catch {
    return null;
  }
  const host = redirect.hostname;
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (redirect.protocol !== "http:" || !isLoopback || redirect.port === "" || !redirect.pathname.startsWith("/callback")) {
    return null;
  }
  return {
    authorizeUrl: parsed.href,
    allowedOrigin: expectedOrigin,
    callbackPrefix: `${redirect.origin}${redirect.pathname}`
  };
}

export function parseExternalAiEnvironment(value: unknown): ExternalAiEnvironment | null {
  return value === "prod" || value === "test" ? value : null;
}

export function externalAiMcpUrl(environment: ExternalAiEnvironment): string {
  return MCP_URLS[environment];
}

export function buildAugmentedPathEntries(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string[] {
  const sep = platform === "win32" ? ";" : ":";
  const rawPath = env.PATH ?? env.Path ?? "";
  const seen = new Set<string>();
  const entries: string[] = [];
  const push = (dir: string | undefined) => {
    if (!dir) return;
    const trimmed = dir.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(trimmed);
  };
  for (const segment of rawPath.split(sep)) push(segment);
  if (platform === "darwin") {
    push("/opt/homebrew/bin");
    push("/usr/local/bin");
    push(path.join(homeDir, ".local", "bin"));
    push(path.join(homeDir, ".npm-global", "bin"));
    push(path.join(homeDir, ".volta", "bin"));
    push(path.join(homeDir, ".asdf", "shims"));
  } else if (platform === "win32") {
    if (env.APPDATA) push(path.join(env.APPDATA, "npm"));
    if (env.LOCALAPPDATA) {
      push(path.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "bin"));
      push(path.join(env.LOCALAPPDATA, "Programs", "cursor", "resources", "app", "bin"));
    }
    push(path.join(homeDir, ".local", "bin"));
  } else {
    push("/usr/local/bin");
    push("/usr/bin");
    push(path.join(homeDir, ".local", "bin"));
    push(path.join(homeDir, ".npm-global", "bin"));
  }
  return entries;
}

export function isExecutableFileSync(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutableOnPath(
  command: string,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    isExecutable?: (filePath: string) => boolean;
  } = {}
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const isExecutable = options.isExecutable ?? ((filePath: string) => isExecutableFileSync(filePath, platform));
  const dirs = buildAugmentedPathEntries(platform, env, homeDir);
  const pathAPI = platform === "win32" ? path.win32 : path.posix;
  const extensions = platform === "win32"
    ? [".exe", ".cmd", ".bat", ".com"]
    : [""];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = pathAPI.join(dir, `${command}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

export function buildExecutableInvocation(
  binaryPath: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[] } {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)) {
    return {
      command: env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", binaryPath, ...args]
    };
  }
  return { command: binaryPath, args: [...args] };
}

export interface ExternalAiRuntimeDeps {
  environment: ExternalAiEnvironment;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  openExternal: (url: string) => Promise<void>;
  inAppCodexOAuth?: boolean;
  fetchAuthorizeRedirect?: (authorizeUrl: string, timeoutMs: number) => Promise<ExternalAiAuthorizeRedirectResponse>;
  onAppFocusRequested?: () => void;
  resolveExecutable?: (command: string) => string | null;
  pathExists?: (targetPath: string) => boolean;
  readTextFile?: (filePath: string) => string | null;
  writeTextFileAtomic?: (filePath: string, content: string) => void;
  spawnDetachedCommand?: (binaryPath: string, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;
  codexSettleMs?: number;
  codexAuthUrlTimeoutMs?: number;
  codexLifetimeMs?: number;
  codexCompletionTimeoutMs?: number;
}

async function defaultFetchAuthorizeRedirect(
  authorizeUrl: string,
  timeoutMs: number
): Promise<ExternalAiAuthorizeRedirectResponse> {
  const response = await fetch(authorizeUrl, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs)
  });
  await response.body?.cancel().catch(() => undefined);
  return {
    status: response.status,
    location: response.headers.get("location")
  };
}

function defaultSpawnCommand(
  binaryPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): ChildProcess {
  const invocation = buildExecutableInvocation(binaryPath, args, platform, env);
  return spawn(invocation.command, invocation.args, {
    env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
}

function classifyCodexFailure(output: string): "oauth-rejected" | "cli-failed" {
  return /invalid_client_metadata|invalid_request|registration failed|400 bad request/i.test(output)
    ? "oauth-rejected"
    : "cli-failed";
}

function evaluateTrust(trusted: ExternalAiTrustCheck): boolean {
  return typeof trusted === "function" ? trusted() : trusted;
}

function defaultReadTextFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function defaultWriteTextFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

interface ActiveCodexSession {
  child: ChildProcess;
  timer: ReturnType<typeof setTimeout>;
  retainTimer: ReturnType<typeof setTimeout> | null;
  requestId: string | null;
  exited: boolean;
  exitPromise: Promise<{ code: number | null; output: string }>;
}

export class DesktopExternalAiBridge {
  private readonly environment: ExternalAiEnvironment;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly inAppCodexOAuth: boolean;
  private readonly fetchAuthorizeRedirect: (authorizeUrl: string, timeoutMs: number) => Promise<ExternalAiAuthorizeRedirectResponse>;
  private readonly onAppFocusRequested: (() => void) | undefined;
  private readonly resolveBinary: (command: string) => string | null;
  private readonly pathExists: (targetPath: string) => boolean;
  private readonly readTextFile: (filePath: string) => string | null;
  private readonly writeTextFileAtomic: (filePath: string, content: string) => void;
  private readonly spawnCommand: (binaryPath: string, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;
  private readonly codexSettleMs: number;
  private readonly codexAuthUrlTimeoutMs: number;
  private readonly codexLifetimeMs: number;
  private readonly codexCompletionTimeoutMs: number;
  private activeCodexSession: ActiveCodexSession | null = null;

  constructor(deps: ExternalAiRuntimeDeps) {
    this.environment = deps.environment;
    this.platform = deps.platform ?? process.platform;
    this.baseEnv = deps.env ?? process.env;
    this.homeDir = deps.homeDir ?? os.homedir();
    this.openExternal = deps.openExternal;
    this.inAppCodexOAuth = deps.inAppCodexOAuth ?? true;
    this.fetchAuthorizeRedirect = deps.fetchAuthorizeRedirect ?? defaultFetchAuthorizeRedirect;
    this.onAppFocusRequested = deps.onAppFocusRequested;
    this.resolveBinary = deps.resolveExecutable ?? ((command: string) => resolveExecutableOnPath(command, {
      platform: this.platform,
      env: this.baseEnv,
      homeDir: this.homeDir
    }));
    this.pathExists = deps.pathExists ?? ((targetPath: string) => fs.existsSync(targetPath));
    this.readTextFile = deps.readTextFile ?? defaultReadTextFile;
    this.writeTextFileAtomic = deps.writeTextFileAtomic ?? defaultWriteTextFileAtomic;
    this.spawnCommand = deps.spawnDetachedCommand ?? ((binaryPath, args, env) => defaultSpawnCommand(binaryPath, args, env, this.platform));
    this.codexSettleMs = deps.codexSettleMs ?? CODEX_STARTUP_SETTLE_MS;
    this.codexAuthUrlTimeoutMs = deps.codexAuthUrlTimeoutMs ?? CODEX_AUTH_URL_TIMEOUT_MS;
    this.codexLifetimeMs = deps.codexLifetimeMs ?? CODEX_LOGIN_LIFETIME_MS;
    this.codexCompletionTimeoutMs = deps.codexCompletionTimeoutMs ?? CODEX_COMPLETION_TIMEOUT_MS;
  }

  private codexConfigPath(): string {
    const codexHome = this.baseEnv.CODEX_HOME?.trim();
    const pathAPI = this.platform === "win32" ? path.win32 : path.posix;
    return codexHome
      ? pathAPI.join(codexHome, "config.toml")
      : pathAPI.join(this.homeDir, ".codex", "config.toml");
  }

  private childEnv(): NodeJS.ProcessEnv {
    const sep = this.platform === "win32" ? ";" : ":";
    return {
      ...this.baseEnv,
      PATH: buildAugmentedPathEntries(this.platform, this.baseEnv, this.homeDir).join(sep)
    };
  }

  private hasAntigravity(): boolean {
    if (this.resolveBinary("agy") !== null) return true;
    const pathAPI = this.platform === "win32" ? path.win32 : path.posix;
    if (this.pathExists(pathAPI.join(this.homeDir, ".gemini", "config", "mcp_config.json"))
      || this.pathExists(pathAPI.join(this.homeDir, ".gemini", "antigravity"))) {
      return true;
    }
    if (this.platform === "darwin") {
      return this.pathExists("/Applications/Antigravity.app")
        || this.pathExists(path.join(this.homeDir, "Applications", "Antigravity.app"));
    }
    if (this.platform === "win32" && this.baseEnv.LOCALAPPDATA) {
      return this.pathExists(path.win32.join(this.baseEnv.LOCALAPPDATA, "Programs", "Antigravity", "Antigravity.exe"));
    }
    return false;
  }

  detectTools(trusted: ExternalAiTrustCheck): ExternalAiLocalToolsSnapshot {
    if (!evaluateTrust(trusted)) {
      return { codexCli: false, claudeCodeCli: false, antigravityApp: false };
    }
    return {
      codexCli: this.resolveBinary("codex") !== null,
      claudeCodeCli: this.resolveBinary("claude") !== null,
      antigravityApp: this.hasAntigravity()
    };
  }

  focusApp(trusted: ExternalAiTrustCheck): boolean {
    if (!evaluateTrust(trusted)) return false;
    this.onAppFocusRequested?.();
    return true;
  }

  async connectCodex(trusted: ExternalAiTrustCheck): Promise<ExternalAiConnectOutcome> {
    if (!evaluateTrust(trusted)) return { status: "unavailable" };
    const binary = this.resolveBinary("codex");
    if (binary === null) return { status: "not-installed" };

    this.stopActiveCodexChild();
    const mcpUrl = externalAiMcpUrl(this.environment);

    if (this.inAppCodexOAuth) {
      const configPath = this.codexConfigPath();
      const tomlState = ensureCodexJotmoConfigToml(this.readTextFile(configPath), mcpUrl);
      if (tomlState.kind === "custom") {
        return { status: "failed", code: "already-exists" };
      }
      if (tomlState.kind === "updated") {
        try {
          this.writeTextFileAtomic(configPath, tomlState.content);
        } catch {
          return { status: "failed", code: "cli-failed" };
        }
      }
      const inAppOutcome = await this.connectCodexNativeConsent(binary, trusted);
      if (inAppOutcome !== "unsupported-no-browser") {
        return inAppOutcome;
      }
      if (!evaluateTrust(trusted)) return { status: "unavailable" };
    }

    return await this.connectCodexExternalBrowser(binary, mcpUrl, trusted);
  }

  async waitCodexCompletion(
    trusted: ExternalAiTrustCheck,
    rawRequestId: unknown
  ): Promise<ExternalAiCodexWaitOutcome> {
    if (!evaluateTrust(trusted)) return { status: "unavailable" };
    if (typeof rawRequestId !== "string" || !GRANT_ID_RE.test(rawRequestId)) {
      return { status: "failed", code: "cli-failed" };
    }
    const session = this.activeCodexSession;
    if (!session || session.requestId !== rawRequestId) {
      return { status: "failed", code: "cli-failed" };
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      session.exitPromise.then(exit => ({ kind: "exited" as const, ...exit })),
      new Promise<{ kind: "timeout" }>(resolve => {
        timeoutHandle = setTimeout(() => resolve({ kind: "timeout" }), this.codexCompletionTimeoutMs);
        timeoutHandle.unref?.();
      })
    ]);
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);

    if (this.activeCodexSession === session) {
      this.stopActiveCodexChild();
    }
    if (!evaluateTrust(trusted)) return { status: "unavailable" };
    if (result.kind === "exited" && result.code === 0) {
      return { status: "connected" };
    }
    if (result.kind === "exited") {
      return { status: "failed", code: classifyCodexFailure(result.output) };
    }
    return { status: "failed", code: "cli-failed" };
  }

  cancelCodexConnect(trusted: ExternalAiTrustCheck, rawRequestId?: unknown): boolean {
    if (!evaluateTrust(trusted)) return false;
    const session = this.activeCodexSession;
    if (!session) return true;
    if (rawRequestId !== undefined) {
      if (typeof rawRequestId !== "string" || session.requestId !== rawRequestId) {
        return false;
      }
    }
    this.stopActiveCodexChild();
    return true;
  }

  private async connectCodexNativeConsent(
    binary: string,
    trusted: ExternalAiTrustCheck
  ): Promise<ExternalAiConnectOutcome | "unsupported-no-browser"> {
    const child = this.spawnCommand(binary, ["mcp", "login", "--no-browser", "jotmo"], this.childEnv());
    let output = "";
    let stdoutBuffer = "";
    let resolveExit!: (result: { code: number | null; output: string }) => void;
    const exitPromise = new Promise<{ code: number | null; output: string }>(resolve => {
      resolveExit = resolve;
    });
    const lifetimeTimer = setTimeout(() => {
      if (this.activeCodexSession?.child === child) {
        this.stopActiveCodexChild();
      }
    }, this.codexLifetimeMs);
    lifetimeTimer.unref?.();

    const session: ActiveCodexSession = {
      child,
      timer: lifetimeTimer,
      retainTimer: null,
      requestId: null,
      exited: false,
      exitPromise
    };
    this.activeCodexSession = session;

    const markExited = (code: number | null) => {
      if (session.exited) return;
      session.exited = true;
      clearTimeout(session.timer);
      resolveExit({ code, output });
      if (this.activeCodexSession === session) {
        if (session.requestId === null) {
          this.activeCodexSession = null;
        } else {
          // Retain the exited session briefly so waitCodexCompletion() can still read exit code 0
          // even if Codex completes token exchange before the renderer invokes waitCodexCompletion().
          session.retainTimer = setTimeout(() => {
            if (this.activeCodexSession === session) {
              this.activeCodexSession = null;
            }
          }, CODEX_EXITED_SESSION_RETAIN_MS);
          session.retainTimer.unref?.();
        }
      }
    };

    return await new Promise<ExternalAiConnectOutcome | "unsupported-no-browser">(resolve => {
      let settled = false;
      let urlCaptured = false;
      const finish = (outcome: ExternalAiConnectOutcome | "unsupported-no-browser") => {
        if (settled) return;
        settled = true;
        clearTimeout(urlTimer);
        resolve(outcome);
      };

      const urlTimer = setTimeout(() => {
        if (this.activeCodexSession === session) this.stopActiveCodexChild();
        finish({ status: "failed", code: "cli-failed" });
      }, this.codexAuthUrlTimeoutMs);
      urlTimer.unref?.();

      const beginNativeConsent = async (validated: {
        authorizeUrl: string;
        allowedOrigin: string;
        callbackPrefix: string;
      }) => {
        try {
          const response = await this.fetchAuthorizeRedirect(validated.authorizeUrl, this.codexAuthUrlTimeoutMs);
          if (this.activeCodexSession !== session || session.exited) {
            finish({ status: "failed", code: "cli-failed" });
            return;
          }
          if (!evaluateTrust(trusted)) {
            this.stopActiveCodexChild();
            finish({ status: "unavailable" });
            return;
          }
          if (response.status >= 300 && response.status < 400 && response.location) {
            const requestId = extractConsentRequestId(response.location, validated.allowedOrigin);
            if (requestId !== null) {
              session.requestId = requestId;
              finish({
                status: "awaiting-approval",
                requestId,
                callbackPrefix: validated.callbackPrefix
              });
              return;
            }
          }
          this.stopActiveCodexChild();
          finish({
            status: "failed",
            code: response.status === 400 ? "oauth-rejected" : "cli-failed"
          });
        } catch {
          if (this.activeCodexSession === session) this.stopActiveCodexChild();
          finish({ status: "failed", code: "cli-failed" });
        }
      };

      const inspectLine = (line: string) => {
        if (settled || urlCaptured) return;
        const trimmed = line.trim();
        if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) return;
        const validated = validateCodexAuthorizeUrl(trimmed, this.environment);
        if (validated === null) return;
        urlCaptured = true;
        clearTimeout(urlTimer);
        if (!evaluateTrust(trusted)) {
          if (this.activeCodexSession === session) this.stopActiveCodexChild();
          finish({ status: "unavailable" });
          return;
        }
        void beginNativeConsent(validated);
      };

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const text = String(chunk);
        if (output.length < MAX_STDERR_BYTES) {
          output += text.slice(0, MAX_STDERR_BYTES - output.length);
        }
        stdoutBuffer += text;
        let idx = stdoutBuffer.indexOf("\n");
        while (idx !== -1) {
          inspectLine(stdoutBuffer.slice(0, idx));
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          idx = stdoutBuffer.indexOf("\n");
        }
        if (!urlCaptured && stdoutBuffer.length > 0 && /redirect_uri=/.test(stdoutBuffer)) {
          inspectLine(stdoutBuffer);
        }
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (output.length >= MAX_STDERR_BYTES) return;
        output += String(chunk).slice(0, MAX_STDERR_BYTES - output.length);
      });

      child.once("error", () => {
        markExited(1);
        if (this.activeCodexSession === session) this.stopActiveCodexChild();
        finish({ status: "failed", code: "cli-failed" });
      });

      child.once("exit", code => {
        markExited(code);
        if (!settled) {
          if (code !== 0 && /unexpected argument ['"`]?--no-browser/i.test(output)) {
            finish("unsupported-no-browser");
            return;
          }
          finish({ status: "failed", code: classifyCodexFailure(output) });
        }
      });
    });
  }

  private async connectCodexExternalBrowser(
    binary: string,
    mcpUrl: string,
    trusted: ExternalAiTrustCheck
  ): Promise<ExternalAiConnectOutcome> {
    const child = this.spawnCommand(binary, ["mcp", "add", "jotmo", "--url", mcpUrl], this.childEnv());

    let output = "";
    const collect = (chunk: Buffer | string) => {
      if (output.length >= MAX_STDERR_BYTES) return;
      output += String(chunk).slice(0, MAX_STDERR_BYTES - output.length);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    let resolveExit!: (result: { code: number | null; output: string }) => void;
    const exitPromise = new Promise<{ code: number | null; output: string }>(resolve => {
      resolveExit = resolve;
    });
    const lifetimeTimer = setTimeout(() => {
      if (this.activeCodexSession?.child === child) {
        this.stopActiveCodexChild();
      }
    }, this.codexLifetimeMs);
    lifetimeTimer.unref?.();
    const session: ActiveCodexSession = {
      child,
      timer: lifetimeTimer,
      retainTimer: null,
      requestId: null,
      exited: false,
      exitPromise
    };
    this.activeCodexSession = session;

    return await new Promise<ExternalAiConnectOutcome>(resolve => {
      let settled = false;
      const finish = (outcome: ExternalAiConnectOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(settleTimer);
        resolve(outcome);
      };
      const settleTimer = setTimeout(() => finish({ status: "launched" }), this.codexSettleMs);
      settleTimer.unref?.();

      child.once("error", () => {
        session.exited = true;
        resolveExit({ code: 1, output });
        if (this.activeCodexSession === session) this.stopActiveCodexChild();
        finish({ status: "failed", code: "cli-failed" });
      });
      child.once("exit", code => {
        session.exited = true;
        resolveExit({ code, output });
        if (this.activeCodexSession === session) {
          clearTimeout(session.timer);
          this.activeCodexSession = null;
        }
        if (code === 0) {
          if (evaluateTrust(trusted)) {
            this.onAppFocusRequested?.();
          }
          finish({ status: "launched" });
          return;
        }
        finish({ status: "failed", code: classifyCodexFailure(output) });
      });
    });
  }

  async openClaudeConnectors(trusted: ExternalAiTrustCheck): Promise<ExternalAiConnectOutcome> {
    if (!evaluateTrust(trusted)) return { status: "unavailable" };
    try {
      await this.openExternal(CLAUDE_CONNECTORS_URL);
      return { status: "launched" };
    } catch {
      return { status: "unavailable" };
    }
  }

  dispose(): void {
    this.stopActiveCodexChild();
  }

  private stopActiveCodexChild(): void {
    const active = this.activeCodexSession;
    if (!active) return;
    this.activeCodexSession = null;
    clearTimeout(active.timer);
    if (active.retainTimer !== null) clearTimeout(active.retainTimer);
    if (!active.exited) {
      try {
        active.child.kill();
      } catch {
        // Child already exited.
      }
    }
  }
}
