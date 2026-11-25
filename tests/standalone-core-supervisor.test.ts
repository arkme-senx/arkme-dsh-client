import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  StandaloneCoreSupervisor,
  hasStandaloneCoreBundle,
  parseStandaloneCoreReadyLine
} from "../src/standalone-core-supervisor.js";

describe("StandaloneCoreSupervisor", () => {
  let tmpDir: string | undefined;
  let supervisor: StandaloneCoreSupervisor | undefined;

  afterEach(async () => {
    if (supervisor) {
      await supervisor.stop();
      supervisor = undefined;
    }
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it("parses valid ready lines and rejects malformed lines", () => {
    expect(parseStandaloneCoreReadyLine("hello")).toBeUndefined();
    expect(parseStandaloneCoreReadyLine("ARKME_STANDALONE_CORE_READY not-json")).toBeUndefined();
    expect(
      parseStandaloneCoreReadyLine('ARKME_STANDALONE_CORE_READY {"url":"http://127.0.0.1:41234/","port":41234,"pid":999}')
    ).toEqual({
      url: "http://127.0.0.1:41234/",
      port: 41234,
      pid: 999
    });
  });

  it("detects standalone core bundle presence", () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "arkme-standalone-sup-check-"));
    expect(hasStandaloneCoreBundle(tmpDir)).toBe(false);
  });

  it("starts a standalone core process, activates bridge session, updates DSH target, and stops cleanly", async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "arkme-standalone-sup-"));
    const scriptPath = path.join(tmpDir, "fake-core.mjs");
    writeFileSync(
      scriptPath,
      `
import { createServer } from "node:http";
const token = process.env.ARKME_CORE_CONTROL_TOKEN;
let target = null;
const server = createServer(async (req, res) => {
  if (req.url === "/_arkme-core/engine-target" && req.method === "POST") {
    if (req.headers["x-arkme-core-control-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    target = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, target }));
    return;
  }
  if (req.url === "/target") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ target, bridgeSession: process.env.ARKME_DESKTOP_BRIDGE_SESSION_ID }));
    return;
  }
  res.writeHead(200).end("ok");
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  process.stdout.write("ARKME_STANDALONE_CORE_READY " + JSON.stringify({ url: "http://127.0.0.1:" + port + "/", port, pid: process.pid }) + "\\n");
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
      "utf8"
    );

    const activateSession = vi.fn();
    const deactivateSession = vi.fn();
    supervisor = new StandaloneCoreSupervisor({
      execPath: process.execPath,
      entryPath: scriptPath,
      environment: "test",
      dshHome: tmpDir,
      logPath: path.join(tmpDir, "standalone-core.log"),
      desktopCapabilityBridge: {
        url: "http://127.0.0.1:9999/v1/actions",
        token: "bridge-secret",
        activateSession,
        deactivateSession
      }
    });

    const info = await supervisor.start();
    expect(info.port).toBeGreaterThan(0);
    expect(info.url).toBe(`http://127.0.0.1:${String(info.port)}/`);
    expect(activateSession).toHaveBeenCalledTimes(1);

    const attached = await supervisor.setDshEngineTarget("http://127.0.0.1:54321", "dsh_session=xyz");
    expect(attached).toBe(true);

    const check = await fetch(`${info.origin}/target`).then(r => r.json()) as {
      target: { origin: string; cookieHeader: string };
      bridgeSession: string;
    };
    expect(check.target).toEqual({ origin: "http://127.0.0.1:54321", cookieHeader: "dsh_session=xyz" });
    expect(check.bridgeSession).toBe(activateSession.mock.calls[0]?.[0]);

    await supervisor.stop();
    expect(deactivateSession).toHaveBeenCalledWith(activateSession.mock.calls[0]?.[0]);
    expect(supervisor.info).toBeNull();
  });
});
