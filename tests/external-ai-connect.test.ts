import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  buildAugmentedPathEntries,
  buildExecutableInvocation,
  DesktopExternalAiBridge,
  ensureCodexJotmoConfigToml,
  extractConsentRequestId,
  resolveExecutableOnPath,
  validateCodexAuthorizeUrl
} from "../src/external-ai-connect.js";

class FakeChildProcess extends EventEmitter {
  pid = 4242;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

describe("DesktopExternalAiBridge", () => {
  it("resolves executables across platforms including directories with spaces and quotes win32 .cmd safely", () => {
    const unixPath = resolveExecutableOnPath("codex", {
      platform: "darwin",
      env: { PATH: "/Users/test user/bin:/usr/bin" },
      homeDir: "/Users/test user",
      isExecutable: target => target === "/Users/test user/bin/codex"
    });
    expect(unixPath).toBe("/Users/test user/bin/codex");

    const winPath = resolveExecutableOnPath("codex", {
      platform: "win32",
      env: { PATH: "C:\\Program Files\\Codex", APPDATA: "C:\\Users\\Alice Smith\\AppData\\Roaming" },
      homeDir: "C:\\Users\\Alice Smith",
      isExecutable: target => target === "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd"
    });
    expect(winPath).toBe("C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd");

    expect(buildExecutableInvocation("/opt/homebrew/bin/codex", ["mcp", "add"], "darwin")).toEqual({
      command: "/opt/homebrew/bin/codex",
      args: ["mcp", "add"]
    });
    expect(buildExecutableInvocation("C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd", ["mcp", "login", "--no-browser", "jotmo"], "win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" })).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd" "mcp" "login" "--no-browser" "jotmo""'],
      windowsVerbatimArguments: true
    });
    expect(() => buildExecutableInvocation("C:\\bad&evil\\codex.cmd", ["mcp"], "win32")).toThrow();
    expect(buildAugmentedPathEntries("darwin", { PATH: "/usr/bin" }, "/Users/alice")).toContain("/opt/homebrew/bin");
  });

  it("denies untrusted callers and binds environment strictly in main process", async () => {
    const openExternal = vi.fn(async () => {});
    const spawnDetachedCommand = vi.fn();
    const bridge = new DesktopExternalAiBridge({
      environment: "prod",
      openExternal,
      resolveExecutable: () => "/opt/homebrew/bin/codex",
      pathExists: () => true,
      spawnDetachedCommand
    });

    expect(bridge.detectTools(false)).toEqual({
      codexCli: false,
      claudeCodeCli: false,
      antigravityApp: false,
      todayApp: false,
      codexMcpUrl: "https://openapi.jotmo.cc/mcp"
    });
    await expect(bridge.connectCodex(false)).resolves.toEqual({ status: "unavailable" });
    await expect(bridge.connectCodex(() => false)).resolves.toEqual({ status: "unavailable" });
    await expect(bridge.openClaudeConnectors(false)).resolves.toEqual({ status: "unavailable" });
    await expect(bridge.openTodayConnector(false)).resolves.toEqual({ status: "unavailable" });
    expect(openExternal).not.toHaveBeenCalled();
    expect(spawnDetachedCommand).not.toHaveBeenCalled();
  });

  it("aborts connectCodex if config.toml fails to read with non-ENOENT permission error instead of overwriting", async () => {
    const writeTextFileAtomic = vi.fn();
    const spawnDetachedCommand = vi.fn();
    const bridge = new DesktopExternalAiBridge({
      environment: "prod",
      openExternal: vi.fn(async () => {}),
      resolveExecutable: () => "/opt/homebrew/bin/codex",
      readTextFile: () => {
        const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        throw err;
      },
      writeTextFileAtomic,
      spawnDetachedCommand
    });

    await expect(bridge.connectCodex(true)).resolves.toEqual({ status: "failed", code: "cli-failed" });
    expect(writeTextFileAtomic).not.toHaveBeenCalled();
    expect(spawnDetachedCommand).not.toHaveBeenCalled();
  });

  it("launches Codex CLI with main-bound allowlisted URL, classifies immediate OAuth rejection, and cleans up process tree on win32", async () => {
    const firstChild = new FakeChildProcess();
    const secondChild = new FakeChildProcess();
    const prodSpawn = vi.fn().mockReturnValueOnce(firstChild as unknown as ChildProcess);
    const testSpawn = vi.fn().mockReturnValueOnce(secondChild as unknown as ChildProcess);
    let resolveKillTree!: (ok: boolean) => void;
    const killTree = vi.fn(() => new Promise<boolean>(resolve => { resolveKillTree = resolve; }));

    const prodBridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "win32",
      inAppCodexOAuth: false,
      openExternal: vi.fn(async () => {}),
      resolveExecutable: cmd => (cmd === "codex" ? "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd" : null),
      pathExists: () => false,
      spawnDetachedCommand: prodSpawn,
      killProcessTree: killTree,
      codexSettleMs: 30,
      codexLifetimeMs: 10_000
    });

    expect(prodBridge.detectTools(true)).toEqual({
      codexCli: true,
      claudeCodeCli: false,
      antigravityApp: false,
      todayApp: false,
      codexMcpUrl: "https://openapi.jotmo.cc/mcp"
    });

    const launchedOutcome = await prodBridge.connectCodex(true);
    expect(launchedOutcome).toMatchObject({ status: "launched", sessionId: expect.any(String) });
    // Cancel by wrong sessionId must NOT stop active session; cancel by exact sessionId stops it cleanly
    expect(prodBridge.cancelCodexConnect(true, "other-session-id")).toBe(false);
    expect(killTree).not.toHaveBeenCalled();
    expect(prodBridge.cancelCodexConnect(true, launchedOutcome.status === "launched" ? launchedOutcome.sessionId : undefined)).toBe(true);
    // R2-F09: child.kill() MUST NOT race ahead of taskkill /T /F; only runs as fallback if tree kill fails
    expect(killTree).toHaveBeenCalledWith(4242);
    expect(firstChild.killed).toBe(false);
    resolveKillTree(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(firstChild.killed).toBe(true);

    // When taskkill succeeds, child.kill() is not called prematurely
    const thirdChild = new FakeChildProcess();
    prodSpawn.mockReturnValueOnce(thirdChild as unknown as ChildProcess);
    const killTreeOk = vi.fn(async () => true);
    const winOkBridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "win32",
      inAppCodexOAuth: false,
      openExternal: vi.fn(async () => {}),
      resolveExecutable: () => "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd",
      spawnDetachedCommand: prodSpawn,
      killProcessTree: killTreeOk,
      codexSettleMs: 30,
      codexLifetimeMs: 10_000
    });
    await winOkBridge.connectCodex(true);
    winOkBridge.dispose();
    await Promise.resolve();
    await Promise.resolve();
    expect(killTreeOk).toHaveBeenCalledWith(4242);
    expect(thirdChild.killed).toBe(false);

    const testBridge = new DesktopExternalAiBridge({
      environment: "test",
      platform: "darwin",
      inAppCodexOAuth: false,
      openExternal: vi.fn(async () => {}),
      resolveExecutable: cmd => (cmd === "codex" ? "/opt/homebrew/bin/codex" : null),
      pathExists: () => false,
      spawnDetachedCommand: testSpawn,
      codexSettleMs: 30,
      codexLifetimeMs: 10_000
    });
    const secondPromise = testBridge.connectCodex(true);
    secondChild.stderr.emit("data", 'Error: Dynamic registration failed: HTTP 400 Bad Request: {"error":"invalid_client_metadata"}');
    secondChild.emit("exit", 1);
    await expect(secondPromise).resolves.toEqual({ status: "failed", code: "oauth-rejected" });
    testBridge.dispose();
  });

  it("detects Antigravity via agy CLI, macOS app bundle, or ~/.gemini config and opens Claude connectors URL", async () => {
    const opened: string[] = [];
    const prodBridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "darwin",
      homeDir: "/Users/alice",
      openExternal: async url => { opened.push(url); },
      resolveExecutable: cmd => (cmd === "claude" ? "/opt/homebrew/bin/claude" : null),
      pathExists: target => target === "/Applications/Antigravity.app"
    });
    expect(prodBridge.detectTools(true)).toEqual({
      codexCli: false,
      claudeCodeCli: true,
      antigravityApp: true,
      todayApp: false,
      codexMcpUrl: "https://openapi.jotmo.cc/mcp"
    });

    const agyCliBridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "darwin",
      homeDir: "/Users/alice",
      openExternal: async url => { opened.push(url); },
      resolveExecutable: cmd => (cmd === "agy" ? "/Users/alice/.local/bin/agy" : null),
      pathExists: () => false
    });
    expect(agyCliBridge.detectTools(true)).toEqual({
      codexCli: false,
      claudeCodeCli: false,
      antigravityApp: true,
      todayApp: false,
      codexMcpUrl: "https://openapi.jotmo.cc/mcp"
    });

    await expect(prodBridge.openClaudeConnectors(true)).resolves.toEqual({ status: "launched" });
    expect(opened).toEqual(["https://claude.ai/settings/connectors"]);

    const todayBridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "darwin",
      homeDir: "/Users/alice",
      openExternal: async url => { opened.push(url); },
      resolveExecutable: () => null,
      pathExists: target => target === "/Applications/Today.app"
    });
    expect(todayBridge.detectTools(true)).toEqual({
      codexCli: false,
      claudeCodeCli: false,
      antigravityApp: false,
      todayApp: true,
      codexMcpUrl: "https://openapi.jotmo.cc/mcp"
    });
    await expect(todayBridge.openTodayConnector(true)).resolves.toEqual({ status: "launched" });
    expect(opened).toEqual(["https://claude.ai/settings/connectors", "today://connectors/jiwo/credentials"]);

    const winTodayBridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\Alice Smith\\AppData\\Local" },
      homeDir: "C:\\Users\\Alice Smith",
      openExternal: async () => { throw new Error("scheme not registered"); },
      resolveExecutable: () => null,
      pathExists: target => target === "C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\Today\\Today.exe"
    });
    expect(winTodayBridge.detectTools(true).todayApp).toBe(true);
    await expect(winTodayBridge.openTodayConnector(true)).resolves.toEqual({ status: "not-installed" });

    // Non-PROD or custom OpenAPI environments must refuse launching the PROD-only Today built-in connector
    const nonProdOpened: string[] = [];
    const testTodayBridge = new DesktopExternalAiBridge({
      environment: "test",
      platform: "darwin",
      homeDir: "/Users/alice",
      openExternal: async url => { nonProdOpened.push(url); },
      resolveExecutable: () => null,
      pathExists: target => target === "/Applications/Today.app"
    });
    await expect(testTodayBridge.openTodayConnector(true)).resolves.toEqual({ status: "unavailable" });
    const customOriginTodayBridge = new DesktopExternalAiBridge({
      environment: "prod",
      openApiBaseUrl: "https://custom-openapi.example.com",
      platform: "darwin",
      homeDir: "/Users/alice",
      openExternal: async url => { nonProdOpened.push(url); },
      resolveExecutable: () => null,
      pathExists: target => target === "/Applications/Today.app"
    });
    await expect(customOriginTodayBridge.openTodayConnector(true)).resolves.toEqual({ status: "unavailable" });
    const mismatchedEnvTodayBridge = new DesktopExternalAiBridge({
      environment: "test",
      openApiBaseUrl: "https://openapi.jotmo.cc",
      platform: "darwin",
      homeDir: "/Users/alice",
      openExternal: async url => { nonProdOpened.push(url); },
      resolveExecutable: () => null,
      pathExists: target => target === "/Applications/Today.app"
    });
    await expect(mismatchedEnvTodayBridge.openTodayConnector(true)).resolves.toEqual({ status: "unavailable" });
    expect(nonProdOpened).toEqual([]);
  });

  it("safely parses TOML variants, multiline strings, and validates required OAuth PKCE authorize URL fields", () => {
    expect(ensureCodexJotmoConfigToml(null, "https://openapi.jotmo.cc/mcp")).toEqual({
      kind: "updated",
      content: '[mcp_servers.jotmo]\nurl = "https://openapi.jotmo.cc/mcp"\n'
    });
    // Quoted & indented table header still recognized safely
    expect(ensureCodexJotmoConfigToml('  [mcp_servers."jotmo"]\n  url = \'https://openapi.jotmo.cc/mcp\'\n', "https://openapi.jotmo.cc/mcp")).toEqual({
      kind: "unchanged"
    });
    // Multiline string containing fake table header is NOT confused with a real table
    const withMultiline = 'prompt = """\n[mcp_servers.jotmo]\nurl = "https://fake.example"\n"""\n\n[mcp_servers.jotmo]\nurl = "https://jotmo-openapi.senguo.me/mcp"\n';
    const switched = ensureCodexJotmoConfigToml(withMultiline, "https://openapi.jotmo.cc/mcp");
    expect(switched.kind).toBe("updated");
    if (switched.kind === "updated") {
      expect(switched.content).toContain('url = "https://fake.example"');
      expect(switched.content).toContain('url = "https://openapi.jotmo.cc/mcp"');
    }
    // Parent inline table / scalar / array-of-tables / unclosed array / subtable / unclosed multiline -> custom (refuse overwrite)
    expect(ensureCodexJotmoConfigToml('mcp_servers = { other = { url = "https://other.example" } }\n', "https://openapi.jotmo.cc/mcp")).toEqual({ kind: "custom" });
    expect(ensureCodexJotmoConfigToml('mcp_servers = "bad"\n', "https://openapi.jotmo.cc/mcp")).toEqual({ kind: "custom" });
    expect(ensureCodexJotmoConfigToml('[[mcp_servers]]\nurl = "https://other.example"\n', "https://openapi.jotmo.cc/mcp")).toEqual({ kind: "custom" });
    expect(ensureCodexJotmoConfigToml('[mcp_servers]\njotmo = { url = "https://openapi.jotmo.cc/mcp" }\n', "https://openapi.jotmo.cc/mcp")).toEqual({ kind: "custom" });
    expect(ensureCodexJotmoConfigToml('[mcp_servers.jotmo.http_headers]\nX-Test = "1"\n', "https://openapi.jotmo.cc/mcp")).toEqual({ kind: "custom" });
    expect(ensureCodexJotmoConfigToml('bad = """\nunclosed\n', "https://openapi.jotmo.cc/mcp")).toEqual({ kind: "custom" });
    expect(ensureCodexJotmoConfigToml('items = [\n  "a",\n', "https://openapi.jotmo.cc/mcp")).toEqual({ kind: "custom" });
    // Valid multiline array before appending [mcp_servers.jotmo] succeeds cleanly
    const withArray = 'items = [\n  "a",\n  "b"\n]\n';
    expect(ensureCodexJotmoConfigToml(withArray, "https://openapi.jotmo.cc/mcp")).toEqual({
      kind: "updated",
      content: `${withArray}\n[mcp_servers.jotmo]\nurl = "https://openapi.jotmo.cc/mcp"\n`
    });

    const validAuthUrl = "https://openapi.jotmo.cc/oauth/authorize?response_type=code&client_id=abc&code_challenge=xyz123&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A58705%2Fcallback%2FMNccidWrc8Lp";
    expect(validateCodexAuthorizeUrl(validAuthUrl, "prod")).toEqual({
      authorizeUrl: validAuthUrl,
      allowedOrigin: "https://openapi.jotmo.cc",
      callbackPrefix: "http://127.0.0.1:58705/callback/MNccidWrc8Lp"
    });
    // Missing PKCE challenge or wrong origin or non-loopback -> rejected
    expect(validateCodexAuthorizeUrl("https://openapi.jotmo.cc/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A58705%2Fcallback%2FMN", "prod")).toBeNull();
    expect(validateCodexAuthorizeUrl("https://jotmo-openapi.senguo.me/oauth/authorize?response_type=code&client_id=abc&code_challenge=xyz&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A58705%2Fcallback%2Fabc", "prod")).toBeNull();
    expect(validateCodexAuthorizeUrl("https://openapi.jotmo.cc/oauth/authorize?response_type=code&client_id=abc&code_challenge=xyz&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fevil.example%2Fcallback", "prod")).toBeNull();
  });

  it("handles chunked stdout URLs cleanly, cancels on session abort, supports fast-exit race and legacy fallback", async () => {
    const requestId = "a".repeat(43);
    expect(extractConsentRequestId(`/oauth/consent#${requestId}`, "https://openapi.jotmo.cc")).toBe(requestId);
    expect(extractConsentRequestId(`https://evil.example/oauth/consent#${requestId}`, "https://openapi.jotmo.cc")).toBeNull();
    expect(extractConsentRequestId("/oauth/consent#short", "https://openapi.jotmo.cc")).toBeNull();

    const child = new FakeChildProcess();
    const focusRequested = vi.fn();
    const writes: Array<{ path: string; content: string }> = [];
    const fetchedUrls: string[] = [];
    const spawnDetachedCommand = vi.fn().mockReturnValueOnce(child as unknown as ChildProcess);

    const bridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "darwin",
      homeDir: "/Users/alice",
      openExternal: vi.fn(async () => {}),
      fetchAuthorizeRedirect: async url => {
        fetchedUrls.push(url);
        return { status: 303, location: `/oauth/consent#${requestId}` };
      },
      onAppFocusRequested: focusRequested,
      resolveExecutable: cmd => (cmd === "codex" ? "/opt/homebrew/bin/codex" : null),
      readTextFile: () => "",
      writeTextFileAtomic: (filePath, content) => { writes.push({ path: filePath, content }); },
      spawnDetachedCommand,
      codexAuthUrlTimeoutMs: 500,
      codexLifetimeMs: 10_000,
      codexCompletionTimeoutMs: 500
    });

    const connectPromise = bridge.connectCodex(true);
    const fullAuthUrl = "https://openapi.jotmo.cc/oauth/authorize?response_type=code&client_id=cid&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback%2Fnonce123&code_challenge=chal123&code_challenge_method=S256&state=st99";
    // Emit in two chunks split right after redirect_uri= so we verify incomplete lines are NOT parsed prematurely!
    const splitAt = fullAuthUrl.indexOf("&code_challenge=");
    child.stdout.emit("data", `Authorize the MCP server:\n${fullAuthUrl.slice(0, splitAt)}`);
    expect(fetchedUrls).toHaveLength(0);
    child.stdout.emit("data", `${fullAuthUrl.slice(splitAt)}\n`);

    await expect(connectPromise).resolves.toMatchObject({
      status: "awaiting-approval",
      requestId,
      callbackPrefix: "http://127.0.0.1:54321/callback/nonce123",
      sessionId: expect.any(String)
    });
    expect(fetchedUrls).toEqual([fullAuthUrl]);

    // Fast-exit race: Codex exits 0 before waitCodexCompletion()
    child.emit("exit", 0);
    await expect(bridge.waitCodexCompletion(false, requestId)).resolves.toEqual({ status: "unavailable" });
    await expect(bridge.waitCodexCompletion(true, requestId)).resolves.toEqual({ status: "connected" });

    // Session invalidation aborts active child and returns unavailable
    const abortController = new AbortController();
    const abortedChild = new FakeChildProcess();
    spawnDetachedCommand.mockReturnValueOnce(abortedChild as unknown as ChildProcess);
    const abortingPromise = bridge.connectCodex({ isValid: () => !abortController.signal.aborted, signal: abortController.signal });
    abortController.abort();
    await expect(abortingPromise).resolves.toEqual({ status: "unavailable" });
    expect(abortedChild.killed).toBe(true);

    // Older Codex CLI without --no-browser falls back cleanly
    const unsupportedChild = new FakeChildProcess();
    const fallbackChild = new FakeChildProcess();
    spawnDetachedCommand
      .mockReturnValueOnce(unsupportedChild as unknown as ChildProcess)
      .mockReturnValueOnce(fallbackChild as unknown as ChildProcess);
    const fallbackPromise = bridge.connectCodex(true);
    unsupportedChild.stderr.emit("data", "error: unexpected argument '--no-browser' found");
    unsupportedChild.emit("exit", 2);
    const fallbackOutcome = await fallbackPromise;
    expect(fallbackOutcome).toMatchObject({ status: "launched", sessionId: expect.any(String) });
    expect(bridge.cancelCodexConnect(true, fallbackOutcome.status === "launched" ? fallbackOutcome.sessionId : undefined)).toBe(true);
    expect(fallbackChild.killed).toBe(true);

    // R3-F04: Delayed exit of a superseded --no-browser attempt MUST NOT spawn fallback or overwrite newer activeCodexSession
    const callsBeforeInterleave = spawnDetachedCommand.mock.calls.length;
    const staleChild = new FakeChildProcess();
    const newerChild = new FakeChildProcess();
    const unexpectedFallbackChild = new FakeChildProcess();
    spawnDetachedCommand
      .mockReturnValueOnce(staleChild as unknown as ChildProcess)
      .mockReturnValueOnce(newerChild as unknown as ChildProcess)
      .mockReturnValueOnce(unexpectedFallbackChild as unknown as ChildProcess);

    const staleAttemptPromise = bridge.connectCodex(true);
    // Start a newer attempt BEFORE staleChild finishes exiting
    const newerAttemptPromise = bridge.connectCodex(true);
    // Stale child emits --no-browser unsupported error and exits late
    staleChild.stderr.emit("data", "error: unexpected argument '--no-browser' found");
    staleChild.emit("exit", 2);
    await expect(staleAttemptPromise).resolves.toEqual({ status: "unavailable" });
    // Newer child completes handshake and remains the sole active session
    newerChild.stdout.emit("data", `${fullAuthUrl}\n`);
    await expect(newerAttemptPromise).resolves.toMatchObject({ status: "awaiting-approval", requestId });
    expect(bridge.cancelCodexConnect(true, requestId)).toBe(true);
    expect(newerChild.killed).toBe(true);
    expect(unexpectedFallbackChild.killed).toBe(false);
    // Only staleChild + newerChild were spawned (no 3rd fallback spawn!)
    expect(spawnDetachedCommand).toHaveBeenCalledTimes(callsBeforeInterleave + 2);
  });
});
