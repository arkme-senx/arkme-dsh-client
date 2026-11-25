import { expect, test, vi } from "vitest";
import { openWorkBuddyConnector } from "../src/workbuddy-launch.js";

test("opens the specific connector, reporting a system handoff only", async () => {
  const open = vi.fn(async (_url: string) => {});
  await expect(openWorkBuddyConnector(true, open)).resolves.toBe("handed-off");
  expect(open).toHaveBeenCalledExactlyOnceWith("workbuddy://connectors?id=jotmo&shareId=wOiC677OXmfgH2kiyRdPZL&sig=oJBeSRpQWe5DTzGZ&fromSource=open");
});

test("uses the official share page if the operating system rejects the deep link", async () => {
  const open = vi.fn(async (_url: string) => {}).mockRejectedValueOnce(new Error("no handler"));
  await expect(openWorkBuddyConnector(true, open)).resolves.toBe("share-page");
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[1]?.[0]).toBe("https://www.workbuddy.cn/share/asset?shareCode=wOiC677OXmfgH2kiyRdPZL&sig=oJBeSRpQWe5DTzGZ");
});

test("denies untrusted callers and reports when both OS requests fail", async () => {
  const open = vi.fn(async (_url: string) => { throw new Error("OS refused"); });
  await expect(openWorkBuddyConnector(false, open)).resolves.toBe("unavailable");
  expect(open).not.toHaveBeenCalled();
  await expect(openWorkBuddyConnector(true, open)).resolves.toBe("unavailable");
  expect(open).toHaveBeenCalledTimes(2);
});
