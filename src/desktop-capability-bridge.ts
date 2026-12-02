import type { DesktopDeviceLockOwner } from "./device-lock-owner.js";
import type { DesktopImageProcessorPort } from "./desktop-image-processor.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { TextDecoder } from "node:util";
import {
  parseDesktopNotificationSubmission,
  type DesktopNotificationCoordinator,
  type DesktopNotificationSubmissionResult
} from "./desktop-notification.js";
import {
  parseNativeBadgeSnapshot,
  type NativeBadgeApplyResult,
  type NativeBadgeCoordinator,
  type NativeBadgeMode
} from "./native-badge.js";

const BRIDGE_PATH = "/v1/actions";
const IMAGE_BRIDGE_PATH = "/v1/image";
const DEFAULT_MAX_BODY_BYTES = 16 * 1_024;
const IMAGE_MAX_BODY_BYTES = 15 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const IMAGE_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONNECTIONS = 16;

export type DesktopCapabilityAction =
  | "device.lock.status" | "device.lock.bind" | "device.lock.lock" | "device.lock.unlock" | "device.lock.sync" | "device.lock.logout" | "device.lock.cleanup"
  | "capabilities.get"
  | "lifecycle.get"
  | "notification.show"
  | "badge.applySnapshot"
  | "account.scope.attest"
  | "account.scope.prepare"
  | "account.scope.commit"
  | "account.scope.abort"
  | "image.squareProfile"
  | "image.validate"
  | "image.thumbnail";

export type DesktopAccountScopeIdentity =
  | { kind: "guest" }
  | { kind: "account"; userId: number; claimCurrentGuest?: boolean };

export interface DesktopAccountScopePort {
  attest(identity: DesktopAccountScopeIdentity): Promise<{ status: "ready" | "relaunch" }>;
  prepare(identity: DesktopAccountScopeIdentity, signal?: AbortSignal): Promise<{ transitionRef: string }>;
  commit(transitionRef: string): Promise<{ status: "ready" | "relaunch" }>;
  abort(transitionRef: string): Promise<{ status: "ready" }>;
}

export interface DesktopCapabilityBridge {
  readonly url: string;
  readonly token: string;
  readonly limits: Readonly<{
    maxBodyBytes: number;
    maxConnections: number;
    requestTimeoutMs: number;
  }>;
  activateSession(sessionId: string): void;
  deactivateSession(sessionId: string): void;
  close(): Promise<void>;
}

interface DesktopCapabilityBridgeOptions {
  deviceLock?: DesktopDeviceLockOwner;
  imageProcessor?: DesktopImageProcessorPort;
  notifications: Pick<DesktopNotificationCoordinator, "submit">;
  notificationSupported(): boolean;
  badges: Pick<NativeBadgeCoordinator, "mode" | "beginSession" | "endSession" | "applySnapshot">;
  accountScopes?: DesktopAccountScopePort;
  lifecycle?: () => { resumeGeneration: number; suspended: boolean };
  randomToken?: () => string;
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  maxConnections?: number;
}

interface BridgeRequest {
  schemaVersion: 1;
  sessionId: string;
  action: DesktopCapabilityAction;
  payload: Record<string, unknown>;
}

interface BridgeState {
  activeSessionId: string | null;
  sessionAbort: AbortController;
  authority: string;
  closed: boolean;
}

