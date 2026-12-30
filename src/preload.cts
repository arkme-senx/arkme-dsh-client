// PARITY_SPEC: docs/feature-parity/desktop-preferences-and-upload-directory.md (跨端对齐必读：产品红线、已下线项与实测避坑清单)
import { contextBridge, ipcRenderer, webUtils } from "electron";

// This runs before either the root Harness runtime or its same-origin iframe.
// localStorage is only the official boot handoff; the account file is authoritative.
const sessionSelectionBootstrap = ipcRenderer.sendSync("arkme-session-selection:bootstrap") as unknown;
let sessionSelectionLease: string | undefined;
let sessionSelectionRestore: string | null | undefined;
let sessionSelectionRevision = 0;
let sessionSelectionAcknowledgedRevision = 0;
if (sessionSelectionBootstrap !== null && typeof sessionSelectionBootstrap === "object"
  && "sessionId" in sessionSelectionBootstrap && "lease" in sessionSelectionBootstrap) {
  const { sessionId, lease } = sessionSelectionBootstrap;
  if ((sessionId === null || typeof sessionId === "string") && (lease === null || typeof lease === "string")) {
    sessionSelectionRestore = sessionId === null ? null : JSON.stringify({ sessionId,
      ...("subagentAddress" in sessionSelectionBootstrap ? { subagentAddress: sessionSelectionBootstrap.subagentAddress } : {}) });
    if (sessionId === null) localStorage.removeItem("dsh.sessions.current");
    else localStorage.setItem("dsh.sessions.current", sessionSelectionRestore!);
    if (typeof lease === "string") sessionSelectionLease = lease;
  }
}

interface DesktopNotificationRequest {
  eventUid: string;
  sourceRef: string;
  sourceKey?: string;
  sourceKind: "private_chat" | "group_chat";
  title: string;
  body: string;
  eventAtMillis: number;
}

interface DesktopNotificationActivation {
  kind: "chat-source";
  sourceRef: string;
  sourceKey?: string;
}

type DesktopNotificationActivationV2 = { activationId: string } & (DesktopNotificationActivation
  | { kind: "workbuddy-grant"; accountScope: string; grantId: string });

type DesktopNotificationActivationV2Outcome =
  | "resolved"
  | "not-found"
  | "failed"
  | "superseded";

interface DesktopAttentionCapabilities {
  schemaVersion: 1;
  notificationShow: boolean;
  notificationPermission: DesktopNotificationPermission;
  badgeMode: "count" | "dot" | "unsupported";
}

type DesktopNotificationPermission = NotificationPermission | "unavailable";
const DESKTOP_NOTIFICATION_PERMISSION_STATE_CHANNEL = "arkme:desktop-notification:permission-state";
const DESKTOP_NOTIFICATION_OPEN_SETTINGS_CHANNEL = "arkme:desktop-notification:open-settings";
const DESKTOP_NOTIFICATION_REFRESH_PERMISSION_CHANNEL = "arkme:desktop-notification:refresh-permission";
const DESKTOP_NOTIFICATION_PERMISSION_CHANGED_CHANNEL = "arkme:desktop-notification:permission-changed";
const DESKTOP_NOTIFICATION_READY_V2_CHANNEL = "arkme:desktop-notification:ready-v2";
const DESKTOP_NOTIFICATION_UNREADY_V2_CHANNEL = "arkme:desktop-notification:unready-v2";
const DESKTOP_NOTIFICATION_ACTIVATED_V2_CHANNEL = "arkme:desktop-notification:activated-v2";
const DESKTOP_NOTIFICATION_RESULT_V2_CHANNEL = "arkme:desktop-notification:result-v2";
const desktopNotificationConsumerId = createDesktopNotificationConsumerId();
const desktopNotificationActivationV2Listeners = new Set<(
  activation: Readonly<DesktopNotificationActivationV2>
) => void>();
let desktopNotificationActivationV2HandlerInstalled = false;
const desktopNotificationActivationV2Handler = (
  _event: Electron.IpcRendererEvent,
  value: unknown
) => {
  const activation = parseDesktopNotificationActivationV2(value);
  if (activation === undefined) return;
  const frozenActivation = Object.freeze(activation);
  for (const listener of desktopNotificationActivationV2Listeners) listener(frozenActivation);
};

function currentDesktopNotificationPermission(): DesktopNotificationPermission {
  if (typeof Notification === "undefined") return "unavailable";
  const permission = Notification.permission;
  return permission === "default" || permission === "granted" || permission === "denied"
    ? permission
    : "unavailable";
}

function reportDesktopNotificationPermission(
  permission: DesktopNotificationPermission
): DesktopNotificationPermission {
  ipcRenderer.sendSync(DESKTOP_NOTIFICATION_PERMISSION_STATE_CHANNEL, permission);
  return permission;
}

async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
    return reportDesktopNotificationPermission("unavailable");
  }
  try {
    const permission = await Notification.requestPermission();
    reportDesktopNotificationPermission(permission);
    return parseDesktopNotificationPermission(
      await ipcRenderer.invoke(DESKTOP_NOTIFICATION_REFRESH_PERMISSION_CHANNEL)
    );
  } catch {
    return reportDesktopNotificationPermission("unavailable");
  }
}

interface RuntimeInstallProgress {
  kind: "runtime-installing";
  phase: "download" | "verify" | "install";
  harnessPercent: number;
  pluginPercent: number;
  scope?: "full" | "plugin-only" | "harness-only";
}

interface RuntimeUpdateNoticeRendererBridge {
  snapshot(): Promise<unknown>;
  dismiss(messageId: string): Promise<boolean>;
  restart(messageId: string): Promise<boolean>;
  restartApp(messageId: string): Promise<boolean>;
  retry(messageId: string): Promise<boolean>;
  onChanged(listener: (value: unknown) => void): () => void;
}

interface RuntimeUpdateNoticeSnapshot {
  schemaVersion: 1;
  messageId: string;
  kind: "installing" | "installed" | "refreshing" | "failed";
  visible: boolean;
  activationMode?: "restart" | "refresh";
  detail?: string;
  restartFallbackAvailable?: boolean;
  retryable?: boolean;
}

type DesktopLocationPermissionState =
  | "granted"
  | "prompt"
  | "denied"
  | "restricted"
  | "services-disabled"
  | "unavailable";

interface DesktopLocationPermissionSnapshot {
  readonly schemaVersion: 1;
  readonly state: DesktopLocationPermissionState;
}

const DESKTOP_LOCATION_ACTIVATION_LEASE_MILLIS = 2_000;
const DESKTOP_LOCATION_UNAVAILABLE: DesktopLocationPermissionSnapshot = Object.freeze({
  schemaVersion: 1,
  state: "unavailable"
});
let desktopLocationActivationAt = Number.NEGATIVE_INFINITY;

function rememberDesktopLocationUserActivation(): boolean {
  let active = false;
  try {
    active = navigator.userActivation?.isActive === true;
  } catch {
    active = false;
  }
  if (active) desktopLocationActivationAt = Date.now();
  return active;
}

function hasDesktopLocationUserActivation(): boolean {
  if (rememberDesktopLocationUserActivation()) return true;
  const leased = Date.now() - desktopLocationActivationAt <= DESKTOP_LOCATION_ACTIVATION_LEASE_MILLIS;
  desktopLocationActivationAt = Number.NEGATIVE_INFINITY;
  return leased;
}

interface AppUpdateState {
  status: "idle" | "checking" | "current" | "available" | "downloading" | "downloaded" | "installing" | "failed";
  currentVersion: string;
  currentVersionCode: number;
  canAutoInstall: boolean;
  latestVersion?: string;
  latestVersionCode?: number;
  releaseNotes?: string;
  error?: string;
  failureStage?: "check" | "download" | "install";
  downloadedBytes?: number;
  totalBytes?: number;
  installWarning?: string;
}
interface AppUpdateNotice {
  schemaVersion: 1;
  revision: number;
  expanded: boolean;
  state: AppUpdateState | null;
  websiteOpening: boolean;
  actionError?: string;
  actionMessage?: string;
}

let appUpdateInstalling = false;
let runtimeRestartPending = false;

function desktopUpdateNoticeStack(documentRef: Document): HTMLElement {
  const existing = documentRef.getElementById("arkme-desktop-update-notices");
  if (existing !== null) return existing;
  const root = documentRef.createElement("div");
  root.id = "arkme-desktop-update-notices";
  documentRef.documentElement.append(root);
  return root;
}

