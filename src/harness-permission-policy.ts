// PARITY_SPEC: docs/feature-parity/desktop-video-call-resilience.md (跨端对齐必读：产品红线、已下线项与实测避坑清单)
import type { Session } from "electron";

export interface HarnessGeolocationPermissionInput {
  activeHarnessOrigin: string | null;
  embeddingOrigin: string | undefined;
  isMainFrame: boolean;
  mainWebContentsId: number | null;
  requestingOrigin: string | undefined;
  requestingUrl: string | undefined;
  requestingWebContentsId: number | null;
  requestingWebContentsUrl: string | undefined;
}

export interface HarnessMediaPermissionInput {
  activeHarnessOrigin: string | null;
  embeddingOrigin: string | undefined;
  isMainFrame: boolean;
  mainWebContentsId: number | null;
  isAllowedMediaWebContents: boolean;
  requestingOrigin: string | undefined;
  securityOrigin?: string | undefined;
  requestingUrl: string | undefined;
  requestingWebContentsId: number | null;
  requestingWebContentsUrl: string | undefined;
}

export interface HarnessPermissionDiagnostic {
  allowed: boolean;
  embeddingOrigin: string | null;
  isMainFrame: boolean;
  permission: "geolocation" | "media";
  phase: "check" | "request";
  requestingOrigin: string | null;
  webContentsMatches: boolean;
}

export interface HarnessPermissionPolicyContext {
  getActiveHarnessOrigin: () => string | null;
  getMainWebContentsId: () => number | null;
  isLocationWebContents?: (id: number) => boolean;
  isMediaWebContents?: (id: number) => boolean;
  isDeviceLocked?: () => boolean;
  diagnostic?: (details: HarnessPermissionDiagnostic) => void;
}

function parseLocalHarnessOrigin(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    const port = Number(url.port);
    if (
      url.protocol !== "http:"
      || url.hostname !== "127.0.0.1"
      || url.username.length > 0
      || url.password.length > 0
      || url.port.length === 0
      || !Number.isInteger(port)
      || port < 1
      || port > 65_535
    ) {
      return null;
    }
    return value === url.origin ? url.origin : null;
  } catch {
    return null;
  }
}

function parseRequestOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username.length > 0 || url.password.length > 0) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function diagnosticRequestOrigin(
  requestingUrl: string | undefined,
  requestingOrigin: string | undefined
): string | null {
  for (const value of [requestingUrl, requestingOrigin]) {
    if (value === undefined) continue;
    const origin = parseRequestOrigin(value);
    if (origin !== null) return origin;
  }
  return null;
}

export function shouldAllowHarnessGeolocation(input: HarnessGeolocationPermissionInput): boolean {
  const activeHarnessOrigin = parseLocalHarnessOrigin(input.activeHarnessOrigin);
  if (activeHarnessOrigin === null) return false;
  if (
    input.mainWebContentsId === null
    || input.requestingWebContentsId === null
    || input.requestingWebContentsId !== input.mainWebContentsId
  ) {
    return false;
  }

  if (
    input.requestingWebContentsUrl === undefined
    || parseRequestOrigin(input.requestingWebContentsUrl) !== activeHarnessOrigin
  ) {
    return false;
  }

  const requestSources = [input.requestingOrigin, input.requestingUrl, input.embeddingOrigin]
    .filter((value): value is string => value !== undefined);
  if (requestSources.length === 0) return false;
  return requestSources.every(value => parseRequestOrigin(value) === activeHarnessOrigin);
}

export function shouldAllowHarnessMedia(input: HarnessMediaPermissionInput): boolean {
  const activeHarnessOrigin = parseLocalHarnessOrigin(input.activeHarnessOrigin);
  if (activeHarnessOrigin === null) return false;
  if (input.requestingWebContentsId === null) return false;

  const isMainWindow = input.mainWebContentsId !== null && input.requestingWebContentsId === input.mainWebContentsId;
  const webContentsAllowed = isMainWindow || (input.isMainFrame && input.isAllowedMediaWebContents);
  if (!webContentsAllowed) return false;

  if (
    input.requestingWebContentsUrl === undefined
    || parseRequestOrigin(input.requestingWebContentsUrl) !== activeHarnessOrigin
  ) {
    return false;
  }

  const requestSources = [input.requestingOrigin, input.securityOrigin, input.requestingUrl, input.embeddingOrigin]
    .filter((value): value is string => value !== undefined);
  if (requestSources.length === 0) return false;
  return requestSources.every(value => parseRequestOrigin(value) === activeHarnessOrigin);
}

function emitDiagnostic(
  context: HarnessPermissionPolicyContext,
  details: HarnessPermissionDiagnostic
): void {
  try {
    context.diagnostic?.(details);
  } catch {
    // Permission decisions must not depend on diagnostics being writable.
  }
}