export async function startDesktopCapabilityBridge(
  options: DesktopCapabilityBridgeOptions
): Promise<DesktopCapabilityBridge> {
  const token = options.randomToken?.() ?? randomBytes(32).toString("base64url");
  if (!/^[A-Za-z0-9_-]{32,256}$/u.test(token)) {
    throw new Error("Desktop capability bridge token is invalid");
  }
  const maxBodyBytes = positiveLimit(options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES);
  const requestTimeoutMs = positiveLimit(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const maxConnections = positiveLimit(options.maxConnections, DEFAULT_MAX_CONNECTIONS);
  const state: BridgeState = { activeSessionId: null, sessionAbort: new AbortController(), authority: "", closed: false };
  const server = createServer((request, response) => {
    void handleRequest(request, response, {
      ...options,
      token,
      maxBodyBytes,
      requestTimeoutMs,
      state
    });
  });
  server.requestTimeout = options.imageProcessor !== undefined
    ? Math.max(requestTimeoutMs, IMAGE_REQUEST_TIMEOUT_MS)
    : requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;
  server.keepAliveTimeout = 1_000;
  server.maxHeadersCount = 24;
  server.maxConnections = maxConnections;

  await listenOnLoopback(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    throw new Error("Desktop capability bridge did not receive a TCP address");
  }
  state.authority = `127.0.0.1:${address.port}`;

  return {
    url: `http://${state.authority}${BRIDGE_PATH}`,
    token,
    limits: Object.freeze({ maxBodyBytes, maxConnections, requestTimeoutMs }),
    activateSession(sessionId: string): void {
      if (state.closed) throw new Error("Desktop capability bridge is closed");
      if (!boundedString(sessionId, 128)) throw new Error("Desktop capability bridge session is invalid");
      if (state.activeSessionId === sessionId) return;
      state.sessionAbort.abort();
      state.sessionAbort = new AbortController();
      state.activeSessionId = sessionId;
      options.badges.beginSession();
    },
    deactivateSession(sessionId: string): void {
      if (state.activeSessionId !== sessionId) return;
      state.sessionAbort.abort();
      state.activeSessionId = null;
      options.badges.endSession();
    },
    async close(): Promise<void> {
      if (state.closed) return;
      state.closed = true;
      state.sessionAbort.abort();
      if (state.activeSessionId !== null) options.badges.endSession();
      state.activeSessionId = null;
      await closeServer(server);
    }
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  context: DesktopCapabilityBridgeOptions & {
    token: string;
    maxBodyBytes: number;
    requestTimeoutMs: number;
    state: BridgeState;
  }
): Promise<void> {
  setResponseSecurityHeaders(response);
  try {
    const endpoint = assertRequestEnvelope(request, context.state.authority, context.token, context.imageProcessor !== undefined);
    const bodyLimit = endpoint === "image" ? IMAGE_MAX_BODY_BYTES : context.maxBodyBytes;
    const timeoutMs = endpoint === "image" ? Math.max(context.requestTimeoutMs, IMAGE_REQUEST_TIMEOUT_MS) : context.requestTimeoutMs;
    const body = await readJsonBody(request, bodyLimit, timeoutMs);
    const action = parseBridgeRequest(body);
    const isImageAction = action.action.startsWith("image.");
    if ((endpoint === "image") !== isImageAction) {
      throw new BridgeHttpError(400, "invalid_request");
    }
    const activeSessionId = context.state.activeSessionId;
    if (activeSessionId === null || action.sessionId !== activeSessionId) {
      throw new BridgeHttpError(409, "stale_session");
    }

    if (isImageAction) {
      const processor = context.imageProcessor;
      if (processor === undefined) throw new BridgeHttpError(501, "unsupported");
      if (action.action === "image.squareProfile") {
        assertExactKeys(action.payload, ["contentBase64"]);
        if (typeof action.payload.contentBase64 !== "string") throw new BridgeHttpError(400, "invalid_request");
        try {
          writeJson(response, 200, { ok: true, value: processor.squareProfile(action.payload.contentBase64) });
        } catch {
          throw new BridgeHttpError(422, "invalid_image");
        }
        return;
      }
      if (action.action === "image.validate") {
        assertExactKeys(action.payload, ["contentBase64", "maxPixels"]);
        if (typeof action.payload.contentBase64 !== "string" || typeof action.payload.maxPixels !== "number") {
          throw new BridgeHttpError(400, "invalid_request");
        }
        try {
          writeJson(response, 200, { ok: true, value: processor.validate(action.payload.contentBase64, action.payload.maxPixels) });
        } catch {
          writeJson(response, 200, { ok: true, value: { valid: false } });
        }
        return;
      }
      assertExactKeys(action.payload, ["contentBase64", "maxSide", "quality", "maxBytes"]);
      if (
        typeof action.payload.contentBase64 !== "string"
        || typeof action.payload.maxSide !== "number"
        || typeof action.payload.quality !== "number"
        || typeof action.payload.maxBytes !== "number"
      ) {
        throw new BridgeHttpError(400, "invalid_request");
      }
      try {
        writeJson(response, 200, {
          ok: true,
          value: processor.thumbnail(
            action.payload.contentBase64,
            action.payload.maxSide,
            action.payload.quality,
            action.payload.maxBytes
          )
        });
      } catch {
        throw new BridgeHttpError(422, "invalid_image");
      }
      return;
    }

    if (action.action === "capabilities.get") {
      assertExactKeys(action.payload, []);
      writeJson(response, 200, {
        ok: true,
        value: {
          schemaVersion: 1,
          sessionId: activeSessionId,
          capabilities: {
            notificationShow: context.notificationSupported(),
            ...(context.deviceLock === undefined ? {} : { deviceLock: { version: 1, supported: context.deviceLock.snapshot().supported, locked: context.deviceLock.protected } }),
            ...(context.lifecycle === undefined ? {} : { lifecycle: { version: 1 } }),
            badgeApplySnapshot: { mode: context.badges.mode },
            ...(context.accountScopes === undefined ? {} : { accountScope: { version: 1 } })
          }
        }
      });
      return;
    }

    if (action.action === "lifecycle.get") {
      assertExactKeys(action.payload, []);
      if (context.lifecycle === undefined) throw new BridgeHttpError(501, "unsupported");
      writeJson(response, 200, { ok: true, value: context.lifecycle() });
      return;
    }

    if (action.action.startsWith("device.lock.")) {
      const owner = context.deviceLock;
      if (owner === undefined) throw new BridgeHttpError(501, "unsupported");
      if (action.action === "device.lock.bind") {
        assertExactKeys(action.payload, ["accessToken", "loginKey"]);
        if (typeof action.payload.accessToken !== "string" || action.payload.accessToken.length > 8192 || typeof action.payload.loginKey !== "string" || !/^[a-f0-9]{64}$/.test(action.payload.loginKey)) throw new BridgeHttpError(400, "invalid_request");
        writeJson(response, 200, { ok: true, value: await owner.bind(action.payload.accessToken, action.payload.loginKey) });
        return;
      }
      if (action.action === "device.lock.logout") {
        // Registration may be unavailable, so a logout can be fenced by the
        // login key alone. Keep unknown fields rejected before reaching owner.
        if (Object.keys(action.payload).some(key => key !== "sessionId" && key !== "loginKey")) {
          throw new BridgeHttpError(400, "invalid_request");
        }
        const { sessionId, loginKey } = action.payload;
        if ((sessionId !== undefined && (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(sessionId)))
          || (loginKey !== undefined && (typeof loginKey !== "string" || !/^[a-f0-9]{64}$/.test(loginKey)))
          || (sessionId === undefined && loginKey === undefined)) throw new BridgeHttpError(400, "invalid_request");
        writeJson(response, 200, { ok: true, value: await owner.logout(sessionId as string | undefined, loginKey as string | undefined) });
        return;
      }
      assertExactKeys(action.payload, []);
      if (action.action === "device.lock.unlock") {
        void owner.requestUnlock().catch(() => undefined);
        writeJson(response, 200, { ok: true, value: owner.snapshot() });
        return;
      }
      const value = action.action === "device.lock.lock" ? await owner.lock()
        : action.action === "device.lock.sync" ? await owner.synchronize()
        : action.action === "device.lock.cleanup" ? await owner.completeLocalLogout()
        : owner.snapshot();
      writeJson(response, 200, { ok: true, value }); return;
    }

    if (action.action === "notification.show") {
      const notification = parseDesktopNotificationSubmission(action.payload);
      if (notification === undefined) throw new BridgeHttpError(400, "invalid_request");
      writeActionResult(response, context.notifications.submit(notification));
      return;
    }

    if (action.action.startsWith("account.scope.")) {
      if (context.accountScopes === undefined) throw new BridgeHttpError(501, "unsupported");
      if (action.action === "account.scope.attest" || action.action === "account.scope.prepare") {
        const identity = parseAccountScopeIdentity(action.payload);
        const disconnected = new AbortController();
        const onClose = () => { if (!response.writableFinished) disconnected.abort(); };
        response.once("close", onClose);
        if (response.destroyed) disconnected.abort();
        try {
          const signal = AbortSignal.any([disconnected.signal, context.state.sessionAbort.signal]);
          const value = action.action === "account.scope.attest"
            ? await context.accountScopes.attest(identity)
            : await context.accountScopes.prepare(identity, signal);
          writeJson(response, 200, { ok: true, value });
        } finally {
          response.removeListener("close", onClose);
        }
        return;
      }
      const transitionRef = parseTransitionRef(action.payload);
      const value = action.action === "account.scope.commit"
        ? await context.accountScopes.commit(transitionRef)
        : await context.accountScopes.abort(transitionRef);
      writeJson(response, 200, { ok: true, value });
      return;
    }

    const snapshot = parseNativeBadgeSnapshot(action.payload);
    if (snapshot === undefined) throw new BridgeHttpError(400, "invalid_request");
    writeActionResult(response, context.badges.applySnapshot(snapshot));
  } catch (error) {
    const status = error instanceof BridgeHttpError ? error.status : 500;
    const code = error instanceof BridgeHttpError ? error.code : "internal_error";
    writeJson(response, status, { ok: false, error: { code } });
  }
}

function assertRequestEnvelope(
  request: IncomingMessage,
  authority: string,
  token: string,
  allowImageEndpoint: boolean
): "actions" | "image" {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {
    throw new BridgeHttpError(403, "forbidden");
  }
  const endpoint = request.url === BRIDGE_PATH
    ? "actions"
    : allowImageEndpoint && request.url === IMAGE_BRIDGE_PATH
      ? "image"
      : undefined;
  if (request.method !== "POST" || endpoint === undefined) {
    throw new BridgeHttpError(404, "not_found");
  }
  if (request.headers.host !== authority || request.headers.origin !== undefined) {
    throw new BridgeHttpError(403, "forbidden");
  }
  if (!authorized(request.headers.authorization, token)) {
    throw new BridgeHttpError(401, "unauthorized");
  }
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;|$)/iu.test(contentType)) {
    throw new BridgeHttpError(415, "unsupported_media_type");
  }
  const contentEncoding = request.headers["content-encoding"];
  if (contentEncoding !== undefined && contentEncoding !== "identity") {
    throw new BridgeHttpError(415, "unsupported_media_type");
  }
  return endpoint;
}