function parseAppUpdateNotice(value: unknown): AppUpdateNotice | null {
  if (value === null || typeof value !== "object") return null;
  const notice = value as Partial<AppUpdateNotice>;
  if (notice.schemaVersion !== 1 || !Number.isSafeInteger(notice.revision) || (notice.revision ?? -1) < 0
    || typeof notice.expanded !== "boolean" || typeof notice.websiteOpening !== "boolean") return null;
  const state = notice.state;
  if (state !== null && (state === undefined || typeof state !== "object"
    || !["idle", "checking", "current", "available", "downloading", "downloaded", "installing", "failed"].includes(state.status)
    || typeof state.currentVersion !== "string" || !Number.isSafeInteger(state.currentVersionCode)
    || typeof state.canAutoInstall !== "boolean")) return null;
  return notice as AppUpdateNotice;
}

function installAppUpdateNoticeRenderer(documentRef: Document = document): () => void {
  let latest: AppUpdateNotice | null = null;
  let disposed = false;
  let domReady = documentRef.readyState !== "loading";
  const rootId = "arkme-app-update-notice";
  const invoke = (operation: string) => {
    void ipcRenderer.invoke(`arkme-app-update:${operation}`).catch(() => {
      const message = documentRef.getElementById("arkme-app-update-action-error");
      if (message !== null) message.textContent = "操作未完成，请重试";
    });
  };
  const render = () => {
    if (!domReady || disposed) return;
    documentRef.getElementById(rootId)?.remove();
    const notice = latest;
    const state = notice?.state;
    // The envelope exists before a version is discovered. It is not a reason to
    // show UI, and dismissing a real update must not leave a floating launcher.
    if (!notice?.expanded || !state?.latestVersion?.trim()
      || typeof state.latestVersionCode !== "number" || state.latestVersionCode <= state.currentVersionCode
      || !["available", "downloading", "downloaded", "installing", "failed"].includes(state.status)) return;
    const status = state.status;
    const root = documentRef.createElement("aside");
    root.id = rootId;
    root.setAttribute("role", "status");
    root.setAttribute("aria-live", "polite");
    const button = (text: string, operation: string, primary = false) => {
      const result = runtimeUpdateNoticeButton(documentRef, text, () => invoke(operation), primary);
      result.disabled = status === "installing" || notice.websiteOpening;
      return result;
    };
    const card = documentRef.createElement("div");
    card.className = "arkme-app-update-card";
    const icon = documentRef.createElement("span");
    icon.className = "arkme-app-update-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = status === "downloaded" ? "✓" : status === "failed" ? "!" : status === "installing" ? "↻" : "↓";
    const content = documentRef.createElement("div");
    content.className = "arkme-app-update-content";
    const title = documentRef.createElement("strong");
    title.textContent = status === "downloaded" ? `客户端新版本 ${state.latestVersionCode} 已就绪`
      : status === "installing" ? "正在安装更新，即将重新启动…"
      : status === "failed" ? `客户端新版 ${state.latestVersionCode} 更新未完成`
      : `检测到客户端新版本 ${state.latestVersionCode}`;
    content.append(title);
    const detail = documentRef.createElement("p");
    detail.textContent = status === "failed" ? state.error ?? "请重试或前往官网下载最新版本"
      : status === "available" ? state.canAutoInstall ? "正在准备更新包" : state.error ?? "请前往官网下载最新版本"
      : status === "installing" && process.platform === "win32" ? "即我将暂时关闭，安装进度将在独立窗口显示。"
      : status === "downloading" ? "正在后台下载" : "";
    content.append(detail);
    if (status === "downloading" && typeof state.totalBytes === "number" && Number.isFinite(state.totalBytes) && state.totalBytes > 0) {
      const percent = Math.min(100, Math.max(0, Math.round((state.downloadedBytes ?? 0) / state.totalBytes * 100)));
      detail.textContent += ` · ${percent}%`;
      const progress = documentRef.createElement("progress");
      progress.setAttribute("max", "100");
      progress.setAttribute("value", String(percent));
      progress.setAttribute("aria-label", "APP 更新下载进度");
      content.append(progress);
    }
    if (state.installWarning && status !== "installing") {
      const warning = documentRef.createElement("p");
      warning.setAttribute("role", "alert");
      warning.textContent = state.installWarning;
      content.append(warning);
    }
    if (state.releaseNotes && (status === "available" || status === "downloading")) {
      const notes = documentRef.createElement("p");
      notes.className = "arkme-app-update-notes";
      notes.textContent = state.releaseNotes;
      content.append(notes);
    }
    const feedback = documentRef.createElement("p");
    feedback.id = "arkme-app-update-action-error";
    feedback.setAttribute("role", notice.actionError ? "alert" : "status");
    feedback.textContent = notice.actionError ?? notice.actionMessage ?? "";
    content.append(feedback);
    const actions = documentRef.createElement("div");
    actions.className = "arkme-app-update-actions";
    if (status === "available" && !state.canAutoInstall) {
      actions.append(button("稍后处理", "collapse"), button("前往官网下载", "open-website", true));
    } else if (status === "downloaded") {
      if (state.installWarning) actions.append(button("下载最新版本", "open-website"));
      actions.append(button("稍后安装", "collapse"), button("重启并安装", "install", true));
    } else if (status === "failed") {
      actions.append(button("重试", "retry"), button("下载最新版本", "open-website", true), button("关闭", "collapse"));
    } else if (status !== "installing") {
      actions.append(button("关闭", "collapse"));
    }
    card.append(icon, content, actions); root.append(card);
    desktopUpdateNoticeStack(documentRef).append(root);
    applyAppInstallingState(documentRef);
  };
  const accept = (value: unknown) => {
    const parsed = parseAppUpdateNotice(value);
    if (parsed === null || (latest !== null && parsed.revision <= latest.revision)) return;
    latest = parsed;
    appUpdateInstalling = parsed.state?.status === "installing";
    render();
    applyAppInstallingState(documentRef);
  };
  const onChange = (_event: Electron.IpcRendererEvent, value: unknown) => { accept(value); };
  const onReady = () => { domReady = true; render(); };
  ipcRenderer.on("arkme-app-update:changed", onChange);
  if (!domReady) documentRef.addEventListener("DOMContentLoaded", onReady, { once: true });
  void ipcRenderer.invoke("arkme-app-update:notice").then(accept).catch(() => undefined);
  return () => {
    disposed = true;
    ipcRenderer.removeListener("arkme-app-update:changed", onChange);
    documentRef.removeEventListener("DOMContentLoaded", onReady);
    documentRef.getElementById(rootId)?.remove();
  };
}

const RUNTIME_UPDATE_NOTICE_ROOT_ID = "arkme-runtime-update-notice";
const RUNTIME_UPDATE_NOTICE_RESTART_ID = "arkme-runtime-update-restart";
const RUNTIME_UPDATE_NOTICE_RETRY_REFRESH_ID = "arkme-runtime-update-retry-refresh";
const RUNTIME_UPDATE_NOTICE_RETRY_ID = "arkme-runtime-update-retry";

function applyAppInstallingState(documentRef: Document): void {
  const runtime = documentRef.getElementById(RUNTIME_UPDATE_NOTICE_ROOT_ID);
  if (runtime !== null) runtime.setAttribute("data-app-installing", String(appUpdateInstalling));
  const restart = documentRef.getElementById(RUNTIME_UPDATE_NOTICE_RESTART_ID) as HTMLButtonElement | null;
  if (restart !== null) restart.disabled = appUpdateInstalling || runtimeRestartPending;
  const retryRefresh = documentRef.getElementById(RUNTIME_UPDATE_NOTICE_RETRY_REFRESH_ID) as HTMLButtonElement | null;
  if (retryRefresh !== null) retryRefresh.disabled = appUpdateInstalling || runtimeRestartPending;
  const retry = documentRef.getElementById(RUNTIME_UPDATE_NOTICE_RETRY_ID) as HTMLButtonElement | null;
  if (retry !== null) retry.disabled = appUpdateInstalling;
}

