import type { ArkmeProtocol } from "./app-identity.js";

export const ARKME_PROTOCOL = "arkme";
export const ARKME_MINIAPP_DEEPLINK_MAX_URI_LEN = 1024;
export const ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN = 256;
export const ARKME_MINIAPP_DEEPLINK_MAX_PAGE_LEN = 128;

const SHARE_REF_PATTERN = /^extshare_[0-9a-f]{32}$/;
const MINIAPP_EXTENSION_ID_PATTERN = /^(?:mp-[0-9a-f]{32}|sys-[a-z0-9-]{1,124})$/;
const MINIAPP_PAGE_PATTERN = /^[a-zA-Z0-9/_-]{1,128}$/;
const TEAM_JOTMO_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]{0,14}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ROUTE_VALUE_PATTERN = /^[a-zA-Z0-9._:@-]+$/;
const FORBIDDEN_RAW_PATTERNS = /\\|%25|%2f|%5c|%2e/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const PROTO_POLLUTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_MINIAPP_ROUTE_KEYS = new Set([
  "team_ref",
  "team_jotmo_id",
  "ticket_uid",
  "user_id",
  "task_id",
  "turn_id",
  "conversation_id",
  "tab",
  "subtab",
  "date",
  "source_kind"
]);

const ALLOWED_ALERT_SOURCE_KINDS = new Set(["all", "prompt_input", "sop_doc"]);

const ALLOWED_MINIAPP_QUERY_KEYS = new Set([
  "extensionid",
  "shareref",
  "page",
  ...ALLOWED_MINIAPP_ROUTE_KEYS
]);

export type ArkmeExtensionShareAction = "author-chat" | "author-world";

export interface ArkmeExtensionShareDeepLink {
  kind: "extension-share";
  shareRef: string;
  action?: ArkmeExtensionShareAction;
}

export interface ArkmeMiniAppOpenDeepLink {
  kind: "miniapp-open";
  extensionId: string;
  page?: string;
  shareRef?: string;
  params?: Readonly<Record<string, string>>;
}

export type ArkmeDeepLinkIntent = ArkmeExtensionShareDeepLink | ArkmeMiniAppOpenDeepLink;

export type ArkmeProtocolClientRegistration =
  | { scheme: ArkmeProtocol }
  | { scheme: ArkmeProtocol; executable: string; args: string[] };

export function createProtocolClientRegistration(
  defaultApp: boolean,
  execPath: string,
  appEntryPath: string | undefined,
  protocol: ArkmeProtocol = ARKME_PROTOCOL
): ArkmeProtocolClientRegistration {
  return defaultApp && appEntryPath !== undefined
    ? { scheme: protocol, executable: execPath, args: [appEntryPath] }
    : { scheme: protocol };
}

function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() + 1 === month
    && date.getUTCDate() === day;
}

function decodeStrictComponent(raw: string): string | undefined {
  if (raw.length > ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN) return undefined;
  if (FORBIDDEN_RAW_PATTERNS.test(raw) || CONTROL_CHAR_PATTERN.test(raw)) return undefined;
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.length > ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN) return undefined;
    if (CONTROL_CHAR_PATTERN.test(decoded) || decoded.includes("\\")) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

function sanitizeMiniAppPage(rawValue: string): string | undefined {
  const cleaned = rawValue.replace(/^\/+/, "");
  if (
    cleaned === ""
    || cleaned.length > ARKME_MINIAPP_DEEPLINK_MAX_PAGE_LEN
    || cleaned.includes("..")
    || cleaned.includes("://")
    || !MINIAPP_PAGE_PATTERN.test(cleaned)
  ) return undefined;
  return cleaned;
}

function canOmitZeroUserId(page: string | undefined, hasTaskLocator: boolean): boolean {
  const lowerPage = page?.toLowerCase();
  return lowerPage === "alerts" || ((lowerPage === "task" || !lowerPage) && hasTaskLocator);
}