function parseBridgeRequest(candidate: unknown): BridgeRequest {
  if (!isRecord(candidate)) throw new BridgeHttpError(400, "invalid_request");
  assertExactKeys(candidate, ["schemaVersion", "sessionId", "action", "payload"]);
  if (
    candidate.schemaVersion !== 1
    || !boundedString(candidate.sessionId, 128)
    || !isDesktopCapabilityAction(candidate.action)
    || !isRecord(candidate.payload)
  ) throw new BridgeHttpError(400, "invalid_request");
  return {
    schemaVersion: 1,
    sessionId: candidate.sessionId,
    action: candidate.action,
    payload: candidate.payload
  };
}

function writeActionResult(
  response: ServerResponse,
  result: DesktopNotificationSubmissionResult | NativeBadgeApplyResult
): void {
  writeJson(response, 200, { ok: true, value: result });
}

function readJsonBody(
  request: IncomingMessage,
  maxBodyBytes: number,
  timeoutMs: number
): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      return Promise.reject(new BridgeHttpError(400, "invalid_request"));
    }
    if (declared > maxBodyBytes) {
      request.resume();
      return Promise.reject(new BridgeHttpError(413, "payload_too_large"));
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let byteLength = 0;
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      request.removeListener("data", onData);
      request.removeListener("end", onEnd);
      request.removeListener("aborted", onAborted);
      request.removeListener("error", onError);
      callback();
    };
    const timeout = setTimeout(() => {
      finish(() => reject(new BridgeHttpError(408, "request_timeout")));
      request.resume();
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += buffer.byteLength;
      if (byteLength > maxBodyBytes) {
        finish(() => reject(new BridgeHttpError(413, "payload_too_large")));
        request.resume();
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      finish(() => {
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          resolve(JSON.parse(text));
        } catch {
          reject(new BridgeHttpError(400, "invalid_request"));
        }
      });
    };
    const onAborted = () => finish(() => reject(new BridgeHttpError(400, "invalid_request")));
    const onError = () => finish(() => reject(new BridgeHttpError(400, "invalid_request")));

    request.on("data", onData);
    request.once("end", onEnd);
    request.once("aborted", onAborted);
    request.once("error", onError);
  });
}

