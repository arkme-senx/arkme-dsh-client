import { describe, expect, it } from "vitest";
import {
  buildCleanDocsUrl,
  decideDocsNavigation,
  docsPartitionForAccount,
  isAllowedDocsOnlineOrigin,
  sanitizeDocsReturnPath,
} from "../src/docs-miniapp-policy.js";

describe("docs-miniapp-policy", () => {
  it("pins exact first-party docs origins per environment", () => {
    expect(isAllowedDocsOnlineOrigin("https://docs.jotmo.cc/?node=nd_1", false)).toBe(true);
    expect(isAllowedDocsOnlineOrigin("https://jotmo-docs.senguo.me/?node=nd_1", false)).toBe(false);
    expect(isAllowedDocsOnlineOrigin("https://jotmo-docs.senguo.me/?node=nd_1", true)).toBe(true);
    expect(isAllowedDocsOnlineOrigin("http://docs.jotmo.cc/", true)).toBe(false);
    expect(isAllowedDocsOnlineOrigin("https://docs.jotmo.cc.evil.com/", true)).toBe(false);
    expect(isAllowedDocsOnlineOrigin("https://user:pass@docs.jotmo.cc/", true)).toBe(false);
  });

  it("permits only docs origins and exact loopback SSO completion inside WebContentsView", () => {
    const opts = { allowTestOrigin: false, loopbackOrigin: "http://127.0.0.1:4173" };
    expect(decideDocsNavigation("https://docs.jotmo.cc/?node=nd_1", opts)).toBe("allow");
    expect(
      decideDocsNavigation("http://127.0.0.1:4173/arkme-self/api/docs-sso/complete?nonce=abc", opts)
    ).toBe("allow");
    // localhost <-> 127.0.0.1 loopback equivalence on exact same port MUST be allowed, different port rejected.
    expect(
      decideDocsNavigation("http://127.0.0.1:4173/arkme-self/api/docs-sso/complete?nonce=abc", {
        allowTestOrigin: false,
        loopbackOrigin: "http://localhost:4173",
      })
    ).toBe("allow");
    expect(
      decideDocsNavigation("http://127.0.0.1:4174/arkme-self/api/docs-sso/complete?nonce=abc", opts)
    ).toBe("external");
    // Arbitrary loopback paths MUST NOT be allowed inside Docs WebContentsView.
    expect(decideDocsNavigation("http://127.0.0.1:4173/arkme-self/api/other", opts)).toBe("external");
    expect(decideDocsNavigation("https://github.com/arkme-senx", opts)).toBe("external");
    expect(decideDocsNavigation("file:///etc/passwd", opts)).toBe("deny");
    expect(decideDocsNavigation("javascript:alert(1)", opts)).toBe("deny");
  });

  it("creates deterministic account-isolated partitions and sanitizes return paths", () => {
    const p1 = docsPartitionForAccount("prod:11");
    const p2 = docsPartitionForAccount("prod:22");
    expect(p1).toMatch(/^persist:docs-[0-9a-f]{16}$/);
    expect(p1).not.toBe(p2);

    expect(sanitizeDocsReturnPath("/?node=nd_abc&team_id=3")).toBe("/?node=nd_abc&team_id=3");
    expect(sanitizeDocsReturnPath("/share/pub_slug")).toBe("/share/pub_slug");
    expect(sanitizeDocsReturnPath("//evil.com/phish")).toBe("/");
    expect(sanitizeDocsReturnPath("https://evil.com")).toBe("/");
    expect(buildCleanDocsUrl("https://docs.jotmo.cc", "/?node=nd_abc")).toBe("https://docs.jotmo.cc/?node=nd_abc");
  });
});
