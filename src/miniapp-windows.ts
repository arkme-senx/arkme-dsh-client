// PARITY_SPEC: docs/feature-parity/miniapp-desktop-window.md
export const MAX_MINIAPP_WINDOWS = 8;
export const MINIAPP_WINDOW_MIN_WIDTH = 360;
export const MINIAPP_WINDOW_MIN_HEIGHT = 480;
export const MINIAPP_WINDOW_DEFAULT_WIDTH = 440;
export const MINIAPP_WINDOW_DEFAULT_HEIGHT = 860;
export const MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX = 36;
export const MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX = 34;
export const MINIAPP_WINDOW_MAC_TRAFFIC_LIGHT_INSET_PX = 76;
export const MINIAPP_WINDOW_CLOSE_FORCE_TIMEOUT_MS = 1_500;
export const MINIAPP_WINDOW_STANDBY_WARM_DELAY_MS = 1_500;
export const MINIAPP_WINDOW_STANDBY_IDLE_TTL_MS = 90_000;
const MINIAPP_WINDOW_CASCADE_STEP_PX = 28;
const MAX_TARGET_JSON_BYTES = 2_000_000;
const MAX_PROMPT_LENGTH = 32_768;

export type MiniAppWindowPreferredChrome = "unified-v1";

export interface MiniAppWindowResolvedChrome {
  mode: "unified-mac" | "unified-win" | "native";
  heightPx: number;
  trafficLightInsetPx?: number;
  windowControlsOverlay?: boolean;
  isFullScreen?: boolean;
}

export function resolveMiniAppWindowChrome(
  preferredChrome: MiniAppWindowPreferredChrome | undefined,
  platform: NodeJS.Platform,
  options?: { disableUnified?: boolean }
): MiniAppWindowResolvedChrome {
  if (preferredChrome !== "unified-v1" || options?.disableUnified === true) {
    return { mode: "native", heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX };
  }
  if (platform === "darwin") {
    return {
      mode: "unified-mac",
      heightPx: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
      trafficLightInsetPx: MINIAPP_WINDOW_MAC_TRAFFIC_LIGHT_INSET_PX,
      isFullScreen: false,
    };
  }
  if (platform === "win32") {
    return {
      mode: "unified-win",
      heightPx: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
      windowControlsOverlay: true,
      isFullScreen: false,
    };
  }
  return { mode: "native", heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX };
}

export interface MiniAppTitleBarOverlayConfig {
  color: string;
  symbolColor: string;
  height: number;
}

export function resolveMiniAppTitleBarOverlay(isDark: boolean): MiniAppTitleBarOverlayConfig {
  return {
    color: "#00000000",
    symbolColor: isDark ? "#e5e7eb" : "#17191c",
    height: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
  };
}

export interface MiniAppWindowBoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MiniAppWindowBoundsRequest {
  width?: number;
  height?: number;
  maximized?: boolean;
}

export interface MiniAppWindowLiveBounds {
  width: number;
  height: number;
  maximized: boolean;
  fullScreen: boolean;
}

export type MiniAppTeamScene = "family" | "company" | "class" | "circle";

export interface MiniAppWindowTarget {
  accountKey: string;
  windowKey: string;
  sessionId: string;
  extensionId: string;
  title: string;
  session: Record<string, unknown>;
  shareUrl?: string;
  initialBounds?: MiniAppWindowBoundsRequest;
  preferredChrome?: MiniAppWindowPreferredChrome;
  resolvedChrome?: MiniAppWindowResolvedChrome;
  teamLabel?: string;
  teamScene?: MiniAppTeamScene;
  teamAccentColor?: string;
}

export interface MiniAppWindowClosedPayload {
  accountKey: string;
  windowKey: string;
  sessionId: string;
  visitId?: string;
  openedAtMs?: number;
}

export interface MiniAppWindowPrefillArkoPayload {
  accountKey: string;
  prompt: string;
}

export interface MiniAppWindowHandle {
  id: number;
  show(): void;
  focus(): void;
  restore(): void;
  maximize(): void;
  isMinimized(): boolean;
  isFullScreen?(): boolean;
  isDestroyed?(): boolean;
  close(): void;
  destroy(): void;
  load(): Promise<void>;
  setTitle(title: string): void;
  setLayoutBounds(bounds: MiniAppWindowBoundsRequest): void;
  getNormalBounds?(): MiniAppWindowLiveBounds;
  prepareForClaim?(target: MiniAppWindowTarget, existingCount: number): void;
  send(event: string, value?: unknown): void;
  on(event: "closed", listener: () => void): void;
}