function setResponseSecurityHeaders(response: ServerResponse): void {
  response.setHeader("cache-control", "no-store");
  response.setHeader("content-security-policy", "default-src 'none'");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("connection", "close");
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.destroyed) return;
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text, "utf8")
  });
  response.end(text);
}

function authorized(header: string | undefined, token: string): boolean {
  if (header === undefined || !header.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(token, "utf8");
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1";
}

function isDesktopCapabilityAction(value: unknown): value is DesktopCapabilityAction {
  return value === "device.lock.status" || value === "device.lock.bind" || value === "device.lock.lock" || value === "device.lock.unlock" || value === "device.lock.sync" || value === "device.lock.logout" || value === "device.lock.cleanup"
    || value === "capabilities.get"
    || value === "lifecycle.get"
    || value === "notification.show"
    || value === "badge.applySnapshot"
    || value === "account.scope.attest"
    || value === "account.scope.prepare"
    || value === "account.scope.commit"
    || value === "account.scope.abort"
    || value === "image.squareProfile"
    || value === "image.validate"
    || value === "image.thumbnail";
}

function parseAccountScopeIdentity(value: Record<string, unknown>): DesktopAccountScopeIdentity {
  if (value.kind === "guest") {
    assertExactKeys(value, ["kind"]);
    return { kind: "guest" };
  }
  assertExactKeys(value, value.claimCurrentGuest === undefined
    ? ["kind", "userId"]
    : ["kind", "userId", "claimCurrentGuest"]);
  if (value.kind !== "account" || !Number.isSafeInteger(value.userId) || Number(value.userId) <= 0) {
    throw new BridgeHttpError(400, "invalid_request");
  }
  if (value.claimCurrentGuest !== undefined && typeof value.claimCurrentGuest !== "boolean") {
    throw new BridgeHttpError(400, "invalid_request");
  }
  return {
    kind: "account",
    userId: Number(value.userId),
    ...(value.claimCurrentGuest === undefined ? {} : { claimCurrentGuest: value.claimCurrentGuest })
  };
}

function parseTransitionRef(value: Record<string, unknown>): string {
  assertExactKeys(value, ["transitionRef"]);
  if (typeof value.transitionRef !== "string" || !/^[A-Za-z0-9._:-]{8,160}$/u.test(value.transitionRef)) {
    throw new BridgeHttpError(400, "invalid_request");
  }
  return value.transitionRef;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new BridgeHttpError(400, "invalid_request");
  }
}

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isSafeInteger(value) || value <= 0 ? fallback : value;
}

function listenOnLoopback(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

class BridgeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code);
  }
}

export type { NativeBadgeMode };
