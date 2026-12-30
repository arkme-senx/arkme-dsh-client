import { describe, expect, test } from "vitest";
import {
  ArkmeDeepLinkQueue,
  createDeepLinkHarnessUrl,
  createProtocolClientRegistration,
  createExtensionShareHarnessUrl,
  findArkmeDeepLink,
  parseArkmeDeepLink,
  sanitizeNavigationError
} from "../src/deep-link.js";

const SHARE_REF = "extshare_0123456789abcdef0123456789abcdef";
const LINK = `arkme://extensions/share/${SHARE_REF}`;
const AUTHOR_CHAT_LINK = `${LINK}/author-chat`;
const AUTHOR_WORLD_LINK = `${LINK}/author-world`;
const TEST_LINK = `arkme-test://extensions/share/${SHARE_REF}`;

describe("Arkme desktop deep links", () => {
  test("accepts only the exact extension share URL", () => {
    expect(parseArkmeDeepLink(LINK)).toEqual({ kind: "extension-share", shareRef: SHARE_REF });

    for (const invalid of [
      `arkme://extensions/share/${SHARE_REF}/`,
      `arkme://extensions/share/${SHARE_REF}?install=1`,
      `arkme://extensions/share/${SHARE_REF}#extra`,
      `arkme://user:password@extensions/share/${SHARE_REF}`,
      `arkme://extensions:99/share/${SHARE_REF}`,
      "arkme://extensions/share/extshare_BAD",
      `https://extensions/share/${SHARE_REF}`
    ]) {
      expect(parseArkmeDeepLink(invalid)).toBeUndefined();
    }
  });

  test("accepts the two supported author actions without exposing author data", () => {
    expect(parseArkmeDeepLink(AUTHOR_CHAT_LINK)).toEqual({
      kind: "extension-share",
      shareRef: SHARE_REF,
      action: "author-chat"
    });
    expect(parseArkmeDeepLink(AUTHOR_WORLD_LINK)).toEqual({
      kind: "extension-share",
      shareRef: SHARE_REF,
      action: "author-world"
    });

    for (const invalid of [
      `${LINK}/install`,
      `${AUTHOR_CHAT_LINK}/`,
      `${AUTHOR_WORLD_LINK}?user_id=1`,
      `${AUTHOR_WORLD_LINK}#extra`
    ]) {
      expect(parseArkmeDeepLink(invalid)).toBeUndefined();
    }
  });

  test("finds a valid protocol argument without accepting prefixed command options", () => {
    expect(findArkmeDeepLink(["arkme.exe", "--flag", LINK])).toEqual({
      kind: "extension-share",
      shareRef: SHARE_REF
    });
    expect(findArkmeDeepLink([`--url=${LINK}`])).toBeUndefined();
  });

  test("registers packaged apps directly and development apps through their entry point", () => {
    expect(createProtocolClientRegistration(false, "/Applications/arkme", undefined)).toEqual({
      scheme: "arkme"
    });
    expect(createProtocolClientRegistration(true, "C:\\Electron\\electron.exe", "C:\\src\\arkme")).toEqual({
      scheme: "arkme",
      executable: "C:\\Electron\\electron.exe",
      args: ["C:\\src\\arkme"]
    });
    expect(createProtocolClientRegistration(
      false,
      "/Applications/arkme Test",
      undefined,
      "arkme-test"
    )).toEqual({ scheme: "arkme-test" });
  });

  test("accepts the isolated test scheme only when the test application requests it", () => {
    expect(parseArkmeDeepLink(TEST_LINK)).toBeUndefined();
    expect(parseArkmeDeepLink(TEST_LINK, "arkme-test")).toEqual({
      kind: "extension-share",
      shareRef: SHARE_REF
    });
    expect(parseArkmeDeepLink(LINK, "arkme-test")).toBeUndefined();
    expect(findArkmeDeepLink(["arkme-test.exe", TEST_LINK], "arkme-test")).toEqual({
      kind: "extension-share",
      shareRef: SHARE_REF
    });
  });

  test("converts a desktop intent into the existing fragment-only DSH route", () => {
    expect(createExtensionShareHarnessUrl("http://127.0.0.1:41234/", {
      kind: "extension-share",
      shareRef: SHARE_REF
    })).toBe(`http://127.0.0.1:41234/#/arkme/extensions/share/${SHARE_REF}`);

    expect(createExtensionShareHarnessUrl("http://127.0.0.1:41234/", {
      kind: "extension-share",
      shareRef: SHARE_REF,
      action: "author-chat"
    })).toBe(`http://127.0.0.1:41234/#/arkme/extensions/share/${SHARE_REF}/author-chat`);
  });

  test("keeps the newest pending intent until that exact intent is delivered", () => {
    const queue = new ArkmeDeepLinkQueue();
    const first = parseArkmeDeepLink(LINK)!;
    const second = parseArkmeDeepLink("arkme://extensions/share/extshare_abcdefabcdefabcdefabcdefabcdefab")!;

    queue.push(first);
    queue.push(second);
    expect(queue.peek()).toEqual(second);
    queue.markDelivered(first);
    expect(queue.peek()).toEqual(second);
    queue.markDelivered(second);
    expect(queue.peek()).toBeUndefined();
  });

  test("keeps author actions for the same share reference as distinct intents", () => {
    const queue = new ArkmeDeepLinkQueue();
    const chat = parseArkmeDeepLink(AUTHOR_CHAT_LINK)!;
    const world = parseArkmeDeepLink(AUTHOR_WORLD_LINK)!;

    queue.push(chat);
    queue.push(world);
    queue.markDelivered(chat);
    expect(queue.peek()).toEqual(world);
    queue.markDelivered(world);
    expect(queue.peek()).toBeUndefined();
  });

  test("parses strict arkme://miniapp/open links with declared route params and shareRef", () => {
    const extId = "mp-0123456789abcdef0123456789abcdef";
    const url = `arkme://miniapp/open?extensionId=${extId}&shareRef=${SHARE_REF}&page=reports/daily&team_jotmo_id=team_alpha&ticket_uid=t-1&date=2026-12-29`;
    expect(parseArkmeDeepLink(url)).toEqual({
      kind: "miniapp-open",
      extensionId: extId,
      shareRef: SHARE_REF,
      page: "reports/daily",
      params: {
        team_jotmo_id: "team_alpha",
        ticket_uid: "t-1",
        date: "2026-12-29"
      }
    });
    expect(createDeepLinkHarnessUrl("http://127.0.0.1:41234/", parseArkmeDeepLink(url)!)).toBe(
      `http://127.0.0.1:41234/#/arkme/miniapp?extensionId=${extId}&shareRef=${SHARE_REF}&page=reports/daily&date=2026-12-29&team_jotmo_id=team_alpha&ticket_uid=t-1`
    );
    expect(parseArkmeDeepLink(`arkme-test://miniapp/open?extensionId=${extId}`, "arkme-test")).toEqual({
      kind: "miniapp-open",
      extensionId: extId
    });
    expect(parseArkmeDeepLink(`arkme-test://miniapp/open?extensionId=${extId}`, "arkme")).toBeUndefined();
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}`, "arkme-test")).toBeUndefined();
  });

  test("rejects malformed, double-encoded, duplicate, unknown, proto-polluting, and oversized miniapp deep links", () => {
    const extId = "mp-0123456789abcdef0123456789abcdef";
    const oversized = `arkme://miniapp/open?extensionId=${extId}&ticket_uid=${"a".repeat(1024)}`;
    for (const invalid of [
      `arkme://miniapp/open?`,
      `arkme://miniapp/open`,
      `arkme://miniapp/open/?extensionId=${extId}`,
      `arkme://miniapp/other?extensionId=${extId}`,
      `arkme://miniapp/open?extensionId=bad-id`,
      `arkme://miniapp/open?extensionId=${extId}&shareRef=extshare_bad`,
      `arkme://miniapp/open?extensionId=${extId}&extensionId=${extId}`,
      `arkme://miniapp/open?extensionId=${extId}&extensionid=${extId}`,
      `arkme://miniapp/open?extensionId=${extId}&unknown=1`,
      `arkme://miniapp/open?extensionId=${extId}&launchParams=x`,
      `arkme://miniapp/open?extensionId=${extId}&team_id=123`,
      `arkme://miniapp/open?extensionId=${extId}&__proto__=pollute`,
      `arkme://miniapp/open?extensionId=${extId}&constructor=pollute`,
      `arkme://miniapp/open?extensionId=${extId}&page=..%2Fsecret`,
      `arkme://miniapp/open?extensionId=${extId}&page=../secret`,
      `arkme://miniapp/open?extensionId=${extId}&page=a%252fb`,
      `arkme://miniapp/open?extensionId=${extId}&page=reports%2Fdaily`,
      `arkme://miniapp/open?extensionId=${extId}&page=https://evil.com`,
      `arkme://miniapp/open?extensionId=${extId}&ticket_uid=%ZZ`,
      `arkme://miniapp/open?extensionId=${extId}&ticket_uid=a\\b`,
      `arkme://miniapp/open?extensionId=${extId}&date=2026-02-30`,
      `arkme://miniapp/open?extensionId=${extId}#frag`,
      `arkme://miniapp:80/open?extensionId=${extId}`,
      `arkme://u:p@miniapp/open?extensionId=${extId}`,
      oversized
    ]) {
      expect(parseArkmeDeepLink(invalid), invalid).toBeUndefined();
    }
  });

  test("distinguishes miniapp intents in ArkmeDeepLinkQueue and keeps newest", () => {
    const queue = new ArkmeDeepLinkQueue();
    const extId = "mp-0123456789abcdef0123456789abcdef";
    const first = parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=home`)!;
    const second = parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=reports/daily`)!;
    queue.push(first);
    queue.push(second);
    queue.markDelivered(first);
    expect(queue.peek()).toEqual(second);
    queue.markDelivered(second);
    expect(queue.peek()).toBeUndefined();
  });

  test("rejects miniapp URIs whose re-encoded fields or hash exceed delivery limits", () => {
    const extId = "mp-0123456789abcdef0123456789abcdef";
    // Each ':' expands to '%3A' (1 -> 3 chars), keeping raw URI < 1024 while encoded field > 256.
    const colonExpandedField = `arkme://miniapp/open?extensionId=${extId}&ticket_uid=${":".repeat(90)}`;
    expect(colonExpandedField.length).toBeLessThan(1024);
    expect(parseArkmeDeepLink(colonExpandedField)).toBeUndefined();

    // Multiple fields individually valid after encoding, but combined serialized hash > 1024.
    const combinedExpanded = `arkme://miniapp/open?extensionId=${extId}`
      + `&ticket_uid=${":".repeat(80)}`
      + `&conversation_id=${":".repeat(80)}`
      + `&task_id=${":".repeat(80)}`
      + `&turn_id=${":".repeat(80)}`;
    expect(combinedExpanded.length).toBeLessThan(1024);
    expect(parseArkmeDeepLink(combinedExpanded)).toBeUndefined();

    // Boundary check: raw URI up to 1024 whose serialized hash fits <= 1024 is accepted.
    const prefix = `arkme://miniapp/open?extensionId=${extId}&shareRef=${SHARE_REF}`
      + `&page=${"h".repeat(128)}&conversation_id=${"b".repeat(128)}&subtab=${"g".repeat(64)}`
      + `&tab=${"f".repeat(64)}&task_id=${"c".repeat(128)}&team_jotmo_id=${"e".repeat(64)}&turn_id=${"d".repeat(128)}&ticket_uid=`;
    const maxRawTicketLen = 1024 - prefix.length;
    expect(maxRawTicketLen).toBeGreaterThan(0);
    expect(maxRawTicketLen).toBeLessThanOrEqual(128);
    const maxValidUri = `${prefix}${"a".repeat(maxRawTicketLen)}`;
    expect(maxValidUri.length).toBe(1024);
    const maxValidIntent = parseArkmeDeepLink(maxValidUri)!;
    expect(maxValidIntent).toBeDefined();
    const maxValidHash = `#${createDeepLinkHarnessUrl("http://127.0.0.1:41234/", maxValidIntent).split("#")[1]!}`;
    expect(maxValidHash.length).toBeLessThanOrEqual(1024);

    // Expanding ':' -> '%3A' pushes serialized hash past 1024 even while raw URI stays < 1024 (rejected before enqueue).
    const encodedExpandUri = `${prefix}${":".repeat(50)}`;
    expect(encodedExpandUri.length).toBeLessThan(1024);
    expect(parseArkmeDeepLink(encodedExpandUri)).toBeUndefined();
  });

  test("preserves team alerts source_kind and normalizes user_id=0 only on alerts", () => {
    const extId = "mp-0123456789abcdef0123456789abcdef";
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=alerts&user_id=0&source_kind=prompt_input`)).toEqual({
      kind: "miniapp-open",
      extensionId: extId,
      page: "alerts",
      params: { source_kind: "prompt_input" }
    });
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&user_id=0&page=alerts&source_kind=sop_doc`)).toEqual({
      kind: "miniapp-open",
      extensionId: extId,
      page: "alerts",
      params: { source_kind: "sop_doc" }
    });
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=alerts&user_id=11&source_kind=all`)).toEqual({
      kind: "miniapp-open",
      extensionId: extId,
      page: "alerts",
      params: { source_kind: "all", user_id: "11" }
    });
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=member&user_id=0`)).toBeUndefined();
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=task&user_id=0`)).toBeUndefined();
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=task&user_id=0&conversation_id=conv-1`)).toEqual({
      kind: "miniapp-open",
      extensionId: extId,
      page: "task",
      params: { conversation_id: "conv-1" }
    });
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&user_id=0&ticket_uid=t-9`)).toEqual({
      kind: "miniapp-open",
      extensionId: extId,
      params: { ticket_uid: "t-9" }
    });
    expect(parseArkmeDeepLink(`arkme://miniapp/open?extensionId=${extId}&page=alerts&source_kind=unknown`)).toBeUndefined();
  });

  test("sanitizes deep-link URLs out of navigation error messages and stacks while preserving code and errno", () => {
    const extId = "mp-0123456789abcdef0123456789abcdef";
    const targetUrl = `http://127.0.0.1:41234/#/arkme/miniapp?extensionId=${extId}&shareRef=${SHARE_REF}&ticket_uid=secret-1`;
    const rawError = Object.assign(
      new Error(`ERR_FAILED (-2) loading '${targetUrl}'`),
      { code: "ERR_FAILED", errno: -2 }
    );
    rawError.stack = `Error: ERR_FAILED (-2) loading '${targetUrl}'\n    at navigate (${targetUrl}:1:1)`;
    const sanitized = sanitizeNavigationError(rawError, targetUrl) as Error & { code?: string; errno?: number };
    expect(sanitized.code).toBe("ERR_FAILED");
    expect(sanitized.errno).toBe(-2);
    expect(sanitized.message).toContain("http://127.0.0.1:41234/#/arkme/miniapp");
    expect(sanitized.message).not.toContain(SHARE_REF);
    expect(sanitized.message).not.toContain("secret-1");
    expect(sanitized.stack).not.toContain(SHARE_REF);
    expect(sanitized.stack).not.toContain("secret-1");
  });
});
