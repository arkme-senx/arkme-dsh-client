import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ExternalAiEnvironment = "prod" | "test";

export interface ExternalAiLocalToolsSnapshot {
  codexCli: boolean;
  claudeCodeCli: boolean;
  antigravityApp: boolean;
  todayApp: boolean;
  codexMcpUrl: string;
}

export type ExternalAiConnectOutcome =
  | { status: "awaiting-approval"; requestId: string; callbackPrefix: string; sessionId?: string }
  | { status: "launched"; sessionId?: string }
  | { status: "not-installed" }
  | { status: "failed"; code: "oauth-rejected" | "cli-failed" | "already-exists" }
  | { status: "unavailable" };

export type ExternalAiCodexWaitOutcome =
  | { status: "connected" }
  | { status: "failed"; code: "oauth-rejected" | "cli-failed" }
  | { status: "unavailable" };

export interface ExternalAiLiveTrustGuard {
  isValid: () => boolean;
  signal?: AbortSignal;
  watchInvalidation?: (onInvalidated: () => void) => () => void;
}

export type ExternalAiTrustCheck = boolean | (() => boolean) | ExternalAiLiveTrustGuard;

const MCP_URLS: Record<ExternalAiEnvironment, string> = {
  prod: "https://openapi.jotmo.cc/mcp",
  test: "https://jotmo-openapi.senguo.me/mcp"
};

const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";
const TODAY_CONNECTOR_URL = "today://connectors/jiwo/credentials";
const CODEX_STARTUP_SETTLE_MS = 1_200;
const CODEX_AUTH_URL_TIMEOUT_MS = 10_000;
const CODEX_LOGIN_LIFETIME_MS = 300_000;
const CODEX_COMPLETION_TIMEOUT_MS = 15_000;
const CODEX_EXITED_SESSION_RETAIN_MS = 60_000;
const MAX_STDERR_BYTES = 2_048;
const MAX_STDOUT_LINE_BUFFER_BYTES = 16_384;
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

function stripTomlLineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\"") inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

interface TomlScanState {
  multiline: "\"\"\"" | "'''" | null;
  bracketDepth: number;
}

function scanTomlValueDelimiters(
  text: string,
  initial: TomlScanState
): { multiline: "\"\"\"" | "'''" | null; bracketDepth: number; valid: boolean } {
  let state = initial.multiline;
  let bracketDepth = initial.bracketDepth;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (state === "\"\"\"") {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (text.startsWith("\"\"\"", i)) {
        state = null;
        i += 2;
      }
      continue;
    }
    if (state === "'''") {
      if (text.startsWith("'''", i)) {
        state = null;
        i += 2;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "#") break;
    if (text.startsWith("\"\"\"", i)) {
      state = "\"\"\"";
      i += 2;
      continue;
    }
    if (text.startsWith("'''", i)) {
      state = "'''";
      i += 2;
      continue;
    }
    if (ch === "\"") inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") bracketDepth += 1;
    else if (ch === "]" || ch === "}") {
      bracketDepth -= 1;
      if (bracketDepth < 0) return { multiline: state, bracketDepth, valid: false };
    }
  }
  if (inSingle || inDouble) {
    return { multiline: state, bracketDepth, valid: false };
  }
  return { multiline: state, bracketDepth, valid: true };
}

function parseTomlDottedKey(rawKey: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = rawKey.length;
  const skipWs = () => {
    while (i < len && (rawKey[i] === " " || rawKey[i] === "\t")) i++;
  };
  skipWs();
  if (i >= len) return null;

  while (i < len) {
    skipWs();
    const ch = rawKey[i];
    if (ch === "\"") {
      i++;
      let value = "";
      let closed = false;
      while (i < len) {
        const c = rawKey[i]!;
        if (c === "\\") {
          i++;
          if (i >= len) return null;
          const esc = rawKey[i]!;
          if (esc === "\"" || esc === "\\") value += esc;
          else return null;
          i++;
        } else if (c === "\"") {
          i++;
          closed = true;
          break;
        } else {
          value += c;
          i++;
        }
      }
      if (!closed) return null;
      segments.push(value);
    } else if (ch === "'") {
      i++;
      const start = i;
      while (i < len && rawKey[i] !== "'") i++;
      if (i >= len) return null;
      segments.push(rawKey.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(rawKey[i]!)) i++;
      if (i === start) return null;
      segments.push(rawKey.slice(start, i));
    }
    skipWs();
    if (i >= len) break;
    if (rawKey[i] !== ".") return null;
    i++;
  }
  return segments.length > 0 ? segments : null;
}