export function redactDiagnosticUrl(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined || rawUrl === "") return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "arkme:" || parsed.protocol === "arkme-test:") {
      if (parsed.hostname === "miniapp") return `${parsed.protocol}//miniapp/open`;
      if (parsed.hostname === "extensions" && parsed.pathname.startsWith("/share/")) {
        return `${parsed.protocol}//extensions/share`;
      }
      return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
    }
    if (parsed.hash.startsWith("#/arkme/miniapp")) {
      return `${parsed.origin}${parsed.pathname}#/arkme/miniapp`;
    }
    if (parsed.hash.startsWith("#/arkme/extensions/share/")) {
      return `${parsed.origin}${parsed.pathname}#/arkme/extensions/share`;
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

function redactDiagnosticText(text: string, targetUrl?: string): string {
  let out = text;
  if (targetUrl !== undefined && targetUrl !== "") {
    const redactedTarget = redactDiagnosticUrl(targetUrl);
    if (redactedTarget !== undefined && redactedTarget !== targetUrl) {
      out = out.split(targetUrl).join(redactedTarget);
    }
  }
  return out.replace(
    /(?:arkme(?:-test)?:\/\/[^\s"'()<>]+|https?:\/\/[^\s"'()<>]+#\/arkme\/(?:miniapp|extensions\/share\/)[^\s"'()<>]+)/gi,
    match => redactDiagnosticUrl(match) ?? match
  );
}

export function sanitizeNavigationError(error: unknown, targetUrl: string): Error {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const sanitized = new Error(redactDiagnosticText(rawMessage, targetUrl));
  if (error instanceof Error) {
    sanitized.name = error.name;
    if (error.stack !== undefined) {
      sanitized.stack = redactDiagnosticText(error.stack, targetUrl);
    }
    const code = (error as { code?: unknown }).code;
    const errno = (error as { errno?: unknown }).errno;
    if (typeof code === "string" || typeof code === "number") {
      (sanitized as { code?: string | number }).code = code;
    }
    if (typeof errno === "number") {
      (sanitized as { errno?: number }).errno = errno;
    }
  }
  return sanitized;
}

function isValidMiniAppRouteParam(key: string, value: string): boolean {
  if (value === "" || value.length > 128 || value.includes("..") || value.includes("://")) return false;
  if (key === "team_ref" || key === "user_id") return POSITIVE_INT_PATTERN.test(value);
  if (key === "source_kind") return ALLOWED_ALERT_SOURCE_KINDS.has(value);
  if (key === "team_jotmo_id") return TEAM_JOTMO_ID_PATTERN.test(value);
  if (key === "date") return isValidIsoCalendarDate(value);
  if (key === "tab" || key === "subtab") return value.length <= 64 && SAFE_ROUTE_VALUE_PATTERN.test(value);
  return SAFE_ROUTE_VALUE_PATTERN.test(value);
}

function isEncodedMiniAppIntentWithinLimits(intent: ArkmeMiniAppOpenDeepLink): boolean {
  if (encodeURIComponent(intent.extensionId).length > ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN) return false;
  if (intent.shareRef !== undefined && encodeURIComponent(intent.shareRef).length > ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN) {
    return false;
  }
  if (intent.page !== undefined) {
    const encodedPage = intent.page.split("/").map(encodeURIComponent).join("/");
    if (encodedPage.length > ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN) return false;
  }
  if (intent.params !== undefined) {
    for (const [key, value] of Object.entries(intent.params)) {
      if (
        encodeURIComponent(key).length > ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN
        || encodeURIComponent(value).length > ARKME_MINIAPP_DEEPLINK_MAX_FIELD_LEN
      ) return false;
    }
  }
  const hash = `#/arkme/miniapp?${serializeMiniAppIntentParams(intent)}`;
  return hash.length <= ARKME_MINIAPP_DEEPLINK_MAX_URI_LEN;
}

function parseMiniAppOpenDeepLink(raw: string, url: URL): ArkmeMiniAppOpenDeepLink | undefined {
  if (url.pathname !== "/open" || url.search === "" || url.hash !== "") return undefined;
  const queryStart = raw.indexOf("?");
  if (queryStart < 0) return undefined;
  const rawQuery = raw.slice(queryStart + 1);
  if (rawQuery === "" || rawQuery.includes("#")) return undefined;

  const seenLower = new Set<string>();
  let extensionId: string | undefined;
  let shareRef: string | undefined;
  let page: string | undefined;
  let rawUserId: string | undefined;
  const params: Record<string, string> = {};
  let paramCount = 0;

  for (const segment of rawQuery.split("&")) {
    if (segment === "") return undefined;
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) return undefined;
    const rawKey = segment.slice(0, eqIdx);
    const rawVal = segment.slice(eqIdx + 1);
    const key = decodeStrictComponent(rawKey);
    const value = decodeStrictComponent(rawVal);
    if (key === undefined || value === undefined || key === "") return undefined;
    const lowerKey = key.toLowerCase();
    if (PROTO_POLLUTION_KEYS.has(lowerKey) || seenLower.has(lowerKey)) return undefined;
    if (!ALLOWED_MINIAPP_QUERY_KEYS.has(lowerKey)) return undefined;
    seenLower.add(lowerKey);

    if (lowerKey === "extensionid") {
      if (key !== "extensionId" || !MINIAPP_EXTENSION_ID_PATTERN.test(value)) return undefined;
      extensionId = value;
      continue;
    }
    if (lowerKey === "shareref") {
      if (key !== "shareRef" || !SHARE_REF_PATTERN.test(value)) return undefined;
      shareRef = value;
      continue;
    }
    if (lowerKey === "page") {
      if (key !== "page") return undefined;
      const safePage = sanitizeMiniAppPage(value);
      if (safePage === undefined) return undefined;
      page = safePage;
      continue;
    }
    if (key === "user_id") {
      rawUserId = value;
      continue;
    }
    if (key !== lowerKey || !ALLOWED_MINIAPP_ROUTE_KEYS.has(key) || !isValidMiniAppRouteParam(key, value)) {
      return undefined;
    }
    params[key] = value;
    paramCount += 1;
  }

  if (rawUserId !== undefined) {
    const hasTaskLocator = Boolean(params.ticket_uid || params.task_id || params.conversation_id);
    if (rawUserId === "0" && canOmitZeroUserId(page, hasTaskLocator)) {
      // Contract: explicit user_id=0 means all-team alerts or server-resolved task owner; omit it.
    } else if (!isValidMiniAppRouteParam("user_id", rawUserId)) {
      return undefined;
    } else {
      params.user_id = rawUserId;
      paramCount += 1;
    }
  }

  if (extensionId === undefined) return undefined;
  const intent: ArkmeMiniAppOpenDeepLink = {
    kind: "miniapp-open",
    extensionId,
    ...(page === undefined ? {} : { page }),
    ...(shareRef === undefined ? {} : { shareRef }),
    ...(paramCount === 0 ? {} : { params })
  };
  return isEncodedMiniAppIntentWithinLimits(intent) ? intent : undefined;
}