export function installHarnessPermissionPolicy(
  permissionSession: Session,
  context: HarnessPermissionPolicyContext
): void {
  permissionSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (permission === "notifications" && context.isDeviceLocked?.()) return false;
    if (permission === "media") {
      const requestingWebContentsId = webContents?.id ?? null;
      const mainWebContentsId = context.getMainWebContentsId();
      const isAllowedMediaWebContents = requestingWebContentsId !== null
        && (context.isMediaWebContents?.(requestingWebContentsId) === true);
      const securityOrigin = (details as { securityOrigin?: string }).securityOrigin;
      const allowed = shouldAllowHarnessMedia({
        activeHarnessOrigin: context.getActiveHarnessOrigin(),
        embeddingOrigin: details.embeddingOrigin,
        isMainFrame: details.isMainFrame,
        mainWebContentsId,
        isAllowedMediaWebContents,
        requestingOrigin,
        securityOrigin,
        requestingUrl: details.requestingUrl,
        requestingWebContentsId,
        requestingWebContentsUrl: webContents === null || webContents.isDestroyed()
          ? undefined
          : webContents.getURL()
      });
      emitDiagnostic(context, {
        allowed,
        embeddingOrigin: diagnosticRequestOrigin(details.embeddingOrigin, undefined),
        isMainFrame: details.isMainFrame,
        permission: "media",
        phase: "check",
        requestingOrigin: diagnosticRequestOrigin(details.requestingUrl, securityOrigin ?? requestingOrigin),
        webContentsMatches: requestingWebContentsId !== null
          && (requestingWebContentsId === mainWebContentsId || isAllowedMediaWebContents)
      });
      return allowed;
    }
    if (permission !== "geolocation") return permission !== "deprecated-sync-clipboard-read";

    const requestingWebContentsId = webContents?.id ?? null;
    const mainWebContentsId = requestingWebContentsId !== null && details.isMainFrame && context.isLocationWebContents?.(requestingWebContentsId)
      ? requestingWebContentsId : context.getMainWebContentsId();
    const input: HarnessGeolocationPermissionInput = {
      activeHarnessOrigin: context.getActiveHarnessOrigin(),
      embeddingOrigin: details.embeddingOrigin,
      isMainFrame: details.isMainFrame,
      mainWebContentsId,
      requestingOrigin,
      requestingUrl: details.requestingUrl,
      requestingWebContentsId,
      requestingWebContentsUrl: webContents === null || webContents.isDestroyed()
        ? undefined
        : webContents.getURL()
    };
    const allowed = shouldAllowHarnessGeolocation(input);
    emitDiagnostic(context, {
      allowed,
      embeddingOrigin: diagnosticRequestOrigin(details.embeddingOrigin, undefined),
      isMainFrame: details.isMainFrame,
      permission,
      phase: "check",
      requestingOrigin: diagnosticRequestOrigin(details.requestingUrl, requestingOrigin),
      webContentsMatches: mainWebContentsId !== null && requestingWebContentsId === mainWebContentsId
    });
    return allowed;
  });

  permissionSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission === "notifications" && context.isDeviceLocked?.()) { callback(false); return; }
    if (permission === "media") {
      const requestingWebContentsId = webContents.id;
      const mainWebContentsId = context.getMainWebContentsId();
      const isAllowedMediaWebContents = context.isMediaWebContents?.(requestingWebContentsId) === true;
      const securityOrigin = (details as { securityOrigin?: string }).securityOrigin;
      const allowed = shouldAllowHarnessMedia({
        activeHarnessOrigin: context.getActiveHarnessOrigin(),
        embeddingOrigin: undefined,
        isMainFrame: details.isMainFrame,
        mainWebContentsId,
        isAllowedMediaWebContents,
        requestingOrigin: undefined,
        securityOrigin,
        requestingUrl: details.requestingUrl,
        requestingWebContentsId,
        requestingWebContentsUrl: webContents.isDestroyed() ? undefined : webContents.getURL()
      });
      emitDiagnostic(context, {
        allowed,
        embeddingOrigin: null,
        isMainFrame: details.isMainFrame,
        permission: "media",
        phase: "request",
        requestingOrigin: diagnosticRequestOrigin(details.requestingUrl, securityOrigin),
        webContentsMatches: requestingWebContentsId === mainWebContentsId || isAllowedMediaWebContents
      });
      callback(allowed);
      return;
    }
    if (permission !== "geolocation") {
      callback(true);
      return;
    }

    const requestingWebContentsId = webContents.id;
    const mainWebContentsId = details.isMainFrame && context.isLocationWebContents?.(requestingWebContentsId)
      ? requestingWebContentsId : context.getMainWebContentsId();
    const input: HarnessGeolocationPermissionInput = {
      activeHarnessOrigin: context.getActiveHarnessOrigin(),
      embeddingOrigin: undefined,
      isMainFrame: details.isMainFrame,
      mainWebContentsId,
      requestingOrigin: undefined,
      requestingUrl: details.requestingUrl,
      requestingWebContentsId,
      requestingWebContentsUrl: webContents.isDestroyed() ? undefined : webContents.getURL()
    };
    const allowed = shouldAllowHarnessGeolocation(input);
    emitDiagnostic(context, {
      allowed,
      embeddingOrigin: null,
      isMainFrame: details.isMainFrame,
      permission,
      phase: "request",
      requestingOrigin: diagnosticRequestOrigin(details.requestingUrl, undefined),
      webContentsMatches: mainWebContentsId !== null && requestingWebContentsId === mainWebContentsId
    });
    callback(allowed);
  });
}