function parseTomlTableHeader(line: string): { isArray: boolean; path: string[] } | null {
  const withoutComment = stripTomlLineComment(line).trim();
  if (!withoutComment.startsWith("[")) return null;
  if (withoutComment.startsWith("[[")) {
    if (!withoutComment.endsWith("]]")) return null;
    const inner = withoutComment.slice(2, -2);
    const parsed = parseTomlDottedKey(inner);
    return parsed ? { isArray: true, path: parsed } : null;
  }
  if (!withoutComment.endsWith("]")) return null;
  const inner = withoutComment.slice(1, -1);
  const parsed = parseTomlDottedKey(inner);
  return parsed ? { isArray: false, path: parsed } : null;
}

function parseTomlSimpleStringValue(rawValue: string): string | null {
  const trimmed = stripTomlLineComment(rawValue).trim();
  if (trimmed.startsWith("\"\"\"") || trimmed.startsWith("'''")) return null;
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    if (inner.includes("\\") || inner.includes("\"")) return null;
    return inner;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    if (inner.includes("'")) return null;
    return inner;
  }
  return null;
}

function parseTomlKeyAssignment(line: string): { key: string[]; rawValue: string } | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("[")) return null;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let eqIndex = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "#") break;
    if (ch === "\"") inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") {
      eqIndex = i;
      break;
    }
  }
  if (eqIndex <= 0) return null;
  const key = parseTomlDottedKey(trimmed.slice(0, eqIndex));
  if (!key) return null;
  const rawValue = trimmed.slice(eqIndex + 1).trim();
  if (rawValue === "" || rawValue.startsWith("#")) return null;
  return { key, rawValue };
}