// Keep this renderer in the preload entry: sandboxed Electron preloads cannot
// require local relative modules unless the preload is bundled first.
function installRuntimeUpdateNoticeRenderer(
  bridge: RuntimeUpdateNoticeRendererBridge,
  documentRef: Document = document
): () => void {
  let disposed = false;
  let domReady = documentRef.readyState !== "loading";
  let latest: RuntimeUpdateNoticeSnapshot | null = null;
  let renderedMessageId: string | undefined;
  let changeRevision = 0;

  const hide = () => {
    documentRef.getElementById(RUNTIME_UPDATE_NOTICE_ROOT_ID)?.remove();
    renderedMessageId = undefined;
  };
  const dismiss = (messageId: string) => {
    void bridge.dismiss(messageId).then(accepted => {
      if (accepted && renderedMessageId === messageId) hide();
    }).catch(() => undefined);
  };
  const render = () => {
    if (!domReady || disposed) return;
    hide();
    if (latest === null || !latest.visible) return;
    const snapshot = latest;
    const root = documentRef.createElement("aside");
    root.id = RUNTIME_UPDATE_NOTICE_ROOT_ID;
    root.setAttribute("data-kind", snapshot.kind);
    root.setAttribute("role", "status");
    root.setAttribute("aria-live", "polite");

    const card = documentRef.createElement("div");
    card.className = "arkme-runtime-update-notice__card";
    const icon = documentRef.createElement("span");
    icon.className = "arkme-runtime-update-notice__icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = snapshot.kind === "installing" || snapshot.kind === "refreshing"
      ? "↻"
      : snapshot.kind === "installed" ? "✓" : "!";
    const message = documentRef.createElement("span");
    message.className = "arkme-runtime-update-notice__message";
    message.textContent = runtimeUpdateNoticeMessage(snapshot);
    const actions = documentRef.createElement("span");
    actions.className = "arkme-runtime-update-notice__actions";

    if (snapshot.kind === "installed") {
      const triggerAction = (invoke: () => Promise<boolean>) => {
        runtimeRestartPending = true;
        applyAppInstallingState(documentRef);
        void invoke().then(accepted => {
          if (!accepted) {
            runtimeRestartPending = false;
            applyAppInstallingState(documentRef);
          }
        }).catch(() => {
          runtimeRestartPending = false;
          applyAppInstallingState(documentRef);
        });
      };
      if (snapshot.activationMode === "refresh" && snapshot.restartFallbackAvailable === true) {
        const restartAppBtn = runtimeUpdateNoticeButton(
          documentRef,
          "重启应用并更新",
          () => { triggerAction(() => bridge.restartApp(snapshot.messageId)); },
          true
        );
        restartAppBtn.id = RUNTIME_UPDATE_NOTICE_RESTART_ID;
        restartAppBtn.disabled = appUpdateInstalling || runtimeRestartPending;
        const retryRefreshBtn = runtimeUpdateNoticeButton(
          documentRef,
          "重试刷新",
          () => { triggerAction(() => bridge.restart(snapshot.messageId)); }
        );
        retryRefreshBtn.id = RUNTIME_UPDATE_NOTICE_RETRY_REFRESH_ID;
        retryRefreshBtn.disabled = appUpdateInstalling || runtimeRestartPending;
        actions.append(
          restartAppBtn,
          retryRefreshBtn,
          runtimeUpdateNoticeButton(documentRef, "稍后", () => { dismiss(snapshot.messageId); })
        );
      } else {
        const actionLabel = snapshot.activationMode === "refresh"
          ? "立即刷新"
          : snapshot.detail !== undefined
            ? "重启应用并更新"
            : "立即重启";
        const restart = runtimeUpdateNoticeButton(
          documentRef,
          actionLabel,
          () => { triggerAction(() => bridge.restart(snapshot.messageId)); },
          true
        );
        restart.id = RUNTIME_UPDATE_NOTICE_RESTART_ID;
        restart.disabled = appUpdateInstalling || runtimeRestartPending;
        actions.append(
          restart,
          runtimeUpdateNoticeButton(documentRef, "稍后", () => { dismiss(snapshot.messageId); })
        );
      }
    } else if (snapshot.kind === "failed") {
      if (snapshot.retryable === true) {
        const retryBtn = runtimeUpdateNoticeButton(
          documentRef,
          "重试",
          () => { void bridge.retry(snapshot.messageId).catch(() => undefined); },
          true
        );
        retryBtn.id = RUNTIME_UPDATE_NOTICE_RETRY_ID;
        retryBtn.disabled = appUpdateInstalling;
        actions.append(
          retryBtn,
          runtimeUpdateNoticeButton(documentRef, "稍后", () => { dismiss(snapshot.messageId); })
        );
      } else {
        actions.append(runtimeUpdateNoticeButton(documentRef, "知道了", () => { dismiss(snapshot.messageId); }));
      }
    }

    card.append(icon, message, actions);
    if (snapshot.kind !== "refreshing") {
      const close = runtimeUpdateNoticeButton(documentRef, "×", () => { dismiss(snapshot.messageId); });
      close.className = "arkme-runtime-update-notice__close";
      close.setAttribute("aria-label", "关闭更新提示");
      card.append(close);
    }
    root.append(card);
    desktopUpdateNoticeStack(documentRef).append(root);
    applyAppInstallingState(documentRef);
    renderedMessageId = snapshot.messageId;
  };
  const accept = (value: unknown) => {
    latest = parseRuntimeUpdateNoticeSnapshot(value);
    render();
  };
  const acceptChange = (value: unknown) => {
    changeRevision += 1;
    const parsed = parseRuntimeUpdateNoticeSnapshot(value);
    if (parsed === null || parsed.kind !== "refreshing") {
      runtimeRestartPending = false;
    }
    latest = parsed;
    render();
  };
  const onDomReady = () => {
    domReady = true;
    render();
  };

  if (!domReady) documentRef.addEventListener("DOMContentLoaded", onDomReady, { once: true });
  const stopChanges = bridge.onChanged(acceptChange);
  const snapshotRevision = changeRevision;
  void bridge.snapshot().then(value => {
    if (changeRevision === snapshotRevision) accept(value);
  }).catch(() => {
    if (changeRevision === snapshotRevision) accept(null);
  });

  return () => {
    disposed = true;
    stopChanges();
    documentRef.removeEventListener("DOMContentLoaded", onDomReady);
    hide();
  };
}

function runtimeUpdateNoticeButton(
  documentRef: Document,
  label: string,
  action: () => void,
  primary = false
): HTMLButtonElement {
  const button = documentRef.createElement("button");
  button.type = "button";
  button.textContent = label;
  if (primary) button.setAttribute("data-primary", "true");
  button.addEventListener("click", action);
  return button;
}

function parseRuntimeUpdateNoticeSnapshot(value: unknown): RuntimeUpdateNoticeSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.schemaVersion !== 1
    || typeof candidate.messageId !== "string"
    || candidate.messageId.length === 0
    || candidate.messageId.length > 256
    || (
      candidate.kind !== "installing"
      && candidate.kind !== "installed"
      && candidate.kind !== "refreshing"
      && candidate.kind !== "failed"
    )
    || typeof candidate.visible !== "boolean"
  ) return null;
  const activationMode = candidate.activationMode === "refresh" || candidate.activationMode === "restart"
    ? candidate.activationMode
    : undefined;
  const detail = typeof candidate.detail === "string" && candidate.detail.trim().length > 0 && candidate.detail.length <= 200
    ? candidate.detail.trim()
    : undefined;
  const restartFallbackAvailable = candidate.restartFallbackAvailable === true ? true : undefined;
  const retryable = candidate.retryable === true ? true : undefined;
  return {
    schemaVersion: 1,
    messageId: candidate.messageId,
    kind: candidate.kind,
    visible: candidate.visible,
    ...(activationMode === undefined ? {} : { activationMode }),
    ...(detail === undefined ? {} : { detail }),
    ...(restartFallbackAvailable === undefined ? {} : { restartFallbackAvailable }),
    ...(retryable === undefined ? {} : { retryable })
  };
}

function runtimeUpdateNoticeMessage(snapshot: RuntimeUpdateNoticeSnapshot): string {
  if (snapshot.kind === "installing") return "已检测到新版，正在后台安装…";
  if (snapshot.kind === "refreshing") return "正在刷新至新版本…";
  if (snapshot.kind === "installed") {
    if (snapshot.detail !== undefined) return snapshot.detail;
    return snapshot.activationMode === "refresh"
      ? "新版本已就绪，点击刷新立即生效。"
      : "新版本已安装，重启后激活。";
  }
  return snapshot.detail ?? "更新失败，当前版本可继续使用，下次启动自动重试。";
}

const harnessVersionValue = ipcRenderer.sendSync("arkme-runtime:harness-version") as unknown;
const harnessVersion = typeof harnessVersionValue === "string" && harnessVersionValue.trim() !== ""
  ? harnessVersionValue.trim()
  : undefined;
