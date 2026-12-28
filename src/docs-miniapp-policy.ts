// PARITY_SPEC: docs/feature-parity/miniapp-desktop-window.md
// PARITY_SPEC: jotmo-docs/docs/feature-parity/web-docs-and-sheets-suite.md
import { createHash } from "node:crypto";

export const DOCS_MINIAPP_TOOLBAR_HEIGHT_PX = 36;
export const DOCS_MINIAPP_DEFAULT_WIDTH = 1220;
export const DOCS_MINIAPP_DEFAULT_HEIGHT = 820;
export const DOCS_MINIAPP_MIN_WIDTH = 640;
export const DOCS_MINIAPP_MIN_HEIGHT = 520;

const PROD_DOCS_ORIGINS = new Set(["https://docs.jotmo.cc"]);
const TEST_DOCS_ORIGINS = new Set(["https://docs.jotmo.cc", "https://jotmo-docs.senguo.me"]);

export type DocsNavigationDecision = "allow" | "external" | "deny";

export function isAllowedDocsOnlineOrigin(rawUrl: string, allowTestOrigin: boolean): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    const origin = parsed.origin.toLowerCase();
    return allowTestOrigin ? TEST_DOCS_ORIGINS.has(origin) : PROD_DOCS_ORIGINS.has(origin);
  } catch {
    return false;
  }
}

export function isAllowedLoopbackSsoCompleteUrl(rawUrl: string, loopbackOrigin: string | null | undefined): boolean {
  if (!loopbackOrigin) return false;
  try {
    const expected = new URL(loopbackOrigin);
    const target = new URL(rawUrl);
    if (target.protocol !== "http:" || expected.protocol !== "http:") return false;
    const isLoopbackHost = (h: string): boolean => h === "127.0.0.1" || h === "localhost";
    if (!isLoopbackHost(target.hostname) || !isLoopbackHost(expected.hostname)) return false;
    if (!target.port || target.port !== expected.port) return false;
    return target.pathname === "/arkme-self/api/docs-sso/complete";
  } catch {
    return false;
  }
}

export function decideDocsNavigation(
  targetUrl: string,
  options: { allowTestOrigin: boolean; loopbackOrigin?: string | null }
): DocsNavigationDecision {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return "deny";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "deny";
  }
  if (isAllowedDocsOnlineOrigin(targetUrl, options.allowTestOrigin)) {
    return "allow";
  }
  if (isAllowedLoopbackSsoCompleteUrl(targetUrl, options.loopbackOrigin)) {
    return "allow";
  }
  return "external";
}

export function docsPartitionForAccount(accountKey: string): string {
  const clean = accountKey.trim();
  const digest = createHash("sha256").update(clean || "anonymous").digest("hex").slice(0, 16);
  return `persist:docs-${digest}`;
}

export function sanitizeDocsReturnPath(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return "/";
  }
  try {
    const parsed = new URL(trimmed, "https://docs.jotmo.local");
    if (parsed.origin !== "https://docs.jotmo.local") return "/";
    if (parsed.pathname !== "/" && !parsed.pathname.startsWith("/share/")) return "/";
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "/";
  }
}

export function buildCleanDocsUrl(docsOrigin: string, returnPath: string): string {
  const safePath = sanitizeDocsReturnPath(returnPath);
  const parsed = new URL(docsOrigin);
  return `${parsed.origin}${safePath}`;
}