export function ensureCodexJotmoConfigToml(
  rawToml: string | null,
  targetUrl: string,
  allowedOfficialUrls: readonly string[] = Object.values(MCP_URLS),
  validateOutput = true
): CodexConfigTomlResult {
  const newline = rawToml !== null && rawToml.includes("\r\n") ? "\r\n" : "\n";
  const normalized = (rawToml ?? "").replace(/\r\n/g, "\n");
  const lines = normalized === "" ? [] : normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  let scanState: TomlScanState = { multiline: null, bracketDepth: 0 };
  let currentTable: string[] = [];
  const jotmoSections: Array<{ startLine: number; endLine: number; headerLine: string }> = [];
  let openJotmoIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (scanState.multiline !== null || scanState.bracketDepth > 0) {
      const nextScan = scanTomlValueDelimiters(line, scanState);
      if (!nextScan.valid) return { kind: "custom" };
      scanState = { multiline: nextScan.multiline, bracketDepth: nextScan.bracketDepth };
      continue;
    }

    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    if (trimmed.startsWith("[")) {
      const header = parseTomlTableHeader(line);
      if (header === null) return { kind: "custom" };
      if (openJotmoIndex !== -1) {
        jotmoSections[openJotmoIndex]!.endLine = i;
        openJotmoIndex = -1;
      }
      currentTable = header.path;
      // Reject [[mcp_servers]] array-of-tables parent conflict, [[mcp_servers.jotmo]], or [mcp_servers.jotmo.*] subtables.
      const isMcpServersArray = header.path.length === 1 && header.path[0] === "mcp_servers" && header.isArray;
      const isJotmoRoot = header.path.length === 2 && header.path[0] === "mcp_servers" && header.path[1] === "jotmo";
      const isJotmoChild = header.path.length > 2 && header.path[0] === "mcp_servers" && header.path[1] === "jotmo";
      if (isMcpServersArray || isJotmoChild || (isJotmoRoot && header.isArray)) {
        return { kind: "custom" };
      }
      if (isJotmoRoot) {
        jotmoSections.push({ startLine: i, endLine: lines.length, headerLine: line });
        openJotmoIndex = jotmoSections.length - 1;
      }
      continue;
    }

    const assignment = parseTomlKeyAssignment(line);
    if (assignment === null || assignment.rawValue === "") return { kind: "custom" };
    const fullPath = [...currentTable, ...assignment.key];
    // Reject parent mcp_servers = { ... } / scalar / array conflicts (TOML forbids appending [mcp_servers.jotmo] after inline table or scalar).
    if (fullPath.length === 1 && fullPath[0] === "mcp_servers") {
      return { kind: "custom" };
    }
    // Reject inline/dotted jotmo declarations outside a dedicated [mcp_servers.jotmo] table.
    if (openJotmoIndex === -1 && fullPath.length >= 2 && fullPath[0] === "mcp_servers" && fullPath[1] === "jotmo") {
      return { kind: "custom" };
    }
    const nextScan = scanTomlValueDelimiters(assignment.rawValue, scanState);
    if (!nextScan.valid) return { kind: "custom" };
    scanState = { multiline: nextScan.multiline, bracketDepth: nextScan.bracketDepth };
  }

  // Malformed TOML with an unclosed multiline string, array, or inline table must never be modified.
  if (scanState.multiline !== null || scanState.bracketDepth !== 0) return { kind: "custom" };
  if (openJotmoIndex !== -1) {
    jotmoSections[openJotmoIndex]!.endLine = lines.length;
  }

  let candidateContent: string;
  if (jotmoSections.length === 0) {
    const trimmedEnd = normalized.trimEnd();
    const block = `[mcp_servers.jotmo]\nurl = "${targetUrl}"\n`;
    const next = trimmedEnd === "" ? block : `${trimmedEnd}\n\n${block}`;
    candidateContent = newline === "\r\n" ? next.replace(/\n/g, "\r\n") : next;
  } else {
    if (jotmoSections.length > 1) return { kind: "custom" };

    const section = jotmoSections[0]!;
    let urlLineIndex = -1;
    let existingUrl: string | null = null;
    for (let i = section.startLine + 1; i < section.endLine; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const assignment = parseTomlKeyAssignment(line);
      if (assignment === null || assignment.key.length !== 1 || assignment.key[0] !== "url") {
        return { kind: "custom" };
      }
      if (urlLineIndex !== -1) return { kind: "custom" };
      const parsedUrl = parseTomlSimpleStringValue(assignment.rawValue);
      if (parsedUrl === null) return { kind: "custom" };
      urlLineIndex = i;
      existingUrl = parsedUrl.trim();
    }

    if (urlLineIndex === -1 || existingUrl === null) return { kind: "custom" };
    if (existingUrl === targetUrl) return { kind: "unchanged" };
    if (!allowedOfficialUrls.includes(existingUrl)) return { kind: "custom" };

    const nextLines = [...lines];
    nextLines[urlLineIndex] = `url = "${targetUrl}"`;
    const merged = `${nextLines.join("\n")}\n`;
    candidateContent = newline === "\r\n" ? merged.replace(/\n/g, "\r\n") : merged;
  }

  // Re-validate the full updated TOML before permitting any disk write.
  if (validateOutput) {
    const verification = ensureCodexJotmoConfigToml(candidateContent, targetUrl, allowedOfficialUrls, false);
    if (verification.kind !== "unchanged") return { kind: "custom" };
  }
  return { kind: "updated", content: candidateContent };
}