reportDesktopNotificationPermission(currentDesktopNotificationPermission());
const attentionCapabilities = parseDesktopAttentionCapabilities(
  ipcRenderer.sendSync("arkme-desktop:attention-capabilities") as unknown
);
let activeRuntimeRefreshGuardHandler: ((action: "acquire" | "release") => { ok?: unknown; reason?: unknown }) | null = null;
const cancelledRefreshGuardIds = new Set<string>();
function rememberCancelledRefreshGuardId(requestId: string): void {
  cancelledRefreshGuardIds.add(requestId);
  while (cancelledRefreshGuardIds.size > 32) {
    const oldest = cancelledRefreshGuardIds.values().next().value;
    if (oldest === undefined) break;
    cancelledRefreshGuardIds.delete(oldest);
  }
}
ipcRenderer.on("arkme:runtime-update-notice:refresh-guard", (_event, value: unknown) => {
  if (value === null || typeof value !== "object") return;
  const payload = value as { requestId?: unknown; action?: unknown };
  if (typeof payload.requestId !== "string" || (payload.action !== "acquire" && payload.action !== "release")) return;
  const handler = activeRuntimeRefreshGuardHandler;
  if (payload.action === "release") {
    rememberCancelledRefreshGuardId(payload.requestId);
    if (handler !== null) {
      try { handler("release"); } catch { /* ignore */ }
    }
    ipcRenderer.send("arkme:runtime-update-notice:refresh-guard-reply", {
      requestId: payload.requestId,
      ok: true
    });
    return;
  }
  if (cancelledRefreshGuardIds.has(payload.requestId)) {
    ipcRenderer.send("arkme:runtime-update-notice:refresh-guard-reply", {
      requestId: payload.requestId,
      ok: false,
      reason: "cancelled"
    });
    return;
  }
  if (handler === null) {
    ipcRenderer.send("arkme:runtime-update-notice:refresh-guard-reply", {
      requestId: payload.requestId,
      ok: false,
      reason: "guard-unavailable"
    });
    return;
  }
  try {
    const result = handler("acquire");
    const ok = result !== null && typeof result === "object" && result.ok === true;
    const reason = result !== null && typeof result === "object" && typeof result.reason === "string"
      ? result.reason
      : undefined;
    ipcRenderer.send("arkme:runtime-update-notice:refresh-guard-reply", {
      requestId: payload.requestId,
      ok,
      ...(reason === undefined ? {} : { reason })
    });
  } catch {
    ipcRenderer.send("arkme:runtime-update-notice:refresh-guard-reply", {
      requestId: payload.requestId,
      ok: false,
      reason: "guard-error"
    });
  }
});

let initialAppUpdateCheck = true;
const harnessReadyNonce = ipcRenderer.sendSync("arkme-runtime:page-ready-nonce") as unknown;
let harnessReadyNotified = false;

contextBridge.exposeInMainWorld("arkmeWorkBuddy", Object.freeze({
  openConnector: () => ipcRenderer.invoke("arkme-workbuddy:open-connector") as Promise<"handed-off" | "share-page" | "unavailable">
}));

contextBridge.exposeInMainWorld("arkmeExternalAi", Object.freeze({
  version: 1 as const,
  detectTools: () => ipcRenderer.invoke("arkme-external-ai:detect-tools") as Promise<{
    codexCli: boolean;
    claudeCodeCli: boolean;
    antigravityApp: boolean;
    todayApp: boolean;
    codexMcpUrl: string;
  }>,
  connectCodex: () => ipcRenderer.invoke("arkme-external-ai:connect-codex") as Promise<
    | { status: "awaiting-approval"; requestId: string; callbackPrefix: string; sessionId?: string }
    | { status: "launched"; sessionId?: string }
    | { status: "not-installed" }
    | { status: "failed"; code: "oauth-rejected" | "cli-failed" | "already-exists" }
    | { status: "unavailable" }
  >,
  waitCodexCompletion: (requestId: string) => ipcRenderer.invoke("arkme-external-ai:wait-codex-completion", requestId) as Promise<
    | { status: "connected" }
    | { status: "failed"; code: "oauth-rejected" | "cli-failed" }
    | { status: "unavailable" }
  >,
  cancelCodexConnect: (requestId?: string) => ipcRenderer.invoke("arkme-external-ai:cancel-codex-connect", requestId) as Promise<boolean>,
  openClaudeConnectors: () => ipcRenderer.invoke("arkme-external-ai:open-claude-connectors") as Promise<
    | { status: "launched" }
    | { status: "unavailable" }
  >,
  openTodayConnector: () => ipcRenderer.invoke("arkme-external-ai:open-today-connector") as Promise<
    | { status: "launched" }
    | { status: "not-installed" }
    | { status: "unavailable" }
  >,
  focusApp: () => ipcRenderer.invoke("arkme-external-ai:focus-app") as Promise<boolean>
}));

const PRESENTATION_PREFERENCES_CHANNEL = 'arkme-desktop:presentation-preferences';
const PRESENTATION_PREFERENCES_CHANGED_CHANNEL = 'arkme-desktop:presentation-preferences-changed';
const presentationReply = ipcRenderer.sendSync(PRESENTATION_PREFERENCES_CHANNEL) as {
  ok?: boolean;
  value?: { locale?: string; displayTimeZone?: string; theme?: string };
  supportedKeys?: unknown;
} | undefined;
const presentationBootstrap = presentationReply?.ok ? presentationReply.value ?? {} : {};
const presentationSupportedKeys = presentationReply?.ok && Array.isArray(presentationReply.supportedKeys)
  ? presentationReply.supportedKeys.filter((key): key is string => typeof key === 'string')
  : ['locale', 'displayTimeZone'];
// Seed the renderer's existing owners before module evaluation; the application file is authoritative.
try {
  if (presentationBootstrap.locale) localStorage.setItem('dsh:locale', presentationBootstrap.locale);
  if (presentationBootstrap.displayTimeZone) localStorage.setItem('arkme.display-time-zone.v1', presentationBootstrap.displayTimeZone);
  if (
    presentationSupportedKeys.includes('theme')
    && (presentationBootstrap.theme === 'light' || presentationBootstrap.theme === 'dark' || presentationBootstrap.theme === 'system')
  ) {
    localStorage.setItem('dsh:theme', presentationBootstrap.theme);
  }
} catch { /* The bridge remains usable if browser storage is unavailable. */ }