export function parseArkmeDeepLink(
  raw: string,
  protocol: ArkmeProtocol = ARKME_PROTOCOL
): ArkmeDeepLinkIntent | undefined {
  if (raw.length === 0 || raw.length > ARKME_MINIAPP_DEEPLINK_MAX_URI_LEN) return undefined;
  if (CONTROL_CHAR_PATTERN.test(raw) || raw.includes("\\")) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== `${protocol}:`
    || url.username !== ""
    || url.password !== ""
    || url.port !== ""
    || url.hash !== ""
  ) return undefined;

  if (url.hostname === "miniapp") {
    return parseMiniAppOpenDeepLink(raw, url);
  }

  if (url.hostname !== "extensions" || url.search !== "") return undefined;
  const match = /^\/share\/([^/]+)(?:\/(author-chat|author-world))?$/.exec(url.pathname);
  const shareRef = match?.[1];
  if (shareRef === undefined || !SHARE_REF_PATTERN.test(shareRef)) return undefined;
  const action = match?.[2] as ArkmeExtensionShareAction | undefined;
  return action === undefined
    ? { kind: "extension-share", shareRef }
    : { kind: "extension-share", shareRef, action };
}

export function findArkmeDeepLink(
  argv: readonly string[],
  protocol: ArkmeProtocol = ARKME_PROTOCOL
): ArkmeDeepLinkIntent | undefined {
  for (const argument of argv) {
    const intent = parseArkmeDeepLink(argument, protocol);
    if (intent !== undefined) return intent;
  }
  return undefined;
}