export type MiniAppWindowOpenGuardResult =
  | { ok: true }
  | { ok: false; reason: string };

interface MiniAppWindowEntry {
  target: MiniAppWindowTarget;
  scope: string;
  window: MiniAppWindowHandle;
  invalidated: boolean;
  visitId?: string | undefined;
  openedAtMs?: number | undefined;
  closedNotified: boolean;
  forceCloseTimer?: ReturnType<typeof setTimeout> | undefined;
}

interface MiniAppStandbyEntry {
  window: MiniAppWindowHandle;
  scope: string;
  account: string;
  chromeMode: MiniAppWindowResolvedChrome["mode"];
  load: Promise<void>;
  loadFailed: boolean;
  pendingContextResolve?: ((target: MiniAppWindowTarget | null) => void) | undefined;
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
}

export function normalizeMiniAppAccountKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return null;
  return trimmed;
}

export function isValidMiniAppPreviewUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "[::1]") {
      return false;
    }
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    return parsed.pathname.startsWith("/miniapp-preview/");
  } catch {
    return false;
  }
}

function isValidOptionalShareUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function parseBoundsRequest(raw: unknown): MiniAppWindowBoundsRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid miniapp bounds");
  }
  const obj = raw as Record<string, unknown>;
  const result: MiniAppWindowBoundsRequest = {};
  if (obj.width !== undefined) {
    if (typeof obj.width !== "number" || !Number.isFinite(obj.width) || obj.width < 200 || obj.width > 8192) {
      throw new Error("Invalid miniapp window width");
    }
    result.width = Math.round(obj.width);
  }
  if (obj.height !== undefined) {
    if (typeof obj.height !== "number" || !Number.isFinite(obj.height) || obj.height < 200 || obj.height > 8192) {
      throw new Error("Invalid miniapp window height");
    }
    result.height = Math.round(obj.height);
  }
  if (obj.maximized !== undefined) {
    if (typeof obj.maximized !== "boolean") {
      throw new Error("Invalid miniapp maximized flag");
    }
    result.maximized = obj.maximized;
  }
  return result;
}

export function clampMiniAppWindowBounds(
  requested: { width?: number; height?: number } | undefined,
  workArea: MiniAppWindowBoundsRect,
  options?: { anchorBounds?: MiniAppWindowBoundsRect; cascadeIndex?: number }
): MiniAppWindowBoundsRect {
  const minW = Math.min(MINIAPP_WINDOW_MIN_WIDTH, workArea.width);
  const minH = Math.min(MINIAPP_WINDOW_MIN_HEIGHT, workArea.height);
  const desiredW = requested?.width ?? MINIAPP_WINDOW_DEFAULT_WIDTH;
  const desiredH = requested?.height ?? MINIAPP_WINDOW_DEFAULT_HEIGHT;
  const width = Math.round(Math.min(workArea.width, Math.max(minW, desiredW)));
  const height = Math.round(Math.min(workArea.height, Math.max(minH, desiredH)));

  const cascade = Math.max(0, options?.cascadeIndex ?? 0) % 6;
  const cascadeOffset = cascade * MINIAPP_WINDOW_CASCADE_STEP_PX;

  let x: number;
  let y: number;
  if (options?.anchorBounds) {
    x = Math.round(options.anchorBounds.x + (options.anchorBounds.width - width) / 2) + cascadeOffset;
    y = Math.round(options.anchorBounds.y + (options.anchorBounds.height - height) / 2) + cascadeOffset;
  } else {
    x = Math.round(workArea.x + (workArea.width - width) / 2) + cascadeOffset;
    y = Math.round(workArea.y + (workArea.height - height) / 2) + cascadeOffset;
  }

  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  return {
    x: Math.round(Math.max(workArea.x, Math.min(x, maxX))),
    y: Math.round(Math.max(workArea.y, Math.min(y, maxY))),
    width,
    height,
  };
}