contextBridge.exposeInMainWorld(
  "arkmeDesktop",
  Object.freeze({
    presentationPreferences: Object.freeze({
      version: 1,
      supportedKeys: Object.freeze([...presentationSupportedKeys]),
      current: Object.freeze({ ...presentationBootstrap }),
      read: () => ipcRenderer.sendSync(PRESENTATION_PREFERENCES_CHANNEL) as unknown,
      set: (patch: unknown) => ipcRenderer.sendSync(PRESENTATION_PREFERENCES_CHANNEL, patch) as unknown,
      onChanged: (listener: (value: unknown) => void) => {
        if (typeof listener !== 'function') return () => {};
        const handler = (_event: unknown, value: unknown) => {
          if (value && typeof value === 'object') {
            listener(value);
          }
        };
        ipcRenderer.on(PRESENTATION_PREFERENCES_CHANGED_CHANNEL, handler);
        return () => {
          ipcRenderer.removeListener(PRESENTATION_PREFERENCES_CHANGED_CHANNEL, handler);
        };
      },
    }),
    localChatRead: (accountKey: string, input: unknown) => ipcRenderer.invoke('arkme-chat:read-local', accountKey, input),
    videoClipboard: Object.freeze({
      version: 1,
      supported: process.platform === 'darwin' || process.platform === 'win32',
      begin: (request: unknown) => ipcRenderer.invoke('arkme-video-clipboard:begin', request),
      copy: (request: unknown) => ipcRenderer.invoke('arkme-video-clipboard:copy', request),
      cancel: (requestId: string) => ipcRenderer.invoke('arkme-video-clipboard:cancel', requestId),
    }),
    recordingImports: Object.freeze({
      version: 1,
      list: (accountKey: string) => ipcRenderer.invoke('arkme-recording-import:list', accountKey),
      change: (accountKey: string, upserts: unknown[], removals: string[]) => ipcRenderer.invoke('arkme-recording-import:change', accountKey, upserts, removals),
      pick: () => ipcRenderer.invoke('arkme-recording-import:pick'),
      capture: (files: File[]) => ipcRenderer.invoke('arkme-recording-import:capture', files.map(file => webUtils.getPathForFile(file))),
      stat: (token: string) => ipcRenderer.invoke('arkme-recording-import:stat', token),
      read: (token: string, start: number, end: number) => ipcRenderer.invoke('arkme-recording-import:read', token, start, end),
      upload: (token: string, request: unknown) => ipcRenderer.invoke('arkme-recording-import:upload', token, request),
      cancel: (id: string) => ipcRenderer.invoke('arkme-recording-import:cancel', id),
    }),
    branding: Object.freeze({
      schemaVersion: 1 as const,
      current: ipcRenderer.sendSync("arkme-desktop:branding-snapshot") as unknown,
      setLocale: async (locale: "zh" | "en"): Promise<boolean> => {
        if (locale !== "zh" && locale !== "en") return false;
        return await ipcRenderer.invoke("arkme-desktop:branding-locale", locale) === true;
      }
    }),
    ...(sessionSelectionRestore === undefined ? {} : { sessionSelection: Object.freeze({
      // Read-only trial/guest frames need the same race-free boot handoff.
      restore: (): string | null => sessionSelectionRestore ?? null,
      save: async (sessionId: string, subagentAddress?: { parentSessionId: string; childSessionId: string; mode: "one-shot" | "continuable" }): Promise<boolean> => {
        if (sessionSelectionLease === undefined) return false;
        const revision = ++sessionSelectionRevision;
        const accepted = await ipcRenderer.invoke(
          "arkme-session-selection:save", { lease: sessionSelectionLease, sessionId,
            ...(subagentAddress === undefined ? {} : { subagentAddress }) }
        ) === true;
        if (accepted && revision > sessionSelectionAcknowledgedRevision) {
          sessionSelectionAcknowledgedRevision = revision;
          sessionSelectionRestore = JSON.stringify({ sessionId,
            ...(subagentAddress === undefined ? {} : { subagentAddress }) });
        }
        return accepted;
      }
    }) }),
    notifyHarnessReady(): void {
      if (harnessReadyNotified || typeof harnessReadyNonce !== "string" || harnessReadyNonce === "") return;
      harnessReadyNotified = true;
      ipcRenderer.send("arkme-runtime:page-ready", harnessReadyNonce);
    },
    startupAuthGate: true as const,
    ...(ipcRenderer.sendSync("arkme-device-lock:available") === true
      ? { deviceLock: Object.freeze({ version: 1 as const }) } : {}),
    ...(process.platform === "darwin" ? {
      windowDrag: Object.freeze({ send: (message: unknown): void => {
        ipcRenderer.send("arkme-desktop:window-drag", message);
      } })
    } : {}),
    device: Object.freeze({
      snapshot: async () => await ipcRenderer.invoke("arkme-desktop:device-snapshot")
    }),
    appUpdate: true as const,
    appUpdateUi: true as const,
    appVersion: ipcRenderer.sendSync("arkme-app-update:app-version") as string,
    appVersionCode: ipcRenderer.sendSync("arkme-app-update:app-version-code") as number | null,
    runtimeManaged: true as const,
    ...(harnessVersion === undefined ? {} : { harnessVersion }),
    attention: Object.freeze(attentionCapabilities),
    runtimeUpdate: Object.freeze({
      snapshot: async () => parseRuntimeUpdateNoticeSnapshot(await ipcRenderer.invoke("arkme:runtime-update-notice:snapshot")),
      open: async (messageId: string) => await ipcRenderer.invoke("arkme:runtime-update-notice:open", messageId) as boolean,
      reportPageState(state: { status?: unknown; directRecordingBusy?: unknown; pendingLocalRecordings?: unknown }): void {
        if (state === null || typeof state !== "object") return;
        const status = state.status === "error"
          ? "error"
          : state.status === "loading"
            ? "loading"
            : "ready";
        ipcRenderer.send("arkme:runtime-update-notice:page-state", {
          status,
          directRecordingBusy: state.directRecordingBusy === true,
          pendingLocalRecordings: state.pendingLocalRecordings === true
        });
      },
      onRefreshGuard(handler: (action: "acquire" | "release") => { ok?: unknown; reason?: unknown }): () => void {
        if (typeof handler !== "function") return () => {};
        activeRuntimeRefreshGuardHandler = handler;
        return () => {
          if (activeRuntimeRefreshGuardHandler === handler) {
            activeRuntimeRefreshGuardHandler = null;
          }
        };
      },
      onChanged(listener: (state: RuntimeUpdateNoticeSnapshot | null) => void): () => void {
        const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
          const state = parseRuntimeUpdateNoticeSnapshot(value);
          if (state !== null || value === null) listener(state);
        };
        ipcRenderer.on("arkme:runtime-update-notice:changed", handler);
        return () => { ipcRenderer.removeListener("arkme:runtime-update-notice:changed", handler); };
      }
    }),
    update: Object.freeze({
      status: async () => await ipcRenderer.invoke("arkme-app-update:status"),
      check: async () => {
        if (initialAppUpdateCheck) {
          initialAppUpdateCheck = false;
          return await ipcRenderer.invoke("arkme-app-update:status");
        }
        return await ipcRenderer.invoke("arkme-app-update:check");
      },
      download: async () => await ipcRenderer.invoke("arkme-app-update:download"),
      install: async () => await ipcRenderer.invoke("arkme-app-update:install"),
      open: async () => await ipcRenderer.invoke("arkme-app-update:open") as boolean,
      onChanged(listener: (state: AppUpdateState | null) => void): () => void {
        let revision = -1;
        const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
          const notice = parseAppUpdateNotice(value);
          if (notice !== null && notice.revision > revision) { revision = notice.revision; listener(notice.state); }
        };
        ipcRenderer.on("arkme-app-update:changed", handler);
        return () => { ipcRenderer.removeListener("arkme-app-update:changed", handler); };
      }
    })
  })
);

contextBridge.exposeInMainWorld("arkmeDesktopNotifications", Object.freeze({
  async applyDirectoryBadge(count: number): Promise<boolean> {
    return await ipcRenderer.invoke("arkme-desktop:directory-badge", count) as boolean;
  },
  permission(): DesktopNotificationPermission {
    return parseDesktopAttentionCapabilities(
      ipcRenderer.sendSync("arkme-desktop:attention-capabilities") as unknown
    ).notificationPermission;
  },
  async requestPermission(): Promise<DesktopNotificationPermission> {
    const current = parseDesktopAttentionCapabilities(
      ipcRenderer.sendSync("arkme-desktop:attention-capabilities") as unknown
    );
    if (current.notificationPermission !== "default") return current.notificationPermission;
    await requestDesktopNotificationPermission();
    return parseDesktopAttentionCapabilities(
      ipcRenderer.sendSync("arkme-desktop:attention-capabilities") as unknown
    ).notificationPermission;
  },
  async refreshPermission(): Promise<DesktopNotificationPermission> {
    return parseDesktopNotificationPermission(
      await ipcRenderer.invoke(DESKTOP_NOTIFICATION_REFRESH_PERMISSION_CHANNEL)
    );
  },
  async openSettings(): Promise<boolean> {
    return await ipcRenderer.invoke(DESKTOP_NOTIFICATION_OPEN_SETTINGS_CHANNEL) as boolean;
  },
  onPermissionChanged(listener: (permission: DesktopNotificationPermission) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      listener(parseDesktopNotificationPermission(value));
    };
    ipcRenderer.on(DESKTOP_NOTIFICATION_PERMISSION_CHANGED_CHANNEL, handler);
    return () => { ipcRenderer.removeListener(DESKTOP_NOTIFICATION_PERMISSION_CHANGED_CHANNEL, handler); };
  },
  show(request: DesktopNotificationRequest): Promise<{ shown: boolean }> {
    return ipcRenderer.invoke("arkme:desktop-notification:show", request) as Promise<{ shown: boolean }>;
  },
  isWindowForeground(): boolean {
    return ipcRenderer.sendSync("arkme:desktop-notification:window-foreground") === true;
  },
  showWorkBuddyConnected(request: unknown): Promise<{ shown: boolean }> {
    return ipcRenderer.invoke("arkme:desktop-notification:show", request) as Promise<{ shown: boolean }>;
  },
  onActivated(listener: (sourceRef: string) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, sourceRef: unknown) => {
      if (typeof sourceRef === "string") listener(sourceRef);
    };
    ipcRenderer.on("arkme:desktop-notification:activated", handler);
    ipcRenderer.send("arkme:desktop-notification:ready");
    return () => { ipcRenderer.removeListener("arkme:desktop-notification:activated", handler); };
  },
  onActivation(listener: (activation: Readonly<DesktopNotificationActivation>) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const activation = parseDesktopNotificationActivation(value);
      if (activation !== undefined) listener(Object.freeze(activation));
    };
    ipcRenderer.on("arkme:desktop-notification:activated-v1", handler);
    ipcRenderer.send("arkme:desktop-notification:ready");
    return () => { ipcRenderer.removeListener("arkme:desktop-notification:activated-v1", handler); };
  },
  onActivationV2(listener: (activation: Readonly<DesktopNotificationActivationV2>) => void): () => void {
    let disposed = false;
    desktopNotificationActivationV2Listeners.add(listener);
    if (!desktopNotificationActivationV2HandlerInstalled) {
      ipcRenderer.on(DESKTOP_NOTIFICATION_ACTIVATED_V2_CHANNEL, desktopNotificationActivationV2Handler);
      desktopNotificationActivationV2HandlerInstalled = true;
      ipcRenderer.send(
        DESKTOP_NOTIFICATION_READY_V2_CHANNEL,
        Object.freeze({ consumerId: desktopNotificationConsumerId })
      );
    }
    return () => {
      if (disposed) return;
      disposed = true;
      desktopNotificationActivationV2Listeners.delete(listener);
      if (!desktopNotificationActivationV2HandlerInstalled
        || desktopNotificationActivationV2Listeners.size > 0) return;
      ipcRenderer.removeListener(
        DESKTOP_NOTIFICATION_ACTIVATED_V2_CHANNEL,
        desktopNotificationActivationV2Handler
      );
      desktopNotificationActivationV2HandlerInstalled = false;
      ipcRenderer.send(
        DESKTOP_NOTIFICATION_UNREADY_V2_CHANNEL,
        Object.freeze({ consumerId: desktopNotificationConsumerId })
      );
    };
  },
  completeActivationV2(
    activationId: string,
    outcome: DesktopNotificationActivationV2Outcome
  ): boolean {
    if (!boundedNonBlankString(activationId, 128) || !isDesktopNotificationActivationV2Outcome(outcome)) {
      return false;
    }
    ipcRenderer.send(DESKTOP_NOTIFICATION_RESULT_V2_CHANNEL, Object.freeze({
      consumerId: desktopNotificationConsumerId,
      activationId,
      outcome
    }));
    return true;
  }
}));

