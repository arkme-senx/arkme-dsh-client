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
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

describe("DesktopExternalAiBridge", () => {
  it("resolves executables across platforms including directories with spaces", () => {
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
    expect(buildExecutableInvocation("C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd", ["mcp", "add"], "win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" })).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd", "mcp", "add"]
    });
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
      antigravityApp: false
    });
    await expect(bridge.connectCodex(false)).resolves.toEqual({ status: "unavailable" });
    await expect(bridge.connectCodex(() => false)).resolves.toEqual({ status: "unavailable" });
    await expect(bridge.openClaudeConnectors(false)).resolves.toEqual({ status: "unavailable" });
    expect(openExternal).not.toHaveBeenCalled();
    expect(spawnDetachedCommand).not.toHaveBeenCalled();
  });

  it("launches Codex CLI with main-bound allowlisted URL, classifies immediate OAuth rejection, and cleans up on dispose", async () => {
    const firstChild = new FakeChildProcess();
    const secondChild = new FakeChildProcess();
    const prodSpawn = vi.fn().mockReturnValueOnce(firstChild as unknown as ChildProcess);
    const testSpawn = vi.fn().mockReturnValueOnce(secondChild as unknown as ChildProcess);

    const prodBridge = new DesktopExternalAiBridge({
      environment: "prod",
      platform: "darwin",
      inAppCodexOAuth: false,
      openExternal: vi.fn(async () => {}),
      resolveExecutable: cmd => (cmd === "codex" ? "/opt/homebrew/bin/codex" : null),
      pathExists: () => false,
      spawnDetachedCommand: prodSpawn,
      codexSettleMs: 30,
      codexLifetimeMs: 10_000
    });

    expect(prodBridge.detectTools(true)).toEqual({
      codexCli: true,
      claudeCodeCli: false,
      antigravityApp: false
    });

    // Running child stays open waiting for OAuth callback -> launched with prod URL
    await expect(prodBridge.connectCodex(true)).resolves.toEqual({ status: "launched" });
    expect(prodSpawn).toHaveBeenCalledWith(
      "/opt/homebrew/bin/codex",
      ["mcp", "add", "jotmo", "--url", "https://openapi.jotmo.cc/mcp"],
      expect.any(Object)
    );
    prodBridge.dispose();
    expect(firstChild.killed).toBe(true);

    // Test-bound bridge uses test URL and reports immediate DCR rejection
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
    expect(testSpawn).toHaveBeenCalledWith(
      "/opt/homebrew/bin/codex",
      ["mcp", "add", "jotmo", "--url", "https://jotmo-openapi.senguo.me/mcp"],
      expect.any(Object)
    );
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
      antigravityApp: true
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
      antigravityApp: true
    });

    await expect(prodBridge.openClaudeConnectors(true)).resolves.toEqual({ status: "launched" });
    expect(opened).toEqual(["https://claude.ai/settings/connectors"]);
  });

  it("safely upserts Codex config.toml and validates authorize URLs strictly", () => {
    expect(ensureCodexJotmoConfigToml(null, "https://openapi.jotmo.cc/mcp")).toEqual({
      kind: "updated",
      content: '[mcp_servers.jotmo]\nurl = "https://openapi.jotmo.cc/mcp"\n'
    });
    expect(ensureCodexJotmoConfigToml('[mcp_servers.jotmo]\nurl = "https://openapi.jotmo.cc/mcp"\n', "https://openapi.jotmo.cc/mcp")).toEqual({
      kind: "unchanged"
    });
    const switched = ensureCodexJotmoConfigToml(
      'model = "gpt-5"\n\n[mcp_servers.jotmo]\nurl = "https://jotmo-openapi.senguo.me/mcp"\n\n[mcp_servers.other]\nurl = "https://example.com"\n',
      "https://openapi.jotmo.cc/mcp"
    );
    expect(switched.kind).toBe("updated");
    if (switched.kind === "updated") {
      expect(switched.content).toContain('url = "https://openapi.jotmo.cc/mcp"');
      expect(switched.content).toContain('[mcp_servers.other]');
    }
    expect(ensureCodexJotmoConfigToml('[mcp_servers.jotmo]\nurl = "https://openapi.jotmo.cc/mcp"\nbearer_token_env_var = "MY_TOKEN"\n', "https://openapi.jotmo.cc/mcp")).toEqual({
      kind: "custom"
    });
    expect(ensureCodexJotmoConfigToml('[mcp_servers.jotmo.http_headers]\nX-Test = "1"\n', "https://openapi.jotmo.cc/mcp")).toEqual({
      kind: "custom"
    });

    expect(validateCodexAuthorizeUrl(
      "https://openapi.jotmo.cc/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A58705%2Fcallback%2FMNccidWrc8Lp",
      "prod"
    )).toEqual({
      authorizeUrl: "https://openapi.jotmo.cc/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A58705%2Fcallback%2FMNccidWrc8Lp",
      allowedOrigin: "https://openapi.jotmo.cc",
      callbackPrefix: "http://127.0.0.1:58705/callback/MNccidWrc8Lp"
    });
    // Reject cross-env origin or non-loopback redirect
    expect(validateCodexAuthorizeUrl(
      "https://jotmo-openapi.senguo.me/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A58705%2Fcallback%2Fabc",
      "prod"
    )).toBeNull();
    expect(validateCodexAuthorizeUrl(
      "https://openapi.jotmo.cc/oauth/authorize?redirect_uri=https%3A%2F%2Fevil.example%2Fcallback",
      "prod"
    )).toBeNull();
  });

  it("runs headless Codex authorize handshake for native in-app consent, handles fast-exit race, cancel, and legacy fallback", async () => {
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
    expect(writes[0]?.path).toBe("/Users/alice/.codex/config.toml");
    expect(spawnDetachedCommand).toHaveBeenCalledWith(
      "/opt/homebrew/bin/codex",
      ["mcp", "login", "--no-browser", "jotmo"],
      expect.any(Object)
    );

    const authUrl = "https://openapi.jotmo.cc/oauth/authorize?response_type=code&client_id=cid&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback%2Fnonce123";
    child.stdout.emit("data", `Authorize the MCP server by opening this URL in your browser:\n${authUrl}\n`);
    await expect(connectPromise).resolves.toEqual({
      status: "awaiting-approval",
      requestId,
      callbackPrefix: "http://127.0.0.1:54321/callback/nonce123"
    });
    expect(fetchedUrls).toEqual([authUrl]);

    // Fast-exit race: Codex finishes token exchange and exits 0 BEFORE waitCodexCompletion() is called
    child.emit("exit", 0);
    await expect(bridge.waitCodexCompletion(false, requestId)).resolves.toEqual({ status: "unavailable" });
    await expect(bridge.waitCodexCompletion(true, requestId)).resolves.toEqual({ status: "connected" });

    // User-triggered focusApp obeys trust check
    expect(bridge.focusApp(false)).toBe(false);
    expect(bridge.focusApp(true)).toBe(true);
    expect(focusRequested).toHaveBeenCalledOnce();

    // Cancel obeys trust check and requestId matching
    const cancelChild = new FakeChildProcess();
    spawnDetachedCommand.mockReturnValueOnce(cancelChild as unknown as ChildProcess);
    const secondPromise = bridge.connectCodex(true);
    cancelChild.stdout.emit("data", `${authUrl}\n`);
    await expect(secondPromise).resolves.toEqual({
      status: "awaiting-approval",
      requestId,
      callbackPrefix: "http://127.0.0.1:54321/callback/nonce123"
    });
    expect(bridge.cancelCodexConnect(false, requestId)).toBe(false);
    expect(bridge.cancelCodexConnect(true, "b".repeat(43))).toBe(false);
    expect(cancelChild.killed).toBe(false);
    expect(bridge.cancelCodexConnect(true, requestId)).toBe(true);
    expect(cancelChild.killed).toBe(true);

    // Older Codex CLI without --no-browser automatically falls back to `codex mcp add`
    const unsupportedChild = new FakeChildProcess();
    const fallbackChild = new FakeChildProcess();
    spawnDetachedCommand
      .mockReturnValueOnce(unsupportedChild as unknown as ChildProcess)
      .mockReturnValueOnce(fallbackChild as unknown as ChildProcess);
    const fallbackPromise = bridge.connectCodex(true);
    unsupportedChild.stderr.emit("data", "error: unexpected argument '--no-browser' found");
    unsupportedChild.emit("exit", 2);
    await expect(fallbackPromise).resolves.toEqual({ status: "launched" });
    expect(spawnDetachedCommand).toHaveBeenLastCalledWith(
      "/opt/homebrew/bin/codex",
      ["mcp", "add", "jotmo", "--url", "https://openapi.jotmo.cc/mcp"],
      expect.any(Object)
    );
    bridge.dispose();
    expect(fallbackChild.killed).toBe(true);
  });
});