export function validateCodexAuthorizeUrl(
  rawUrl: string,
  environment: ExternalAiEnvironment,
  openApiBaseUrl?: string
): { authorizeUrl: string; allowedOrigin: string; callbackPrefix: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const expectedOrigin = new URL(externalAiMcpUrl(environment, openApiBaseUrl)).origin;
  if (parsed.origin !== expectedOrigin || parsed.pathname !== "/oauth/authorize") {
    return null;
  }
  if (parsed.searchParams.get("response_type") !== "code") return null;
  const clientId = parsed.searchParams.get("client_id")?.trim() ?? "";
  const challenge = parsed.searchParams.get("code_challenge")?.trim() ?? "";
  const challengeMethod = parsed.searchParams.get("code_challenge_method")?.trim() ?? "";
  if (clientId === "" || challenge === "" || challengeMethod !== "S256") return null;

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
  if (
    redirect.protocol !== "http:"
    || !isLoopback
    || redirect.port === ""
    || !/^\d+$/.test(redirect.port)
    || redirect.username !== ""
    || redirect.password !== ""
    || redirect.search !== ""
    || redirect.hash !== ""
    || !redirect.pathname.startsWith("/callback")
  ) {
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

export function externalAiMcpUrl(environment: ExternalAiEnvironment, openApiBaseUrl?: string): string {
  const custom = openApiBaseUrl?.trim();
  if (custom) {
    try {
      const parsed = new URL(custom);
      if (parsed.protocol === "https:" && parsed.username === "" && parsed.password === "") {
        return new URL("/mcp", parsed.origin).href;
      }
    } catch {
      // Fall back to canonical environment URL.
    }
  }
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

function quoteWin32CmdToken(token: string): string {
  // Reject characters that cmd.exe treats as command separators or variable expansion even inside quotes.
  if (/[\r\n"&|<>^%!]/.test(token)) {
    throw new Error("Unsafe Windows command token");
  }
  return `"${token}"`;
}

export function buildExecutableInvocation(
  binaryPath: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)) {
    const commandLine = [quoteWin32CmdToken(binaryPath), ...args.map(quoteWin32CmdToken)].join(" ");
    return {
      command: env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true
    };
  }
  return { command: binaryPath, args: [...args] };
}

export interface ExternalAiRuntimeDeps {
  environment: ExternalAiEnvironment;
  openApiBaseUrl?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  openExternal: (url: string) => Promise<void>;
  inAppCodexOAuth?: boolean;
  fetchAuthorizeRedirect?: (
    authorizeUrl: string,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<ExternalAiAuthorizeRedirectResponse>;
  killProcessTree?: (pid: number) => Promise<boolean> | boolean;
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
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ExternalAiAuthorizeRedirectResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(authorizeUrl, {
    method: "GET",
    redirect: "manual",
    signal: combined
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
    windowsHide: true,
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  });
}

function defaultKillWin32ProcessTree(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(false);
  return new Promise(resolve => {
    try {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 4_000 }, error => {
        resolve(!error);
      });
    } catch {
      resolve(false);
    }
  });
}

function classifyCodexFailure(output: string): "oauth-rejected" | "cli-failed" {
  return /invalid_client_metadata|invalid_request|registration failed|400 bad request/i.test(output)
    ? "oauth-rejected"
    : "cli-failed";
}

function normalizeTrust(trusted: ExternalAiTrustCheck): ExternalAiLiveTrustGuard {
  if (typeof trusted === "boolean") return { isValid: () => trusted };
  if (typeof trusted === "function") return { isValid: trusted };
  return trusted;
}

function evaluateTrust(trusted: ExternalAiTrustCheck): boolean {
  const guard = normalizeTrust(trusted);
  return guard.isValid() && guard.signal?.aborted !== true;
}

export function defaultReadTextFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function defaultWriteTextFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tempPath, 0o600);
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

interface ActiveCodexSession {
  sessionId: string;
  child: ChildProcess;
  timer: ReturnType<typeof setTimeout>;
  retainTimer: ReturnType<typeof setTimeout> | null;
  abortController: AbortController;
  stopWatchingTrust: (() => void) | null;
  requestId: string | null;
  exited: boolean;
  exitPromise: Promise<{ code: number | null; output: string }>;
}