if (process.platform === "darwin") {
  contextBridge.exposeInMainWorld("arkmeDesktopLocation", Object.freeze({
    async permissionState(): Promise<DesktopLocationPermissionSnapshot> {
      // A real activation observed here creates a short, isolated-world lease so
      // click -> await permissionState() -> requestPermission() stays authorized.
      rememberDesktopLocationUserActivation();
      return await ipcRenderer.invoke(
        "arkme:desktop-location:permission-state"
      ) as DesktopLocationPermissionSnapshot;
    },
    async requestPermission(): Promise<DesktopLocationPermissionSnapshot> {
      if (!hasDesktopLocationUserActivation()) return DESKTOP_LOCATION_UNAVAILABLE;
      return await ipcRenderer.invoke(
        "arkme:desktop-location:request-permission",
        { userActivation: true }
      ) as DesktopLocationPermissionSnapshot;
    },
    async openSettings(): Promise<boolean> {
      if (!hasDesktopLocationUserActivation()) return false;
      return await ipcRenderer.invoke(
        "arkme:desktop-location:open-settings",
        { userActivation: true }
      ) as boolean;
    }
  }));
}

contextBridge.exposeInMainWorld("arkmeRuntimeStatus", Object.freeze({
  onProgress(listener: (progress: RuntimeInstallProgress) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const progress = parseRuntimeInstallProgress(value);
      if (progress !== undefined) listener(progress);
    };
    ipcRenderer.on("arkme:runtime-status:progress", handler);
    return () => { ipcRenderer.removeListener("arkme:runtime-status:progress", handler); };
  }
}));

const stopRuntimeUpdateNotice = installRuntimeUpdateNoticeRenderer(Object.freeze({
  snapshot: async () => await ipcRenderer.invoke("arkme:runtime-update-notice:snapshot") as unknown,
  dismiss: async (messageId: string) => await ipcRenderer.invoke(
    "arkme:runtime-update-notice:dismiss",
    messageId
  ) as boolean,
  restart: async (messageId: string) => await ipcRenderer.invoke(
    "arkme:runtime-update-notice:restart",
    messageId
  ) as boolean,
  restartApp: async (messageId: string) => await ipcRenderer.invoke(
    "arkme:runtime-update-notice:restart-app",
    messageId
  ) as boolean,
  retry: async (messageId: string) => await ipcRenderer.invoke(
    "arkme:runtime-update-notice:retry",
    messageId
  ) as boolean,
  onChanged(listener: (value: unknown) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => { listener(value); };
    ipcRenderer.on("arkme:runtime-update-notice:changed", handler);
    return () => { ipcRenderer.removeListener("arkme:runtime-update-notice:changed", handler); };
  }
}));

const stopAppUpdateNotice = installAppUpdateNoticeRenderer();
if (typeof window !== "undefined") window.addEventListener("pagehide", () => {
  stopAppUpdateNotice();
  stopRuntimeUpdateNotice();
}, { once: true });

function parseRuntimeInstallProgress(value: unknown): RuntimeInstallProgress | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const candidate = value as Partial<Record<keyof RuntimeInstallProgress, unknown>>;
  if (
    candidate.kind !== "runtime-installing"
    || (candidate.phase !== "download" && candidate.phase !== "verify" && candidate.phase !== "install")
    || typeof candidate.harnessPercent !== "number"
    || !Number.isFinite(candidate.harnessPercent)
    || typeof candidate.pluginPercent !== "number"
    || !Number.isFinite(candidate.pluginPercent)
  ) return undefined;
  return {
    kind: "runtime-installing",
    phase: candidate.phase,
    harnessPercent: clampPercent(candidate.harnessPercent),
    pluginPercent: clampPercent(candidate.pluginPercent)
  };
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.floor(value)));
}

function parseDesktopAttentionCapabilities(value: unknown): DesktopAttentionCapabilities {
  if (typeof value !== "object" || value === null) {
    return {
      schemaVersion: 1,
      notificationShow: false,
      notificationPermission: "unavailable",
      badgeMode: "unsupported"
    };
  }
  const candidate = value as Record<string, unknown>;
  const notificationPermission = candidate.notificationPermission;
  return {
    schemaVersion: 1,
    notificationShow: candidate.schemaVersion === 1 && candidate.notificationShow === true,
    notificationPermission: candidate.schemaVersion === 1
      && (notificationPermission === "default" || notificationPermission === "granted"
        || notificationPermission === "denied" || notificationPermission === "unavailable")
      ? notificationPermission
      : "unavailable",
    badgeMode: candidate.schemaVersion === 1
      && (candidate.badgeMode === "count" || candidate.badgeMode === "dot")
      ? candidate.badgeMode
      : "unsupported"
  };
}

function parseDesktopNotificationPermission(value: unknown): DesktopNotificationPermission {
  return value === "default" || value === "granted" || value === "denied" || value === "unavailable"
    ? value
    : "unavailable";
}

function parseDesktopNotificationActivation(value: unknown): DesktopNotificationActivation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const hasSourceKey = Object.prototype.hasOwnProperty.call(candidate, "sourceKey");
  if (
    (Object.keys(candidate).length !== 2 && Object.keys(candidate).length !== 3)
    || candidate.kind !== "chat-source"
    || typeof candidate.sourceRef !== "string"
    || candidate.sourceRef.length === 0
    || candidate.sourceRef.length > 4_096
    || (hasSourceKey && (
      typeof candidate.sourceKey !== "string"
      || candidate.sourceKey.trim().length === 0
      || candidate.sourceKey.length > 512
    ))
    || (!hasSourceKey && Object.keys(candidate).length !== 2)
  ) return undefined;
  return {
    kind: "chat-source",
    sourceRef: candidate.sourceRef,
    ...(hasSourceKey ? { sourceKey: candidate.sourceKey as string } : {})
  };
}

function parseDesktopNotificationActivationV2(
  value: unknown
): DesktopNotificationActivationV2 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === "workbuddy-grant") {
    if (Object.keys(candidate).length !== 4 || !boundedNonBlankString(candidate.activationId, 128)
      || typeof candidate.accountScope !== "string" || !/^(prod|test):[1-9][0-9]{0,19}$/.test(candidate.accountScope)
      || typeof candidate.grantId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(candidate.grantId)
      || candidate.activationId !== `workbuddy:${candidate.grantId}`) return undefined;
    return { kind: "workbuddy-grant", activationId: candidate.activationId, accountScope: candidate.accountScope, grantId: candidate.grantId };
  }
  const hasSourceKey = Object.prototype.hasOwnProperty.call(candidate, "sourceKey");
  const expectedKeyCount = hasSourceKey ? 4 : 3;
  if (
    Object.keys(candidate).length !== expectedKeyCount
    || !boundedNonBlankString(candidate.activationId, 128)
    || candidate.kind !== "chat-source"
    || !boundedNonBlankString(candidate.sourceRef, 4_096)
    || (hasSourceKey && !boundedNonBlankString(candidate.sourceKey, 512))
  ) return undefined;
  return {
    activationId: candidate.activationId,
    kind: "chat-source",
    sourceRef: candidate.sourceRef,
    ...(hasSourceKey ? { sourceKey: candidate.sourceKey as string } : {})
  };
}

function createDesktopNotificationConsumerId(): string {
  try {
    const value = globalThis.crypto?.randomUUID?.();
    if (boundedNonBlankString(value, 96)) return `preload-${value}`;
  } catch {
    // Fall through to the document-local entropy source below.
  }
  const timestamp = Date.now().toString(36);
  const entropy = Math.random().toString(36).slice(2, 18);
  return `preload-${timestamp}-${entropy}`;
}

function isDesktopNotificationActivationV2Outcome(
  value: unknown
): value is DesktopNotificationActivationV2Outcome {
  return value === "resolved"
    || value === "not-found"
    || value === "failed"
    || value === "superseded";
}

function boundedNonBlankString(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && value.trim().length > 0;
}