function serializeMiniAppIntentParams(intent: ArkmeMiniAppOpenDeepLink): string {
  const parts: string[] = [`extensionId=${encodeURIComponent(intent.extensionId)}`];
  if (intent.shareRef !== undefined) {
    parts.push(`shareRef=${encodeURIComponent(intent.shareRef)}`);
  }
  if (intent.page !== undefined) {
    parts.push(`page=${intent.page.split("/").map(encodeURIComponent).join("/")}`);
  }
  if (intent.params !== undefined) {
    const sortedKeys = Object.keys(intent.params).sort();
    for (const key of sortedKeys) {
      const value = intent.params[key];
      if (value !== undefined) {
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
      }
    }
  }
  return parts.join("&");
}

export function createDeepLinkHarnessUrl(
  harnessUrl: string,
  intent: ArkmeDeepLinkIntent
): string {
  const base = new URL(harnessUrl);
  if (
    base.protocol !== "http:"
    || base.hostname !== "127.0.0.1"
    || base.username !== ""
    || base.password !== ""
    || base.port === ""
  ) throw new TypeError("Harness deep-link target must be a loopback HTTP origin");
  if (intent.kind === "extension-share") {
    const actionSuffix = intent.action === undefined ? "" : `/${intent.action}`;
    return `${base.origin}/#/arkme/extensions/share/${intent.shareRef}${actionSuffix}`;
  }
  const hash = `#/arkme/miniapp?${serializeMiniAppIntentParams(intent)}`;
  if (hash.length > ARKME_MINIAPP_DEEPLINK_MAX_URI_LEN) {
    throw new RangeError("MiniApp deep-link hash exceeds maximum length");
  }
  return `${base.origin}/${hash}`;
}

export function createExtensionShareHarnessUrl(
  harnessUrl: string,
  intent: ArkmeExtensionShareDeepLink
): string {
  return createDeepLinkHarnessUrl(harnessUrl, intent);
}

function sameParams(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || left[key] !== right[key]) {
      return false;
    }
  }
  return true;
}

function sameIntent(left: ArkmeDeepLinkIntent, right: ArkmeDeepLinkIntent): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "extension-share" && right.kind === "extension-share") {
    return left.shareRef === right.shareRef && left.action === right.action;
  }
  if (left.kind === "miniapp-open" && right.kind === "miniapp-open") {
    return left.extensionId === right.extensionId
      && left.shareRef === right.shareRef
      && left.page === right.page
      && sameParams(left.params, right.params);
  }
  return false;
}

export class ArkmeDeepLinkQueue {
  private pending: ArkmeDeepLinkIntent | undefined;

  push(intent: ArkmeDeepLinkIntent): void {
    this.pending = intent;
  }

  peek(): ArkmeDeepLinkIntent | undefined {
    return this.pending;
  }

  markDelivered(intent: ArkmeDeepLinkIntent): void {
    if (this.pending !== undefined && sameIntent(this.pending, intent)) {
      this.pending = undefined;
    }
  }
}