export class DesktopExternalAiBridge {
  private readonly environment: ExternalAiEnvironment;
  private readonly openApiBaseUrl: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly inAppCodexOAuth: boolean;
  private readonly fetchAuthorizeRedirect: (
    authorizeUrl: string,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<ExternalAiAuthorizeRedirectResponse>;
  private readonly killProcessTree: ((pid: number) => Promise<boolean> | boolean) | undefined;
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
  private codexAttemptSeq = 0;

  constructor(deps: ExternalAiRuntimeDeps) {
    this.environment = deps.environment;
    this.openApiBaseUrl = deps.openApiBaseUrl;
    this.platform = deps.platform ?? process.platform;
    this.baseEnv = deps.env ?? process.env;
    this.homeDir = deps.homeDir ?? os.homedir();
    this.openExternal = deps.openExternal;
    this.inAppCodexOAuth = deps.inAppCodexOAuth ?? true;
    this.fetchAuthorizeRedirect = deps.fetchAuthorizeRedirect ?? defaultFetchAuthorizeRedirect;
    this.killProcessTree = deps.killProcessTree ?? (this.platform === "win32" ? defaultKillWin32ProcessTree : undefined);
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

  private hasTodayApp(): boolean {
    if (this.platform === "darwin") {
      return this.pathExists("/Applications/Today.app")
        || this.pathExists(path.posix.join(this.homeDir, "Applications", "Today.app"));
    }
    if (this.platform === "win32" && this.baseEnv.LOCALAPPDATA) {
      return this.pathExists(path.win32.join(this.baseEnv.LOCALAPPDATA, "Programs", "Today", "Today.exe"))
        || this.pathExists(path.win32.join(this.baseEnv.LOCALAPPDATA, "Programs", "today", "Today.exe"));
    }
    return false;
  }

  detectTools(trusted: ExternalAiTrustCheck): ExternalAiLocalToolsSnapshot {
    const codexMcpUrl = externalAiMcpUrl(this.environment, this.openApiBaseUrl);
    if (!evaluateTrust(trusted)) {
      return { codexCli: false, claudeCodeCli: false, antigravityApp: false, todayApp: false, codexMcpUrl };
    }
    return {
      codexCli: this.resolveBinary("codex") !== null,
      claudeCodeCli: this.resolveBinary("claude") !== null,
      antigravityApp: this.hasAntigravity(),
      todayApp: this.hasTodayApp(),
      codexMcpUrl
    };
  }

  focusApp(trusted: ExternalAiTrustCheck): boolean {
    if (!evaluateTrust(trusted)) return false;
    this.onAppFocusRequested?.();
    return true;
  }

  async connectCodex(trusted: ExternalAiTrustCheck): Promise<ExternalAiConnectOutcome> {
    const guard = normalizeTrust(trusted);
    if (!evaluateTrust(guard)) return { status: "unavailable" };
    const binary = this.resolveBinary("codex");
    if (binary === null) return { status: "not-installed" };

    const attemptSeq = ++this.codexAttemptSeq;
    this.stopActiveCodexChild();
    const mcpUrl = externalAiMcpUrl(this.environment, this.openApiBaseUrl);

    if (this.inAppCodexOAuth) {
      const configPath = this.codexConfigPath();
      let existingRaw: string | null;
      try {
        existingRaw = this.readTextFile(configPath);
      } catch {
        return { status: "failed", code: "cli-failed" };
      }
      const allowedUrls = [...new Set([mcpUrl, ...Object.values(MCP_URLS)])];
      const tomlState = ensureCodexJotmoConfigToml(existingRaw, mcpUrl, allowedUrls);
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
      const inAppOutcome = await this.connectCodexNativeConsent(binary, guard, attemptSeq);
      if (this.codexAttemptSeq !== attemptSeq) {
        return { status: "unavailable" };
      }
      if (inAppOutcome !== "unsupported-no-browser") {
        return inAppOutcome;
      }
      if (!evaluateTrust(guard)) return { status: "unavailable" };
    }

    if (this.codexAttemptSeq !== attemptSeq || !evaluateTrust(guard)) {
      return { status: "unavailable" };
    }
    return await this.connectCodexExternalBrowser(binary, mcpUrl, guard, attemptSeq);
  }

  async waitCodexCompletion(
    trusted: ExternalAiTrustCheck,
    rawRequestId: unknown
  ): Promise<ExternalAiCodexWaitOutcome> {
    const guard = normalizeTrust(trusted);
    if (!evaluateTrust(guard)) return { status: "unavailable" };
    if (typeof rawRequestId !== "string" || !GRANT_ID_RE.test(rawRequestId)) {
      return { status: "failed", code: "cli-failed" };
    }
    const session = this.activeCodexSession;
    if (!session || session.requestId !== rawRequestId) {
      return { status: "failed", code: "cli-failed" };
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const result = await Promise.race([
      session.exitPromise.then(exit => ({ kind: "exited" as const, ...exit })),
      new Promise<{ kind: "timeout" }>(resolve => {
        timeoutHandle = setTimeout(() => resolve({ kind: "timeout" }), this.codexCompletionTimeoutMs);
        timeoutHandle.unref?.();
      }),
      new Promise<{ kind: "aborted" }>(resolve => {
        if (guard.signal?.aborted) {
          resolve({ kind: "aborted" });
          return;
        }
        onAbort = () => resolve({ kind: "aborted" });
        guard.signal?.addEventListener("abort", onAbort, { once: true });
      })
    ]);
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (onAbort !== undefined) guard.signal?.removeEventListener("abort", onAbort);

    if (this.activeCodexSession === session) {
      this.stopActiveCodexChild();
    }
    if (result.kind === "aborted" || !evaluateTrust(guard)) return { status: "unavailable" };
    if (result.kind === "exited" && result.code === 0) {
      return { status: "connected" };
    }
    if (result.kind === "exited") {
      return { status: "failed", code: classifyCodexFailure(result.output) };
    }
    return { status: "failed", code: "cli-failed" };
  }

  cancelCodexConnect(trusted: ExternalAiTrustCheck, rawId?: unknown): boolean {
    if (!evaluateTrust(trusted)) return false;
    const session = this.activeCodexSession;
    if (!session) {
      if (rawId === undefined) this.codexAttemptSeq += 1;
      return true;
    }
    if (rawId !== undefined) {
      if (typeof rawId !== "string" || (session.requestId !== rawId && session.sessionId !== rawId)) {
        return false;
      }
    }
    this.codexAttemptSeq += 1;
    this.stopActiveCodexChild();
    return true;
  }

  private bindSessionTrustInvalidation(session: ActiveCodexSession, guard: ExternalAiLiveTrustGuard, onInvalidated?: () => void): void {
    const cleanups: Array<() => void> = [];
    const invalidate = () => {
      if (this.activeCodexSession === session) {
        this.stopActiveCodexChild();
      }
      onInvalidated?.();
    };
    if (guard.signal) {
      if (guard.signal.aborted) {
        invalidate();
        return;
      }
      guard.signal.addEventListener("abort", invalidate, { once: true });
      cleanups.push(() => guard.signal?.removeEventListener("abort", invalidate));
    }
    if (guard.watchInvalidation) {
      const stopWatch = guard.watchInvalidation(invalidate);
      cleanups.push(stopWatch);
    }
    session.stopWatchingTrust = () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    };
  }

  private async connectCodexNativeConsent(
    binary: string,
    guard: ExternalAiLiveTrustGuard,
    attemptSeq: number
  ): Promise<ExternalAiConnectOutcome | "unsupported-no-browser"> {
    if (this.codexAttemptSeq !== attemptSeq || !evaluateTrust(guard)) {
      return { status: "unavailable" };
    }
    let child: ChildProcess;
    try {
      child = this.spawnCommand(binary, ["mcp", "login", "--no-browser", "jotmo"], this.childEnv());
    } catch {
      return { status: "failed", code: "cli-failed" };
    }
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
      sessionId: randomUUID(),
      child,
      timer: lifetimeTimer,
      retainTimer: null,
      abortController: new AbortController(),
      stopWatchingTrust: null,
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
          session.stopWatchingTrust?.();
          session.stopWatchingTrust = null;
          this.activeCodexSession = null;
        } else {
          // Retain exited session briefly so waitCodexCompletion() still observes exit code 0
          // even when Codex completes token exchange before renderer invokes waitCodexCompletion().
          session.retainTimer = setTimeout(() => {
            if (this.activeCodexSession === session) {
              session.stopWatchingTrust?.();
              session.stopWatchingTrust = null;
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

      this.bindSessionTrustInvalidation(session, guard, () => {
        finish({ status: "unavailable" });
      });
      if (settled) return;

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
          const response = await this.fetchAuthorizeRedirect(
            validated.authorizeUrl,
            this.codexAuthUrlTimeoutMs,
            session.abortController.signal
          );
          if (this.codexAttemptSeq !== attemptSeq || this.activeCodexSession !== session || session.exited) {
            finish(this.codexAttemptSeq === attemptSeq && evaluateTrust(guard) ? { status: "failed", code: "cli-failed" } : { status: "unavailable" });
            return;
          }
          if (!evaluateTrust(guard)) {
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
                callbackPrefix: validated.callbackPrefix,
                sessionId: session.sessionId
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
          finish(evaluateTrust(guard) ? { status: "failed", code: "cli-failed" } : { status: "unavailable" });
        }
      };

      const inspectCompleteLine = (line: string) => {
        if (settled || urlCaptured) return;
        const trimmed = line.trim();
        if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) return;
        const validated = validateCodexAuthorizeUrl(trimmed, this.environment, this.openApiBaseUrl);
        if (validated === null) return;
        urlCaptured = true;
        clearTimeout(urlTimer);
        if (!evaluateTrust(guard)) {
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
        if (urlCaptured) return;
        stdoutBuffer += text;
        let idx = stdoutBuffer.indexOf("\n");
        while (idx !== -1) {
          inspectCompleteLine(stdoutBuffer.slice(0, idx));
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          idx = stdoutBuffer.indexOf("\n");
        }
        if (stdoutBuffer.length > MAX_STDOUT_LINE_BUFFER_BYTES) {
          stdoutBuffer = stdoutBuffer.slice(-MAX_STDOUT_LINE_BUFFER_BYTES);
        }
      });

      child.stdout?.once("end", () => {
        if (!urlCaptured && stdoutBuffer.length > 0) {
          inspectCompleteLine(stdoutBuffer);
          stdoutBuffer = "";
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
        if (!urlCaptured && stdoutBuffer.length > 0) {
          inspectCompleteLine(stdoutBuffer);
          stdoutBuffer = "";
        }
        markExited(code);
        if (!settled) {
          if (this.codexAttemptSeq !== attemptSeq) {
            finish({ status: "unavailable" });
            return;
          }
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
    guard: ExternalAiLiveTrustGuard,
    attemptSeq: number
  ): Promise<ExternalAiConnectOutcome> {
    if (this.codexAttemptSeq !== attemptSeq || !evaluateTrust(guard)) {
      return { status: "unavailable" };
    }
    let child: ChildProcess;
    try {
      child = this.spawnCommand(binary, ["mcp", "add", "jotmo", "--url", mcpUrl], this.childEnv());
    } catch {
      return { status: "failed", code: "cli-failed" };
    }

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
      sessionId: randomUUID(),
      child,
      timer: lifetimeTimer,
      retainTimer: null,
      abortController: new AbortController(),
      stopWatchingTrust: null,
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

      this.bindSessionTrustInvalidation(session, guard, () => {
        finish({ status: "unavailable" });
      });
      if (settled) return;

      const settleTimer = setTimeout(() => finish({ status: "launched", sessionId: session.sessionId }), this.codexSettleMs);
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
          session.stopWatchingTrust?.();
          session.stopWatchingTrust = null;
          this.activeCodexSession = null;
        }
        if (this.codexAttemptSeq !== attemptSeq) {
          finish({ status: "unavailable" });
          return;
        }
        if (code === 0) {
          if (evaluateTrust(guard)) {
            this.onAppFocusRequested?.();
          }
          finish({ status: "launched", sessionId: session.sessionId });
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

  async openTodayConnector(trusted: ExternalAiTrustCheck): Promise<ExternalAiConnectOutcome> {
    if (!evaluateTrust(trusted)) return { status: "unavailable" };
    if (this.environment !== "prod" || externalAiMcpUrl(this.environment, this.openApiBaseUrl) !== MCP_URLS.prod) {
      return { status: "unavailable" };
    }
    try {
      await this.openExternal(TODAY_CONNECTOR_URL);
      return { status: "launched" };
    } catch {
      return { status: "not-installed" };
    }
  }

  dispose(): void {
    this.codexAttemptSeq += 1;
    this.stopActiveCodexChild();
  }

  private stopActiveCodexChild(): void {
    const active = this.activeCodexSession;
    if (!active) return;
    this.activeCodexSession = null;
    clearTimeout(active.timer);
    if (active.retainTimer !== null) clearTimeout(active.retainTimer);
    active.stopWatchingTrust?.();
    active.stopWatchingTrust = null;
    if (!active.abortController.signal.aborted) {
      active.abortController.abort();
    }
    if (!active.exited) {
      const pid = active.child.pid;
      if (this.killProcessTree && typeof pid === "number") {
        // Wait for process tree termination (e.g. taskkill /T /F on Windows) BEFORE falling back to child.kill(),
        // preventing wrapper-exit races that would orphan real grandchild CLI processes.
        let fellBack = false;
        const fallbackKill = () => {
          if (fellBack || active.exited) return;
          fellBack = true;
          try {
            active.child.kill();
          } catch {
            // Child already exited.
          }
        };
        const fallbackTimer = setTimeout(fallbackKill, 4_500);
        fallbackTimer.unref?.();
        let killPromise: Promise<boolean>;
        try {
          killPromise = Promise.resolve(this.killProcessTree(pid));
        } catch {
          killPromise = Promise.resolve(false);
        }
        void killPromise
          .then(killed => {
            clearTimeout(fallbackTimer);
            if (!killed && !active.exited) fallbackKill();
          })
          .catch(() => {
            clearTimeout(fallbackTimer);
            fallbackKill();
          });
      } else {
        try {
          active.child.kill();
        } catch {
          // Child already exited.
        }
      }
    }
  }
}