// Dedicated article bridge: never expose generic IPC to web content.
const articlePrefix = "arkme-long-article:";
let pendingArticleClose = false;
const articleCloseListeners = new Set<() => void>();
ipcRenderer.on(articlePrefix + "request-close", () => {
  pendingArticleClose = true;
  if (articleCloseListeners.size) {
    pendingArticleClose = false;
    ipcRenderer.send(articlePrefix + "close-ack");
    for (const listener of articleCloseListeners) listener();
  }
});
contextBridge.exposeInMainWorld("arkmeLongArticle", Object.freeze({
  version: 3,
  open: (target: unknown) => ipcRenderer.invoke(articlePrefix + "open", target),
  navigate: (target: unknown) => ipcRenderer.invoke(articlePrefix + "navigate", target),
  changed: () => ipcRenderer.invoke(articlePrefix + "changed"),
  onChanged: (listener: () => void) => {
    const handler = () => listener(); ipcRenderer.on(articlePrefix + "changed", handler);
    return () => { ipcRenderer.removeListener(articlePrefix + "changed", handler); };
  },
  onContextChanged: (listener: (value: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
    ipcRenderer.on(articlePrefix + "context-changed", handler);
    return () => { ipcRenderer.removeListener(articlePrefix + "context-changed", handler); };
  },
  onNavigate: (listener: (value: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
    ipcRenderer.on(articlePrefix + "navigate", handler);
    return () => { ipcRenderer.removeListener(articlePrefix + "navigate", handler); };
  },
  account: (account: string | null) => ipcRenderer.invoke(articlePrefix + "account", account),
  context: () => ipcRenderer.invoke(articlePrefix + "context"),
  active: () => ipcRenderer.invoke(articlePrefix + "active"),
  close: () => ipcRenderer.invoke(articlePrefix + "close"),
  cancelClose: () => { pendingArticleClose = false; return ipcRenderer.invoke(articlePrefix + "cancel-close"); },
  published: (item: unknown) => ipcRenderer.invoke(articlePrefix + "published", item),
  onClose: (listener: () => void) => {
    articleCloseListeners.add(listener);
    void ipcRenderer.invoke(articlePrefix + "ready").catch(() => {});
    if (pendingArticleClose) {
      pendingArticleClose = false;
      ipcRenderer.send(articlePrefix + "close-ack");
      queueMicrotask(listener);
    }
    return () => { articleCloseListeners.delete(listener); };
  },
  onInvalidated: (listener: () => void) => {
    const handler = () => listener(); ipcRenderer.on(articlePrefix + "invalidated", handler);
    return () => { ipcRenderer.removeListener(articlePrefix + "invalidated", handler); };
  },
  onCreated: (listener: (value: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
    ipcRenderer.on(articlePrefix + "created", handler);
    return () => { ipcRenderer.removeListener(articlePrefix + "created", handler); };
  },
}));

// Capability marker plus narrowly scoped lifecycle actions; no generic IPC.
contextBridge.exposeInMainWorld("arkmeAttachmentPreview", Object.freeze({
  version: 1,
  capabilities: Object.freeze(["fit", "reveal-opener"]),
  focus: () => ipcRenderer.send("arkme-attachment-preview", "focus"),
  close: () => ipcRenderer.send("arkme-attachment-preview", "close"),
  fit: (request: { contentWidth: number; contentHeight: number; kind?: "image" | "video" | "document"; force?: boolean; generation?: number }) =>
    ipcRenderer.send("arkme-attachment-preview", "fit", request),
  revealOpener: () => ipcRenderer.send("arkme-attachment-preview", "reveal-opener"),
}));

// Conversation windows expose only scoped lifecycle/state methods, never arbitrary IPC.
const conversationPrefix = 'arkme-conversation:';
contextBridge.exposeInMainWorld('arkmeConversation', Object.freeze({
 version: 1,
 bootstrapVersion: 1,
 draftPersistence: 1,
 open: (target: unknown, bootstrap?: unknown) => ipcRenderer.invoke(conversationPrefix + 'open', target, bootstrap),
 account: (account: string | null) => ipcRenderer.invoke(conversationPrefix + 'account', account),
 context: () => ipcRenderer.invoke(conversationPrefix + 'context'),
 active: () => ipcRenderer.invoke(conversationPrefix + 'active'),
 close: () => ipcRenderer.invoke(conversationPrefix + 'close'),
 focusMain: (target?: unknown) => ipcRenderer.invoke(conversationPrefix + 'focus-main', target),
 requestCall: (mediaType: 'audio' | 'video') => ipcRenderer.invoke(conversationPrefix + 'call', mediaType),
 snapshot: (account: string) => ipcRenderer.invoke(conversationPrefix + 'snapshot', account),
 publish: (event: unknown, account: string) => ipcRenderer.invoke(conversationPrefix + 'publish', event, account),
 acquire: (key: string, account: string, token: string) => ipcRenderer.invoke(conversationPrefix + 'acquire', key, account, token),
 consumed: (key: string, account: string, token: string) => ipcRenderer.invoke(conversationPrefix + 'consumed', key, account, token),
 release: (key: string, account: string, token: string) => ipcRenderer.invoke(conversationPrefix + 'release', key, account, token),
 onFlush: (listener: () => Promise<void>) => {
  const handler = (_event: Electron.IpcRendererEvent, requestId: unknown) => {
   if (typeof requestId !== 'string') return;
   void Promise.resolve().then(listener).then(
    () => ipcRenderer.send(conversationPrefix + 'flushed', requestId, true),
    () => ipcRenderer.send(conversationPrefix + 'flushed', requestId, false));
  };
  ipcRenderer.on(conversationPrefix + 'flush', handler);
  ipcRenderer.send(conversationPrefix + 'flush-ready', true);
  return () => { ipcRenderer.removeListener(conversationPrefix + 'flush', handler); ipcRenderer.send(conversationPrefix + 'flush-ready', false); };
 },
 onEvent: (listener: (value: unknown) => void) => {
  const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
  ipcRenderer.on(conversationPrefix + 'event', handler);
  return () => { ipcRenderer.removeListener(conversationPrefix + 'event', handler); };
 },
}));

// Dedicated, versioned screenshot bridge. Every call is authorized again in main.
contextBridge.exposeInMainWorld('arkmeScreenshot', Object.freeze({
  version: 1,
  enableStandaloneEditor: (capability?:string) => ipcRenderer.invoke('arkme-screenshot:enable-standalone',capability),
  capture: (requestId: string) => ipcRenderer.invoke('arkme-screenshot:capture', requestId),
  cancel: (requestId: string) => ipcRenderer.invoke('arkme-screenshot:cancel', requestId),
  context: () => ipcRenderer.invoke('arkme-screenshot:context'),
  ready: () => ipcRenderer.invoke('arkme-screenshot:ready'),
  profile: (stage: string) => ipcRenderer.invoke('arkme-screenshot:profile', stage),
  select: () => ipcRenderer.invoke('arkme-screenshot:select'),
  close: () => ipcRenderer.invoke('arkme-screenshot:close'),
  complete: (png: string) => ipcRenderer.invoke('arkme-screenshot:complete', png),
  save: (png: string) => ipcRenderer.invoke('arkme-screenshot:save', png),
  askDsh: (png: string) => ipcRenderer.invoke('arkme-screenshot:ask-dsh', png),
  askDshResult: (reply: {requestId:string;ok:boolean;error?:string}) => ipcRenderer.invoke('arkme-screenshot:ask-dsh-result', reply),
  onAskDsh: (listener: (request: {requestId:string;operationId:string;contentBase64:string;fileName:string}) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: {requestId:string;operationId:string;contentBase64:string;fileName:string}) => listener(request);
    ipcRenderer.on('arkme-screenshot:ask-dsh-request', handler);
    return () => ipcRenderer.removeListener('arkme-screenshot:ask-dsh-request', handler);
  },
  onAskDshCancel: (listener: (request: {requestId:string}) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: {requestId:string}) => listener(request);
    ipcRenderer.on('arkme-screenshot:ask-dsh-cancel', handler);
    return () => ipcRenderer.removeListener('arkme-screenshot:ask-dsh-cancel', handler);
  },
  onAskDshActivate: (listener: (request: {requestId:string}) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: {requestId:string}) => listener(request);
    ipcRenderer.on('arkme-screenshot:ask-dsh-activate', handler);
    return () => ipcRenderer.removeListener('arkme-screenshot:ask-dsh-activate', handler);
  },
}));