function validateTarget(value: unknown): MiniAppWindowTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid miniapp target");
  }
  const raw = value as Record<string, unknown>;
  for (const key of ["accountKey", "windowKey", "sessionId", "extensionId", "title"] as const) {
    const field = raw[key];
    if (typeof field !== "string" || field.trim().length === 0 || field.length > 512) {
      throw new Error(`Invalid miniapp target field: ${key}`);
    }
  }
  if (!raw.session || typeof raw.session !== "object" || Array.isArray(raw.session)) {
    throw new Error("Invalid miniapp session");
  }
  const session = raw.session as Record<string, unknown>;
  if (session.sessionId !== raw.sessionId || session.extensionId !== raw.extensionId) {
    throw new Error("Miniapp session identity mismatch");
  }
  if (!isValidMiniAppPreviewUrl(session.previewUrl)) {
    throw new Error("Invalid miniapp preview URL");
  }
  const serialized = JSON.stringify(session);
  if (serialized.length > MAX_TARGET_JSON_BYTES) {
    throw new Error("Miniapp session payload too large");
  }

  const target: MiniAppWindowTarget = {
    accountKey: (raw.accountKey as string).trim(),
    windowKey: (raw.windowKey as string).trim(),
    sessionId: (raw.sessionId as string).trim(),
    extensionId: (raw.extensionId as string).trim(),
    title: (raw.title as string).trim(),
    session: structuredClone(session),
  };

  if (raw.shareUrl !== undefined) {
    if (!isValidOptionalShareUrl(raw.shareUrl)) {
      throw new Error("Invalid miniapp share URL");
    }
    target.shareUrl = raw.shareUrl;
  }
  if (raw.initialBounds !== undefined) {
    target.initialBounds = parseBoundsRequest(raw.initialBounds);
  }
  if (raw.preferredChrome === "unified-v1") {
    target.preferredChrome = "unified-v1";
  }
  if (typeof raw.teamLabel === "string") {
    const cleaned = raw.teamLabel.replace(/[\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029\u202A-\u202E\uFEFF]/g, "").trim();
    const label = Array.from(cleaned).slice(0, 48).join("");
    if (label) target.teamLabel = label;
  }
  if (typeof raw.teamScene === "string") {
    const scene = raw.teamScene.trim().toLowerCase();
    if (scene === "family" || scene === "company" || scene === "class" || scene === "circle") {
      target.teamScene = scene;
    }
  }
  if (typeof raw.teamAccentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.teamAccentColor.trim())) {
    target.teamAccentColor = raw.teamAccentColor.trim();
  }
  return target;
}

