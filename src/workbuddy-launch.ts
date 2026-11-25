export type WorkBuddyLaunchResult = "handed-off" | "share-page" | "unavailable";

// Use the exact connector launch target published by WorkBuddy's share page.
const shareCode = "wOiC677OXmfgH2kiyRdPZL";
const signature = "oJBeSRpQWe5DTzGZ";
const connector = `workbuddy://connectors?id=jotmo&shareId=${shareCode}&sig=${signature}&fromSource=open`;
const sharePage = `https://www.workbuddy.cn/share/asset?shareCode=${shareCode}&sig=${signature}`;

export async function openWorkBuddyConnector(
  trusted: boolean,
  openExternal: (url: string) => Promise<void>
): Promise<WorkBuddyLaunchResult> {
  if (!trusted) return "unavailable";
  try {
    await openExternal(connector);
    return "handed-off";
  } catch {
    // The OS rejected the native request. Browsers can show the official fallback.
    try {
      await openExternal(sharePage);
      return "share-page";
    } catch {
      return "unavailable";
    }
  }
}