contextBridge.exposeInMainWorld('arkmeScreenshotShortcut', Object.freeze({
 get:()=>ipcRenderer.invoke('arkme-screenshot:shortcut-get'),
 set:(key:string)=>ipcRenderer.invoke('arkme-screenshot:shortcut-set',key),
 record:(value:boolean)=>ipcRenderer.invoke('arkme-screenshot:shortcut-record',value),
 onChanged:(listener:(value:unknown)=>void)=>{const handler=(_event:Electron.IpcRendererEvent,value:unknown)=>listener(value);ipcRenderer.on('arkme-screenshot:shortcut-changed',handler);return ()=>ipcRenderer.removeListener('arkme-screenshot:shortcut-changed',handler);},
 onTrigger:(listener:()=>void)=>{const handler=()=>listener();ipcRenderer.on('arkme-screenshot:shortcut-trigger',handler);return ()=>ipcRenderer.removeListener('arkme-screenshot:shortcut-trigger',handler);}
}));

if (window.top === window && (process.platform === 'darwin' || process.platform === 'win32')) {
  contextBridge.exposeInMainWorld('arkmeCallWindow', Object.freeze({
    sync: (id: string, basePath: string, visible: boolean, compact: boolean, fullscreen: boolean, error: string) =>
      ipcRenderer.send('arkme-call:sync', id, basePath, visible, compact, fullscreen, error),
    release: (id: string) => ipcRenderer.send('arkme-call:release', id),
    command: (id: string, type: string, payload: unknown) => ipcRenderer.send('arkme-call:command', id, type, payload),
    requestMediaPermissions: (request: { camera?: boolean; microphone?: boolean }) =>
      ipcRenderer.invoke('arkme-call:request-media-permissions', {
        camera: request?.camera === true,
        microphone: request?.microphone === true,
      }),
    listen: (callback: (id: string, event: string, value: string) => void) => {
      const listener = (_: Electron.IpcRendererEvent, id: string, event: string, value: string) => callback(id, event, value);
      ipcRenderer.on('arkme-call:event', listener);
      return () => { ipcRenderer.removeListener('arkme-call:event', listener); };
    }
  }));
}

// Scoped desktop DSH engine lifecycle bridge for Upright Shell architecture.
if (window.top === window) {
  const enginePrefix = "arkme-desktop-engine:";
  contextBridge.exposeInMainWorld("arkmeDesktopEngine", Object.freeze({
    getState: () => ipcRenderer.sendSync(enginePrefix + "get-state"),
    onState: (listener: (state: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
      ipcRenderer.on(enginePrefix + "state", handler);
      return () => { ipcRenderer.removeListener(enginePrefix + "state", handler); };
    },
    onNavigate: (listener: (intent: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, intent: unknown) => listener(intent);
      ipcRenderer.on(enginePrefix + "navigate", handler);
      return () => { ipcRenderer.removeListener(enginePrefix + "navigate", handler); };
    },
    start: () => ipcRenderer.invoke(enginePrefix + "start"),
    installAndStart: () => ipcRenderer.invoke(enginePrefix + "install-and-start"),
    cancelInstall: () => ipcRenderer.invoke(enginePrefix + "cancel-install"),
    restart: () => ipcRenderer.invoke(enginePrefix + "restart"),
    repairSafeMode: () => ipcRenderer.invoke(enginePrefix + "repair-safe-mode"),
    setLazy: (lazy: boolean) => ipcRenderer.invoke(enginePrefix + "set-lazy", lazy === true)
  }));

  // Dedicated, versioned miniapp window bridge; never expose generic IPC to web content.
  const miniAppPrefix = "arkme-miniapp:";
  contextBridge.exposeInMainWorld("arkmeMiniApp", Object.freeze({
    version: 1,
    account: (account: string | null) => ipcRenderer.invoke(miniAppPrefix + "account", account),
    focusExisting: (accountKey: string, windowKey: string, expectedSessionId?: string) =>
      ipcRenderer.invoke(miniAppPrefix + "focus-existing", accountKey, windowKey, expectedSessionId),
    open: (target: unknown) => ipcRenderer.invoke(miniAppPrefix + "open", target),
    context: () => ipcRenderer.invoke(miniAppPrefix + "context"),
    active: () => ipcRenderer.invoke(miniAppPrefix + "active"),
    visitStarted: (info: unknown) => ipcRenderer.invoke(miniAppPrefix + "visit-started", info),
    setTitle: (title: string) => ipcRenderer.invoke(miniAppPrefix + "set-title", title),
    setBounds: (bounds: unknown) => ipcRenderer.invoke(miniAppPrefix + "set-bounds", bounds),
    getBounds: () => ipcRenderer.invoke(miniAppPrefix + "get-bounds"),
    prefillArko: (prompt: string) => ipcRenderer.invoke(miniAppPrefix + "prefill-arko", prompt),
    close: () => ipcRenderer.invoke(miniAppPrefix + "close"),
    onContextChanged: (listener: (value: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
      ipcRenderer.on(miniAppPrefix + "context-changed", handler);
      return () => { ipcRenderer.removeListener(miniAppPrefix + "context-changed", handler); };
    },
    onInvalidated: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on(miniAppPrefix + "invalidated", handler);
      return () => { ipcRenderer.removeListener(miniAppPrefix + "invalidated", handler); };
    },
    onPrefillArko: (listener: (value: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
      ipcRenderer.on(miniAppPrefix + "prefill-arko", handler);
      return () => { ipcRenderer.removeListener(miniAppPrefix + "prefill-arko", handler); };
    },
    onClosed: (listener: (value: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
      ipcRenderer.on(miniAppPrefix + "closed", handler);
      return () => { ipcRenderer.removeListener(miniAppPrefix + "closed", handler); };
    },
    onChromeState: (listener: (value: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
      ipcRenderer.on(miniAppPrefix + "chrome-state", handler);
      return () => { ipcRenderer.removeListener(miniAppPrefix + "chrome-state", handler); };
    },
    onCommand: (listener: (value: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value);
      ipcRenderer.on(miniAppPrefix + "command", handler);
      return () => { ipcRenderer.removeListener(miniAppPrefix + "command", handler); };
    },
  }));

  // First-party online system MiniApp singleton WebContentsView host for Jotmo Docs.
  const docsMiniAppPrefix = "arkme-docs-miniapp:";
  contextBridge.exposeInMainWorld("arkmeDocsMiniApp", Object.freeze({
    version: 1,
    open: (target: unknown) => ipcRenderer.invoke(docsMiniAppPrefix + "open", target),
    close: () => ipcRenderer.invoke(docsMiniAppPrefix + "close"),
    onOpenInBrowser: (listener: (value: { accountKey?: string | null; path: string }) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, value: { accountKey?: string | null; path: string }) => listener(value);
      ipcRenderer.on(docsMiniAppPrefix + "open-in-browser", handler);
      return () => { ipcRenderer.removeListener(docsMiniAppPrefix + "open-in-browser", handler); };
    },
  }));

  const arkoFloatPrefix = "arkme-arko-float:";
  contextBridge.exposeInMainWorld("arkmeArkoFloat", Object.freeze({
    toggleQuickWindow: () => ipcRenderer.invoke(arkoFloatPrefix + "toggle"),
    hideQuickWindow: () => ipcRenderer.invoke(arkoFloatPrefix + "hide"),
    openMainArko: () => ipcRenderer.invoke(arkoFloatPrefix + "open-main-arko"),
    getShortcut: () => ipcRenderer.invoke(arkoFloatPrefix + "shortcut-get"),
    setShortcut: (accelerator: string) => ipcRenderer.invoke(arkoFloatPrefix + "shortcut-set", accelerator),
    captureWindowPage: () => ipcRenderer.invoke(arkoFloatPrefix + "capture-page"),
    probeLongPage: () => ipcRenderer.invoke(arkoFloatPrefix + "probe-long-page"),
    captureLongPage: (options?: { maxScreens?: number; captureId?: string }) =>
      ipcRenderer.invoke(arkoFloatPrefix + "capture-long-page", options),
    abortLongPage: (captureId?: string) => ipcRenderer.invoke(arkoFloatPrefix + "abort-long-page", captureId),
    onLongCaptureProgress: (listener: (progress: unknown) => void) => {
      const handler = (_event: unknown, progress: unknown) => listener(progress);
      ipcRenderer.on(arkoFloatPrefix + "long-capture-progress", handler);
      return () => { ipcRenderer.removeListener(arkoFloatPrefix + "long-capture-progress", handler); };
    },
    copyImage: (base64Png: string) => ipcRenderer.invoke(arkoFloatPrefix + "copy-image", base64Png),
    saveImage: (base64Png: string, suggestedName?: string) =>
      ipcRenderer.invoke(arkoFloatPrefix + "save-image", base64Png, suggestedName),
    onShortcutTrigger: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on(arkoFloatPrefix + "shortcut-trigger", handler);
      return () => { ipcRenderer.removeListener(arkoFloatPrefix + "shortcut-trigger", handler); };
    },
    onFocusMainArko: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on(arkoFloatPrefix + "focus-main-arko", handler);
      return () => { ipcRenderer.removeListener(arkoFloatPrefix + "focus-main-arko", handler); };
    },
  }));
}