export class MiniAppWindows {
  private readonly entries = new Map<number, MiniAppWindowEntry>();
  private readonly openingByKey = new Map<string, Promise<void>>();
  private pendingCreates = 0;
  private account: string | null = null;
  private readonly forceCloseTimeoutMs: number;
  private readonly standbyWarmDelayMs: number;
  private readonly standbyIdleTtlMs: number;
  private standby: MiniAppStandbyEntry | null = null;
  private standbyWarmTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ports: {
    scope(): string;
    canOpen?(): MiniAppWindowOpenGuardResult;
    resolveChrome?(preferredChrome?: MiniAppWindowPreferredChrome): MiniAppWindowResolvedChrome;
    create(target: MiniAppWindowTarget, existingCount: number): MiniAppWindowHandle;
    createStandby?(resolvedChrome: MiniAppWindowResolvedChrome): MiniAppWindowHandle | null;
    notifyClosed?(payload: MiniAppWindowClosedPayload): void;
    notifyPrefillArko?(payload: MiniAppWindowPrefillArkoPayload): void;
    forceCloseTimeoutMs?: number;
    standbyWarmDelayMs?: number;
    standbyIdleTtlMs?: number;
  }) {
    this.forceCloseTimeoutMs = ports.forceCloseTimeoutMs ?? MINIAPP_WINDOW_CLOSE_FORCE_TIMEOUT_MS;
    this.standbyWarmDelayMs = ports.standbyWarmDelayMs ?? MINIAPP_WINDOW_STANDBY_WARM_DELAY_MS;
    this.standbyIdleTtlMs = ports.standbyIdleTtlMs ?? MINIAPP_WINDOW_STANDBY_IDLE_TTL_MS;
  }

  get size(): number {
    this.reconcileScope();
    return this.entries.size + this.pendingCreates;
  }

  get hasStandby(): boolean {
    return this.standby !== null;
  }

  private clearStandbyWarmTimer(): void {
    if (this.standbyWarmTimer !== undefined) {
      clearTimeout(this.standbyWarmTimer);
      this.standbyWarmTimer = undefined;
    }
  }

  private discardStandby(destroyWindow = true): void {
    this.clearStandbyWarmTimer();
    const current = this.standby;
    if (!current) return;
    this.standby = null;
    if (current.idleTimer !== undefined) {
      clearTimeout(current.idleTimer);
      delete current.idleTimer;
    }
    const resolveWaiter = current.pendingContextResolve;
    current.pendingContextResolve = undefined;
    resolveWaiter?.(null);
    if (destroyWindow && current.window.isDestroyed?.() !== true) {
      current.window.destroy();
    }
  }

  private scheduleWarmStandby(delayMs = this.standbyWarmDelayMs): void {
    if (!this.ports.createStandby) return;
    if (this.account === null || !this.canInteract()) return;
    if (this.standby !== null) return;
    if (this.entries.size + this.pendingCreates >= MAX_MINIAPP_WINDOWS) return;
    this.clearStandbyWarmTimer();
    const timer = setTimeout(() => {
      this.standbyWarmTimer = undefined;
      this.prepareStandbyNow();
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.standbyWarmTimer = timer;
  }

  private prepareStandbyNow(): void {
    if (!this.ports.createStandby) return;
    if (this.standby !== null) return;
    const activeAccount = this.account;
    if (activeAccount === null || !this.canInteract()) return;
    if (this.entries.size + this.pendingCreates >= MAX_MINIAPP_WINDOWS) return;

    const launchScope = this.ports.scope();
    const resolvedChrome = this.ports.resolveChrome
      ? this.ports.resolveChrome("unified-v1")
      : { mode: "native" as const, heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX };
    let window: MiniAppWindowHandle | null = null;
    try {
      window = this.ports.createStandby(resolvedChrome);
    } catch {
      return;
    }
    if (!window) return;

    const warm: MiniAppStandbyEntry = {
      window,
      scope: launchScope,
      account: activeAccount,
      chromeMode: resolvedChrome.mode,
      load: Promise.resolve(),
      loadFailed: false,
    };
    this.standby = warm;

    window.on("closed", () => {
      if (this.standby === warm) {
        this.discardStandby(false);
      }
    });

    const idleTimer = setTimeout(() => {
      if (this.standby === warm) {
        this.discardStandby(true);
      }
    }, Math.max(1_000, this.standbyIdleTtlMs));
    idleTimer.unref?.();
    warm.idleTimer = idleTimer;

    warm.load = window.load().catch((error: unknown) => {
      warm.loadFailed = true;
      if (this.standby === warm) {
        this.discardStandby(true);
      }
      throw error;
    });
    // Standby preload failures are non-fatal; the next open cleanly falls back to a fresh window.
    void warm.load.catch(() => {});
  }

  private assertCanOpen(): void {
    const guard = this.ports.canOpen?.();
    if (guard && !guard.ok) {
      throw new Error(guard.reason);
    }
  }

  private canInteract(): boolean {
    const guard = this.ports.canOpen?.();
    return !guard || guard.ok;
  }

  private clearForceCloseTimer(entry: MiniAppWindowEntry): void {
    if (entry.forceCloseTimer !== undefined) {
      clearTimeout(entry.forceCloseTimer);
      delete entry.forceCloseTimer;
    }
  }

  private emitClosedOnce(entry: MiniAppWindowEntry): void {
    this.clearForceCloseTimer(entry);
    if (entry.closedNotified) return;
    entry.closedNotified = true;
    this.ports.notifyClosed?.({
      accountKey: entry.target.accountKey,
      windowKey: entry.target.windowKey,
      sessionId: entry.target.sessionId,
      ...(entry.visitId === undefined ? {} : { visitId: entry.visitId }),
      ...(entry.openedAtMs === undefined ? {} : { openedAtMs: entry.openedAtMs }),
    });
  }

  private forceDestroyEntry(entry: MiniAppWindowEntry, sendInvalidated = false): void {
    this.clearForceCloseTimer(entry);
    const wasInvalidated = entry.invalidated;
    entry.invalidated = true;
    if (sendInvalidated && !wasInvalidated) {
      entry.window.send("invalidated", undefined);
    }
    this.entries.delete(entry.window.id);
    entry.window.destroy();
    this.emitClosedOnce(entry);
  }

  /** Reclaim any windows whose runtime scope or account has been superseded so zombies never linger or block refreshes. */
  reconcileScope(): void {
    const currentScope = this.ports.scope();
    for (const entry of [...this.entries.values()]) {
      if (entry.invalidated || entry.scope !== currentScope || entry.target.accountKey !== this.account) {
        this.forceDestroyEntry(entry, true);
      }
    }
    if (
      this.standby !== null
      && (
        this.standby.scope !== currentScope
        || this.standby.account !== this.account
        || !this.canInteract()
        || this.standby.loadFailed
        || this.standby.window.isDestroyed?.() === true
      )
    ) {
      this.discardStandby(true);
    }
  }

  setAccount(account: string | null): void {
    const normalized = normalizeMiniAppAccountKey(account);
    const changed = normalized !== this.account;
    this.account = normalized;
    for (const entry of [...this.entries.values()]) {
      if (entry.target.accountKey !== normalized) {
        this.forceDestroyEntry(entry, true);
      }
    }
    if (normalized === null || changed) {
      this.discardStandby(true);
      if (normalized !== null) {
        this.scheduleWarmStandby();
      }
    }
  }

  isActive(id: number): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    if (entry.invalidated || entry.scope !== this.ports.scope() || entry.target.accountKey !== this.account) {
      this.forceDestroyEntry(entry, true);
      return false;
    }
    return this.canInteract();
  }

  /** Used exclusively by `arkme-miniapp:active` IPC so parked standby renderers (including legacy plugins) are not falsely invalidated before claim. */
  isActiveOrStandby(id: number): boolean {
    if (this.isActive(id)) return true;
    const warm = this.standby;
    if (!warm || warm.window.id !== id) return false;
    if (warm.scope !== this.ports.scope() || warm.account !== this.account || !this.canInteract() || warm.loadFailed) {
      this.discardStandby(true);
      return false;
    }
    return true;
  }

  context(id: number): MiniAppWindowTarget | undefined {
    this.reconcileScope();
    if (!this.canInteract()) return undefined;
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.target.resolvedChrome && typeof entry.window.isFullScreen === "function") {
      return {
        ...entry.target,
        resolvedChrome: {
          ...entry.target.resolvedChrome,
          isFullScreen: entry.window.isFullScreen(),
        },
      };
    }
    return entry.target;
  }

  /** Resolves immediately for claimed windows; holds a zero-CPU pending promise for a warm standby renderer until claimed or discarded. */
  awaitContext(id: number): MiniAppWindowTarget | null | Promise<MiniAppWindowTarget | null> {
    this.reconcileScope();
    if (!this.canInteract()) return null;
    const live = this.context(id);
    if (live !== undefined) return live;
    const warm = this.standby;
    if (warm && warm.window.id === id) {
      return new Promise<MiniAppWindowTarget | null>((resolve) => {
        warm.pendingContextResolve?.(null);
        warm.pendingContextResolve = resolve;
      });
    }
    return null;
  }

  focusExisting(accountKey: unknown, windowKey: unknown, expectedSessionId?: unknown): boolean {
    this.reconcileScope();
    const normalizedAccount = normalizeMiniAppAccountKey(accountKey);
    if (typeof windowKey !== "string") return false;
    const normalizedKey = windowKey.trim();
    if (!normalizedAccount || !normalizedKey || normalizedAccount !== this.account) return false;
    if (!this.canInteract()) return false;
    const normalizedSessionId = typeof expectedSessionId === "string" && expectedSessionId.trim() !== ""
      ? expectedSessionId.trim()
      : undefined;
    for (const entry of this.entries.values()) {
      if (
        entry.target.windowKey === normalizedKey
        && (normalizedSessionId === undefined || entry.target.sessionId === normalizedSessionId)
        && this.isActive(entry.window.id)
      ) {
        this.clearForceCloseTimer(entry);
        if (entry.window.isMinimized()) entry.window.restore();
        entry.window.show();
        entry.window.focus();
        return true;
      }
    }
    return false;
  }

  async open(value: unknown): Promise<void> {
    this.reconcileScope();
    this.assertCanOpen();
    const target = validateTarget(value);
    if (target.accountKey !== this.account) {
      throw new Error("MiniApp account changed");
    }

    // Serialize concurrent opens for the same windowKey so rapid double-clicks
    // (or 3+ overlapping calls) cannot create duplicate windows.
    while (true) {
      const prior = this.openingByKey.get(target.windowKey);
      if (!prior) break;
      await prior.catch(() => undefined);
    }

    const task = this.openSerialized(target);
    this.openingByKey.set(target.windowKey, task);
    try {
      await task;
    } finally {
      if (this.openingByKey.get(target.windowKey) === task) {
        this.openingByKey.delete(target.windowKey);
      }
    }
  }

  private async openSerialized(target: MiniAppWindowTarget): Promise<void> {
    this.reconcileScope();
    this.assertCanOpen();
    if (target.accountKey !== this.account) {
      throw new Error("MiniApp account changed");
    }

    for (const entry of this.entries.values()) {
      if (entry.target.windowKey === target.windowKey && this.isActive(entry.window.id)) {
        this.clearForceCloseTimer(entry);
        const previousSessionId = entry.target.sessionId;
        const previousVisitId = entry.visitId;
        const previousOpenedAtMs = entry.openedAtMs;
        if (previousSessionId !== target.sessionId) {
          const existingChrome = entry.target.resolvedChrome;
          const existingPreferredChrome = entry.target.preferredChrome;
          const nextChrome = existingChrome
            ? {
                ...existingChrome,
                ...(typeof entry.window.isFullScreen === "function"
                  ? { isFullScreen: entry.window.isFullScreen() }
                  : {}),
              }
            : undefined;
          const { preferredChrome: _incomingPreferred, ...targetRest } = target;
          const nextTarget: MiniAppWindowTarget = {
            ...targetRest,
            ...(existingPreferredChrome ? { preferredChrome: existingPreferredChrome } : {}),
            ...(nextChrome ? { resolvedChrome: nextChrome } : {}),
          };
          entry.target = nextTarget;
          delete entry.visitId;
          delete entry.openedAtMs;
          entry.window.setTitle(nextTarget.title);
          entry.window.send("context-changed", nextTarget);
          if (nextTarget.initialBounds) {
            entry.window.setLayoutBounds(nextTarget.initialBounds);
          }
          this.ports.notifyClosed?.({
            accountKey: nextTarget.accountKey,
            windowKey: nextTarget.windowKey,
            sessionId: previousSessionId,
            ...(previousVisitId === undefined ? {} : { visitId: previousVisitId }),
            ...(previousOpenedAtMs === undefined ? {} : { openedAtMs: previousOpenedAtMs }),
          });
        }
        if (entry.window.isMinimized()) entry.window.restore();
        entry.window.show();
        entry.window.focus();
        return;
      }
    }

    if (this.entries.size + this.pendingCreates >= MAX_MINIAPP_WINDOWS) {
      throw new Error(`同时打开的小程序窗口已达上限（${MAX_MINIAPP_WINDOWS} 个），请先关闭部分窗口后再试`);
    }

    const launchScope = this.ports.scope();
    const resolvedChrome = this.ports.resolveChrome
      ? this.ports.resolveChrome(target.preferredChrome)
      : { mode: "native" as const, heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX };
    const resolvedTarget: MiniAppWindowTarget = {
      ...target,
      resolvedChrome,
    };
    this.pendingCreates += 1;
    let window: MiniAppWindowHandle;
    let entry: MiniAppWindowEntry;
    let claimedWarm: MiniAppStandbyEntry | null = null;
    try {
      const warm = this.standby;
      if (
        warm !== null
        && warm.scope === launchScope
        && warm.account === target.accountKey
        && warm.chromeMode === resolvedChrome.mode
        && !warm.loadFailed
        && warm.window.isDestroyed?.() !== true
      ) {
        this.standby = null;
        if (warm.idleTimer !== undefined) {
          clearTimeout(warm.idleTimer);
          delete warm.idleTimer;
        }
        claimedWarm = warm;
        window = warm.window;
      } else {
        window = this.ports.create(resolvedTarget, this.entries.size);
      }
      entry = {
        target: resolvedTarget,
        scope: launchScope,
        window,
        invalidated: false,
        closedNotified: false,
      };
      const existingCountBeforeAdd = this.entries.size;
      this.entries.set(window.id, entry);
      window.on("closed", () => {
        if (this.entries.get(window.id) === entry) {
          this.entries.delete(window.id);
          this.emitClosedOnce(entry);
        }
      });
      if (claimedWarm) {
        try {
          window.prepareForClaim?.(resolvedTarget, existingCountBeforeAdd);
        } catch (claimErr) {
          const resolveWaiter = claimedWarm.pendingContextResolve;
          claimedWarm.pendingContextResolve = undefined;
          resolveWaiter?.(null);
          if (this.entries.has(window.id)) {
            this.forceDestroyEntry(entry);
          }
          throw claimErr;
        }
      }
    } finally {
      this.pendingCreates -= 1;
    }

    const cancelWarmContextWaiter = () => {
      if (!claimedWarm?.pendingContextResolve) return;
      const resolveWaiter = claimedWarm.pendingContextResolve;
      claimedWarm.pendingContextResolve = undefined;
      resolveWaiter(null);
    };

    try {
      if (claimedWarm) {
        await claimedWarm.load;
      } else {
        await window.load();
      }
      if (!this.entries.has(window.id)) {
        cancelWarmContextWaiter();
        throw new Error("小程序窗口已关闭");
      }
      const postLoadGuard = this.ports.canOpen?.();
      if (postLoadGuard && !postLoadGuard.ok) {
        cancelWarmContextWaiter();
        this.forceDestroyEntry(entry);
        throw new Error(postLoadGuard.reason);
      }
      if (!this.isActive(window.id)) {
        cancelWarmContextWaiter();
        this.forceDestroyEntry(entry);
        throw new Error("账号或运行环境已切换，请重新打开小程序");
      }
      if (claimedWarm?.pendingContextResolve) {
        const deliver = claimedWarm.pendingContextResolve;
        claimedWarm.pendingContextResolve = undefined;
        deliver(this.context(window.id) ?? resolvedTarget);
      }
      window.show();
      if (target.initialBounds?.maximized) {
        window.maximize();
      }
      window.focus();
      this.scheduleWarmStandby();
    } catch (error) {
      cancelWarmContextWaiter();
      if (this.entries.has(window.id)) {
        this.forceDestroyEntry(entry);
      }
      throw error;
    }
  }

  registerVisit(id: number, value: unknown): boolean {
    if (!this.isActive(id) || !value || typeof value !== "object" || Array.isArray(value)) return false;
    const entry = this.entries.get(id)!;
    const raw = value as Record<string, unknown>;
    if (typeof raw.sessionId !== "string" || raw.sessionId !== entry.target.sessionId) return false;
    if (typeof raw.visitId !== "string" || raw.visitId.trim().length === 0 || raw.visitId.length > 256) return false;
    const openedAtMs = typeof raw.openedAtMs === "number" && Number.isFinite(raw.openedAtMs) && raw.openedAtMs > 0
      ? Math.round(raw.openedAtMs)
      : Date.now();
    entry.visitId = raw.visitId.trim();
    entry.openedAtMs = openedAtMs;
    return true;
  }

  setTitle(id: number, title: unknown): boolean {
    if (!this.isActive(id) || typeof title !== "string") return false;
    const trimmed = title.trim();
    if (!trimmed || trimmed.length > 256) return false;
    const entry = this.entries.get(id)!;
    entry.target = { ...entry.target, title: trimmed };
    entry.window.setTitle(trimmed);
    return true;
  }

  setLayoutBounds(id: number, rawBounds: unknown): boolean {
    if (!this.isActive(id)) return false;
    let parsed: MiniAppWindowBoundsRequest;
    try {
      parsed = parseBoundsRequest(rawBounds);
    } catch {
      return false;
    }
    this.entries.get(id)!.window.setLayoutBounds(parsed);
    return true;
  }

  getBounds(id: number): MiniAppWindowLiveBounds | null {
    if (!this.isActive(id)) return null;
    return this.entries.get(id)!.window.getNormalBounds?.() ?? null;
  }

  prefillArko(id: number, prompt: unknown): boolean {
    if (!this.isActive(id) || typeof prompt !== "string") return false;
    const trimmed = prompt.trim();
    if (!trimmed || trimmed.length > MAX_PROMPT_LENGTH) return false;
    const entry = this.entries.get(id)!;
    this.ports.notifyPrefillArko?.({
      accountKey: entry.target.accountKey,
      prompt: trimmed,
    });
    return true;
  }

  close(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.window.close();
    // Escalate to destroy() if close() is ignored/cancelled (e.g. hung renderer or beforeunload).
    if (this.entries.has(id) && entry.forceCloseTimer === undefined) {
      const timer = setTimeout(() => {
        if (this.entries.get(id) === entry) {
          this.forceDestroyEntry(entry);
        }
      }, this.forceCloseTimeoutMs);
      timer.unref?.();
      entry.forceCloseTimer = timer;
    }
  }

  closeAll(): void {
    this.discardStandby(true);
    for (const entry of [...this.entries.values()]) {
      this.forceDestroyEntry(entry, true);
    }
  }
}
