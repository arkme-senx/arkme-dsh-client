// PARITY_SPEC: docs/feature-parity/runtime-inplace-refresh.md
import semver from "semver";
import { ConversationDraftSaveError } from "./conversation-window-ipc.js";
import {
  isDeterministicRuntimeArtifactError,
  runtimeArtifactFailureCode,
  RuntimePluginReadinessError
} from "./runtime/errors.js";
import type { ElectronRuntimeRefreshPolicy } from "./runtime/manifest.js";
import type { RuntimeFailurePhase, RuntimeFailureScope } from "./runtime/state.js";
import type {
  RuntimeUpdateInPlaceRefreshBlockedKind,
  RuntimeUpdateInPlaceRefreshResult
} from "./runtime-update-notice.js";
import {
  formatStandaloneCoreBusyReason,
  StandaloneCoreBusyError,
  type StandaloneCoreBusyStatus
} from "./standalone-core-supervisor.js";

export class InPlaceRefreshCancelledError extends Error {
  constructor(message = "当前刷新已取消，请稍后重试") {
    super(message);
    this.name = "InPlaceRefreshCancelledError";
  }
}

export type RuntimeRefreshPageStateStatus = "unknown" | "loading" | "ready" | "error";

export interface RuntimeRefreshPageState {
  readonly status: RuntimeRefreshPageStateStatus;
  readonly directRecordingBusy: boolean;
  readonly pendingLocalRecordings: boolean;
}

export type RendererRefreshGuardResult =
  | { readonly ok: true; readonly leaseToken?: string }
  | { readonly ok: false; readonly reason?: string; readonly leaseToken?: string };

export interface InPlaceRefreshSnapshot<TRuntime> {
  readonly previousRuntime: TRuntime | null;
  readonly previousReleaseId: string | undefined;
  readonly previousPort: number | undefined;
  readonly previousOrigin: string | null;
  readonly savedRouteUrl: string;
}

export interface InPlaceRefreshRelease {
  readonly releaseId: string;
  readonly probation: boolean;
}

export interface InPlaceRefreshLaunchOutcome<TRuntime> {
  readonly runtime: TRuntime;
  readonly releaseId: string | undefined;
  readonly harnessInstalled: boolean;
  readonly port: number | undefined;
}

export interface InPlaceRefreshCancellation {
  readonly cancelled: boolean;
  readonly destructiveExitOrInstall?: boolean;
  readonly reason?: string;
}

export interface InPlaceRuntimeRefreshPorts<TRuntime, TRelease extends InPlaceRefreshRelease> {
  readonly signal: AbortSignal;
  getCancellation(): InPlaceRefreshCancellation;
  canRefreshInPlace(): boolean;
  isAppUpdateInstalling(): boolean;
  isAppUpdateSuppressed(): boolean;
  isAccountScopeTransitionActive?(): boolean;
  isDshHarnessInstallInFlight(): boolean;
  isDshEngineStarting(): boolean;
  hasOpenLongArticleWindows(): boolean;
  hasOpenConversationWindows(): boolean;
  hasOpenMiniAppWindows?(): boolean;
  isCallWindowVisible(): boolean;
  getPageState(): RuntimeRefreshPageState;
  acquireRendererRefreshGuard(): Promise<RendererRefreshGuardResult>;
  isRendererRefreshGuardValid?(leaseToken: string): boolean;
  releaseRendererRefreshGuard(leaseToken?: string): void;
  getCoreBusyStatus(): Promise<StandaloneCoreBusyStatus>;
  waitForManagerIdle(): Promise<void>;
  stagedCandidateReleaseId(): Promise<string | undefined>;
  activeCandidateReleaseId(): Promise<string | undefined>;
  resolveActiveFallbackRelease?(): Promise<TRelease | undefined>;
  currentActiveReleaseId(): string | undefined;
  prepareConversationWindowsToClose(): Promise<void>;
  captureSnapshot(): InPlaceRefreshSnapshot<TRuntime>;
  beginStopPhase(): void;
  endRefreshPhase(): void;
  stopDshEngineStrict(): Promise<void>;
  restoreDshIdleAfterAbortedStop(): void;
  stopStandaloneCoreStrict(options: { onlyIfIdle: boolean }): Promise<void>;
  recoverBeforePrepare(): Promise<void>;
  prepareForLaunch(): Promise<TRelease>;
  hasStandaloneCoreBundle(release: TRelease): boolean;
  quarantineCandidate(releaseId: string, failure: { code: string; reason: string }): Promise<TRelease | undefined>;
  rollbackCandidate(
    releaseId: string,
    failure: { phase: RuntimeFailurePhase; scope: RuntimeFailureScope; code: string; reason: string }
  ): Promise<TRelease | undefined>;
  configureAndLaunch(
    release: TRelease,
    snapshot: InPlaceRefreshSnapshot<TRuntime>
  ): Promise<InPlaceRefreshLaunchOutcome<TRuntime>>;
  isCoreRunning(): boolean;
  hasUnexitedCoreProcess?(): boolean;
  restoreFallbackRuntime(
    snapshot: InPlaceRefreshSnapshot<TRuntime>,
    fallbackRelease: TRelease | undefined
  ): Promise<void>;
  renderFailure(error: unknown): Promise<void>;
  logDiagnostic(event: string, details?: unknown): void;
}

export const DEFAULT_ROLLBACK_DETAIL = "新版本校验失败，已自动回退到当前版本。";
export const DEFAULT_RECOVERY_FAILED_DETAIL = "新版本启用失败，且旧版本恢复未完成，请点击重试或重启应用。";

export const DEFAULT_DENIED_INPLACE_REFRESH_PLUGIN_VERSIONS: readonly string[] = Object.freeze([
  "3.0.118",
  "3.0.119"
]);

export interface RuntimeActivationPolicyInput {
  readonly inPlaceSupported: boolean;
  readonly activePluginVersion?: string;
  readonly remotePolicy?: ElectronRuntimeRefreshPolicy;
  readonly consecutiveActiveRequestBlocks: number;
  readonly lastBlockedKind?: RuntimeUpdateInPlaceRefreshBlockedKind;
}

export interface RuntimeActivationPolicyDecision {
  readonly primaryMode: "refresh" | "restart";
  readonly restartFallbackAvailable: boolean;
  readonly reason?:
    | "unsupported"
    | "remote-policy-restart-only"
    | "denied-source-plugin-version"
    | "repeated-active-request-blocked"
    | "active-request-blocked-once"
    | "probe-error";
}

function normalizePluginVersion(version: string | undefined): string | undefined {
  if (typeof version !== "string") return undefined;
  const trimmed = version.trim();
  if (trimmed === "") return undefined;
  return semver.valid(trimmed) ?? undefined;
}

export function evaluateRuntimeActivationPolicy(
  input: RuntimeActivationPolicyInput
): RuntimeActivationPolicyDecision {
  if (!input.inPlaceSupported) {
    return { primaryMode: "restart", restartFallbackAvailable: false, reason: "unsupported" };
  }
  if (input.remotePolicy?.mode === "restartOnly") {
    return { primaryMode: "restart", restartFallbackAvailable: false, reason: "remote-policy-restart-only" };
  }
  const activeVersion = normalizePluginVersion(input.activePluginVersion);
  if (activeVersion !== undefined) {
    const deniedByDefault = DEFAULT_DENIED_INPLACE_REFRESH_PLUGIN_VERSIONS.includes(activeVersion);
    const deniedByRemote = input.remotePolicy?.denySourcePluginVersions?.includes(activeVersion) === true;
    if (deniedByDefault || deniedByRemote) {
      return { primaryMode: "restart", restartFallbackAvailable: false, reason: "denied-source-plugin-version" };
    }
  }
  if (input.consecutiveActiveRequestBlocks >= 2) {
    return { primaryMode: "restart", restartFallbackAvailable: false, reason: "repeated-active-request-blocked" };
  }
  if (input.consecutiveActiveRequestBlocks === 1) {
    return { primaryMode: "refresh", restartFallbackAvailable: true, reason: "active-request-blocked-once" };
  }
  if (input.lastBlockedKind === "probe-error") {
    return { primaryMode: "refresh", restartFallbackAvailable: true, reason: "probe-error" };
  }
  return { primaryMode: "refresh", restartFallbackAvailable: false };
}

export interface SharedDesktopUpdateSafetyPorts {
  isAccountScopeTransitionActive?(): boolean;
  isDshHarnessInstallInFlight(): boolean;
  isDshEngineStarting(): boolean;
  hasOpenLongArticleWindows(): boolean;
  hasOpenConversationWindows(): boolean;
  hasOpenMiniAppWindows?(): boolean;
  isCallWindowVisible(): boolean;
  hasActiveHarnessRenderer?(): boolean;
  getPageState(): RuntimeRefreshPageState;
  prepareConversationWindowsToClose(): Promise<void>;
  acquireRendererRefreshGuard(): Promise<RendererRefreshGuardResult>;
  isRendererRefreshGuardValid?(leaseToken: string): boolean;
  releaseRendererRefreshGuard(leaseToken?: string): void;
}

export type SharedDesktopRestartGateResult =
  | { readonly ok: true; readonly releaseGuard: () => void }
  | { readonly ok: false; readonly blockedReason: string };

export function checkSharedDesktopUpdateSafetyGates(
  ports: Pick<
    SharedDesktopUpdateSafetyPorts,
    | "isAccountScopeTransitionActive"
    | "isDshHarnessInstallInFlight"
    | "isDshEngineStarting"
    | "hasOpenLongArticleWindows"
    | "hasOpenConversationWindows"
    | "hasOpenMiniAppWindows"
    | "isCallWindowVisible"
    | "hasActiveHarnessRenderer"
    | "getPageState"
  >,
  actionLabel = "刷新"
): string | undefined {
  if (ports.isAccountScopeTransitionActive?.() === true) {
    return `正在切换账号环境，请完成后再${actionLabel}`;
  }
  if (ports.isDshHarnessInstallInFlight()) {
    return `正在安装本地引擎，请完成后再${actionLabel}`;
  }
  if (ports.isDshEngineStarting()) {
    return `本地引擎正在启动，请稍候再${actionLabel}`;
  }
  if (ports.hasOpenLongArticleWindows()) {
    return `请先保存并关闭长文窗口后再${actionLabel}`;
  }
  if (ports.hasOpenConversationWindows()) {
    return `请先关闭独立会话窗口后再${actionLabel}`;
  }
  if (ports.hasOpenMiniAppWindows?.()) {
    return `请先关闭小程序窗口后再${actionLabel}`;
  }
  if (ports.isCallWindowVisible()) {
    return `请先结束当前通话后再${actionLabel}`;
  }
  if (ports.hasActiveHarnessRenderer?.() !== false) {
    return checkPageStateGate(ports.getPageState(), actionLabel);
  }
  return undefined;
}

export async function executeSafeDesktopRestartGate(
  ports: SharedDesktopUpdateSafetyPorts,
  actionLabel = "重启更新"
): Promise<SharedDesktopRestartGateResult> {
  const initialBlocked = checkSharedDesktopUpdateSafetyGates(ports, actionLabel);
  if (initialBlocked !== undefined) {
    return { ok: false, blockedReason: initialBlocked };
  }
  try {
    await ports.prepareConversationWindowsToClose();
  } catch (error) {
    if (error instanceof ConversationDraftSaveError) {
      return { ok: false, blockedReason: `请先保存当前草稿后再${actionLabel}` };
    }
    throw error;
  }
  const afterDraftBlocked = checkSharedDesktopUpdateSafetyGates(ports, actionLabel);
  if (afterDraftBlocked !== undefined) {
    return { ok: false, blockedReason: afterDraftBlocked };
  }
  if (ports.hasActiveHarnessRenderer?.() === false) {
    return { ok: true, releaseGuard: () => {} };
  }
  const guard = await ports.acquireRendererRefreshGuard();
  let released = false;
  const releaseGuard = () => {
    if (released) return;
    released = true;
    ports.releaseRendererRefreshGuard(guard.leaseToken);
  };
  if (!guard.ok) {
    releaseGuard();
    return { ok: false, blockedReason: formatRendererRefreshGuardReason(guard.reason, actionLabel) };
  }
  if (guard.leaseToken !== undefined && ports.isRendererRefreshGuardValid?.(guard.leaseToken) === false) {
    releaseGuard();
    return { ok: false, blockedReason: `页面在准备期间已重新加载，请重试${actionLabel}` };
  }
  const postGuardBlocked = checkSharedDesktopUpdateSafetyGates(ports, actionLabel);
  if (postGuardBlocked !== undefined) {
    releaseGuard();
    return { ok: false, blockedReason: postGuardBlocked };
  }
  return { ok: true, releaseGuard };
}

const TRANSIENT_ACTIVE_REQUEST_SETTLE_MS = 3_000;
const TRANSIENT_ACTIVE_REQUEST_POLL_MS = 100;

function isOnlyTransientActiveRequest(reasons: readonly string[]): boolean {
  return reasons.length > 0 && reasons.every(reason => reason === "active-request");
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function formatRendererRefreshGuardReason(
  reason: string | undefined,
  actionLabel = "刷新"
): string {
  if (reason === "recording-busy") return `正在进行本地录音或保存，请完成后再${actionLabel}`;
  if (reason === "pending-recordings") return `本地仍有待上传的录音，请先上传或清理后再${actionLabel}`;
  if (reason === "journal-loading") return `正在检查本地录音状态，请稍候再${actionLabel}`;
  if (reason === "journal-error") return `无法读取本地录音存储状态，暂不可${actionLabel}，请稍后重试或重启应用`;
  return `无法确认页面录音状态，暂不可${actionLabel}，请稍后重试或重启应用`;
}

function checkPageStateGate(pageState: RuntimeRefreshPageState, actionLabel = "刷新"): string | undefined {
  if (pageState.status === "unknown") return `页面状态尚未就绪，请稍候再${actionLabel}`;
  if (pageState.status === "loading") return `正在检查本地录音状态，请稍候再${actionLabel}`;
  if (pageState.status === "error") return `无法读取本地录音存储状态，暂不可${actionLabel}，请稍后重试或重启应用`;
  if (pageState.directRecordingBusy) return `正在进行本地录音或保存，请完成后再${actionLabel}`;
  if (pageState.pendingLocalRecordings) return `本地仍有待上传的录音，请先上传或清理后再${actionLabel}`;
  return undefined;
}

export async function executeInPlaceRuntimeRefresh<TRuntime, TRelease extends InPlaceRefreshRelease>(
  ports: InPlaceRuntimeRefreshPorts<TRuntime, TRelease>
): Promise<RuntimeUpdateInPlaceRefreshResult> {
  const checkCancelled = (): { cancelled: true; destructive: boolean; reason: string } | { cancelled: false } => {
    const state = ports.getCancellation();
    if (ports.signal.aborted || state.cancelled) {
      return {
        cancelled: true,
        destructive: state.destructiveExitOrInstall === true || ports.signal.aborted,
        reason: state.reason ?? "当前操作已取消，请稍后重试"
      };
    }
    return { cancelled: false };
  };

  const checkPreFlightGates = (): RuntimeUpdateInPlaceRefreshResult | undefined => {
    const cancel = checkCancelled();
    if (cancel.cancelled) {
      return { ok: false, outcome: "blocked", blockedReason: cancel.reason };
    }
    if (!ports.canRefreshInPlace()) {
      return { ok: false, outcome: "blocked", fallbackToRestart: true };
    }
    if (ports.isAppUpdateInstalling() || ports.isAppUpdateSuppressed()) {
      return { ok: false, outcome: "blocked", blockedKind: "safety-gate", blockedReason: "正在安装客户端更新，请稍候" };
    }
    const safetyBlocked = checkSharedDesktopUpdateSafetyGates(ports, "刷新");
    if (safetyBlocked !== undefined) {
      return { ok: false, outcome: "blocked", blockedKind: "safety-gate", blockedReason: safetyBlocked };
    }
    return undefined;
  };

  const initialBlocked = checkPreFlightGates();
  if (initialBlocked !== undefined) return initialBlocked;

  const preFlightBusyDeadline = Date.now() + TRANSIENT_ACTIVE_REQUEST_SETTLE_MS;
  let busy = await ports.getCoreBusyStatus();
  while (true) {
    const afterBusyCancel = checkCancelled();
    if (afterBusyCancel.cancelled) {
      return { ok: false, outcome: "blocked", blockedReason: afterBusyCancel.reason };
    }
    if (busy.status !== "busy" || !isOnlyTransientActiveRequest(busy.reasons)) {
      break;
    }
    const remainingMs = preFlightBusyDeadline - Date.now();
    if (remainingMs <= 0) break;
    await sleepAbortable(Math.min(TRANSIENT_ACTIVE_REQUEST_POLL_MS, remainingMs), ports.signal);
    const afterWaitCancel = checkCancelled();
    if (afterWaitCancel.cancelled) {
      return { ok: false, outcome: "blocked", blockedReason: afterWaitCancel.reason };
    }
    const gateDuringWait = checkPreFlightGates();
    if (gateDuringWait !== undefined) return gateDuringWait;
    busy = await ports.getCoreBusyStatus();
  }
  if (busy.status === "busy") {
    return {
      ok: false,
      outcome: "blocked",
      blockedKind: isOnlyTransientActiveRequest(busy.reasons) ? "active-request" : "safety-gate",
      blockedReason: formatStandaloneCoreBusyReason(busy.reasons)
    };
  }
  if (busy.status === "unsupported") {
    return { ok: false, outcome: "blocked", fallbackToRestart: true };
  }
  if (busy.status === "error") {
    ports.logDiagnostic("runtime-inplace-refresh-busy-probe-error", { reason: busy.reason });
    return {
      ok: false,
      outcome: "blocked",
      blockedKind: "probe-error",
      blockedReason: "无法确认本地任务状态，请稍后重试或手动重启应用"
    };
  }

  await ports.waitForManagerIdle();
  const afterIdleCancel = checkCancelled();
  if (afterIdleCancel.cancelled) {
    return { ok: false, outcome: "blocked", blockedReason: afterIdleCancel.reason };
  }

  const stagedReleaseId = await ports.stagedCandidateReleaseId();
  const afterStagedCancel = checkCancelled();
  if (afterStagedCancel.cancelled) {
    return { ok: false, outcome: "blocked", blockedReason: afterStagedCancel.reason };
  }
  if (stagedReleaseId === undefined || stagedReleaseId === ports.currentActiveReleaseId()) {
    return { ok: true, outcome: "already-active" };
  }

  try {
    await ports.prepareConversationWindowsToClose();
  } catch (error) {
    if (error instanceof ConversationDraftSaveError) {
      return { ok: false, outcome: "blocked", blockedReason: "请先保存当前草稿后再刷新" };
    }
    throw error;
  }

  const finalPreStopBlocked = checkPreFlightGates();
  if (finalPreStopBlocked !== undefined) return finalPreStopBlocked;

  const snapshot = ports.captureSnapshot();
  ports.logDiagnostic("runtime-inplace-refresh-start", {
    previousReleaseId: snapshot.previousReleaseId,
    stagedReleaseId,
    previousPort: snapshot.previousPort
  });

  ports.beginStopPhase();
  let rendererGuardAttempted = false;
  let guardLeaseToken: string | undefined;
  let navigatedToNewDocument = false;
  const earlyAbort = (
    blockedReason: string,
    isDestructiveCancel = false,
    blockedKind?: RuntimeUpdateInPlaceRefreshBlockedKind
  ): RuntimeUpdateInPlaceRefreshResult => {
    if (!isDestructiveCancel && !ports.isCoreRunning()) {
      return {
        ok: false,
        outcome: "recovery-failed",
        detail: "本地核心服务在刷新准备期间异常退出，正在恢复或请重试。"
      };
    }
    return {
      ok: false,
      outcome: "blocked",
      ...(blockedKind === undefined ? {} : { blockedKind }),
      blockedReason
    };
  };
  try {
    // Re-check account/UI gates after latching runtimeRefreshActive=true so no
    // concurrent account transition or window opened in the preceding tick.
    const postLatchBlocked = checkPreFlightGates();
    if (postLatchBlocked !== undefined) {
      return postLatchBlocked.ok === false && postLatchBlocked.outcome !== "rolled-back" && postLatchBlocked.outcome !== "recovery-failed" && postLatchBlocked.fallbackToRestart !== true
        ? earlyAbort(postLatchBlocked.blockedReason ?? "当前暂无法刷新，请稍后重试")
        : postLatchBlocked;
    }

    // Acquire renderer-side refresh guard BEFORE stopping DSH or Core to freeze
    // new local microphone recordings and verify IndexedDB journal state.
    rendererGuardAttempted = true;
    const guard = await ports.acquireRendererRefreshGuard();
    guardLeaseToken = guard.leaseToken;
    if (!guard.ok) {
      return earlyAbort(formatRendererRefreshGuardReason(guard.reason), false, "safety-gate");
    }

    const afterGuardCancel = checkCancelled();
    if (afterGuardCancel.cancelled) {
      return earlyAbort(afterGuardCancel.reason, afterGuardCancel.destructive);
    }

    try {
      await ports.stopDshEngineStrict();
    } catch (error) {
      ports.logDiagnostic("runtime-inplace-refresh-dsh-stop-failed", {
        error: error instanceof Error ? error.message : String(error)
      });
      return earlyAbort("本地引擎尚未完全停止，暂无法刷新，请稍后重试");
    }

    const checkPostDshStopGates = (): RuntimeUpdateInPlaceRefreshResult | undefined => {
      const cancelNow = checkCancelled();
      if (cancelNow.cancelled) {
        if (!cancelNow.destructive && ports.isCoreRunning()) {
          ports.restoreDshIdleAfterAbortedStop();
        }
        return earlyAbort(cancelNow.reason, cancelNow.destructive);
      }
      if (!ports.isCoreRunning()) {
        return earlyAbort("本地核心服务异常退出");
      }
      // Verify the renderer guard lease still belongs to the exact document that
      // acquired it (rejecting any unexpected reload during DSH shutdown, P1-3).
      if (guardLeaseToken !== undefined && ports.isRendererRefreshGuardValid?.(guardLeaseToken) === false) {
        ports.restoreDshIdleAfterAbortedStop();
        return earlyAbort("页面在刷新准备期间已重新加载，请重试刷新");
      }
      // Re-check account/window/page guards before stopping Core so any activity
      // that snuck in during DSH shutdown aborts cleanly while Core is still alive.
      if (ports.isAccountScopeTransitionActive?.() === true) {
        ports.restoreDshIdleAfterAbortedStop();
        return earlyAbort("正在切换账号环境，请完成后再刷新");
      }
      if (ports.hasOpenLongArticleWindows()) {
        ports.restoreDshIdleAfterAbortedStop();
        return earlyAbort("请先保存并关闭长文窗口后再刷新");
      }
      if (ports.hasOpenConversationWindows()) {
        ports.restoreDshIdleAfterAbortedStop();
        return earlyAbort("请先关闭独立会话窗口后再刷新");
      }
      if (ports.hasOpenMiniAppWindows?.()) {
        ports.restoreDshIdleAfterAbortedStop();
        return earlyAbort("请先关闭小程序窗口后再刷新");
      }
      if (ports.isCallWindowVisible()) {
        ports.restoreDshIdleAfterAbortedStop();
        return earlyAbort("请先结束当前通话后再刷新");
      }
      const pageBlockedAfterDsh = checkPageStateGate(ports.getPageState());
      if (pageBlockedAfterDsh !== undefined) {
        ports.restoreDshIdleAfterAbortedStop();
        return earlyAbort(pageBlockedAfterDsh);
      }
      return undefined;
    };

    const postDshBlocked = checkPostDshStopGates();
    if (postDshBlocked !== undefined) return postDshBlocked;

    const coreStopSettleDeadline = Date.now() + TRANSIENT_ACTIVE_REQUEST_SETTLE_MS;
    while (true) {
      try {
        await ports.stopStandaloneCoreStrict({ onlyIfIdle: true });
        break;
      } catch (error) {
        if (error instanceof StandaloneCoreBusyError) {
          const remainingMs = coreStopSettleDeadline - Date.now();
          if (isOnlyTransientActiveRequest(error.reasons) && remainingMs > 0) {
            await sleepAbortable(Math.min(TRANSIENT_ACTIVE_REQUEST_POLL_MS, remainingMs), ports.signal);
            const retryBlocked = checkPostDshStopGates();
            if (retryBlocked !== undefined) return retryBlocked;
            continue;
          }
          if (ports.isCoreRunning()) {
            ports.restoreDshIdleAfterAbortedStop();
          }
          return earlyAbort(
            formatStandaloneCoreBusyReason(error.reasons),
            false,
            isOnlyTransientActiveRequest(error.reasons) ? "active-request" : "safety-gate"
          );
        }
        ports.logDiagnostic("runtime-inplace-refresh-core-stop-failed", {
          error: error instanceof Error ? error.message : String(error)
        });
        if (ports.isCoreRunning()) {
          ports.restoreDshIdleAfterAbortedStop();
        }
        return earlyAbort("本地核心服务尚未完全停止，暂无法刷新，请稍后重试或重启应用", false, "probe-error");
      }
    }

    let preparedCandidateReleaseId: string | undefined;
    let candidateConverged = false;
    let convergenceFailed = false;
    let fallbackRelease: TRelease | undefined;

    const convergePreparedCandidate = async (
      error: unknown,
      overrideCode?: string
    ): Promise<boolean> => {
      const targetId = preparedCandidateReleaseId;
      if (targetId === undefined) return false;
      if (ports.hasUnexitedCoreProcess?.() === true) {
        // Refuse to prune/mutate candidate artifacts while the candidate Core PID has not exited (R2).
        convergenceFailed = true;
        ports.logDiagnostic("runtime-inplace-refresh-converge-blocked-unexited-core", {
          targetReleaseId: targetId
        });
        return false;
      }
      try {
        const activeCandidate = await ports.activeCandidateReleaseId();
        if (activeCandidate !== targetId) {
          preparedCandidateReleaseId = undefined;
          if (ports.currentActiveReleaseId() !== targetId) {
            candidateConverged = true;
            // Re-resolve the verified active baseline from disk so fallback recovery
            // never falls back to a superseded release pruned by an inner rollback (P1-2).
            if (fallbackRelease === undefined && ports.resolveActiveFallbackRelease !== undefined) {
              fallbackRelease = await ports.resolveActiveFallbackRelease();
            }
          }
          return candidateConverged;
        }
        const reason = error instanceof Error ? error.message : String(error);
        if (overrideCode !== undefined || isDeterministicRuntimeArtifactError(error)) {
          fallbackRelease = await ports.quarantineCandidate(targetId, {
            code: overrideCode ?? runtimeArtifactFailureCode(error),
            reason
          });
        } else {
          fallbackRelease = await ports.rollbackCandidate(targetId, {
            phase: error instanceof RuntimePluginReadinessError ? "plugin-health" : "harness-start",
            scope: error instanceof RuntimePluginReadinessError ? "artifact" : "unknown",
            code: error instanceof RuntimePluginReadinessError ? error.code : "INPLACE_REFRESH_FAILED",
            reason
          });
        }
        preparedCandidateReleaseId = undefined;
        candidateConverged = true;
        return true;
      } catch (convergeError) {
        convergenceFailed = true;
        ports.logDiagnostic("runtime-inplace-refresh-converge-failed", {
          targetReleaseId: targetId,
          error: convergeError instanceof Error ? convergeError.message : String(convergeError)
        });
        return false;
      }
    };

    const isGuardLeaseLost = (): boolean => (
      guardLeaseToken !== undefined && ports.isRendererRefreshGuardValid?.(guardLeaseToken) === false
    );

    const restoreFallbackIfNeeded = async (): Promise<boolean> => {
      const cancel = checkCancelled();
      if (cancel.cancelled && cancel.destructive) return false;
      if (ports.hasUnexitedCoreProcess?.() === true) {
        await ports.renderFailure(new Error("旧核心服务进程尚未退出，暂无法恢复运行环境，请重启应用。"));
        return false;
      }
      if (ports.isCoreRunning()) return true;
      if (fallbackRelease === undefined && snapshot.previousRuntime === null) {
        return false;
      }
      try {
        await ports.restoreFallbackRuntime(snapshot, fallbackRelease);
        const postCancel = checkCancelled();
        if (postCancel.cancelled && postCancel.destructive) {
          return false;
        }
        if (!ports.isCoreRunning()) {
          await ports.renderFailure(new Error("旧版本核心服务恢复后未保持运行"));
          return false;
        }
        return true;
      } catch (recoveryError) {
        const postCancel = checkCancelled();
        if (recoveryError instanceof InPlaceRefreshCancelledError || (postCancel.cancelled && postCancel.destructive)) {
          return false;
        }
        await ports.renderFailure(recoveryError);
        return false;
      }
    };

    const abortAfterUnexpectedNavigation = async (): Promise<RuntimeUpdateInPlaceRefreshResult> => {
      await convergePreparedCandidate(new InPlaceRefreshCancelledError("document-navigated"));
      const cancel = checkCancelled();
      if (cancel.cancelled && cancel.destructive) {
        return { ok: false, outcome: "blocked", blockedReason: cancel.reason };
      }
      const restored = await restoreFallbackIfNeeded();
      const postCancel = checkCancelled();
      if (postCancel.cancelled && postCancel.destructive) {
        return { ok: false, outcome: "blocked", blockedReason: postCancel.reason };
      }
      if (convergenceFailed || !restored || !ports.isCoreRunning()) {
        return { ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL };
      }
      navigatedToNewDocument = true;
      return {
        ok: false,
        outcome: "blocked",
        blockedReason: "页面在刷新准备期间已重新加载，已取消本次刷新，请重试"
      };
    };

    try {
      const afterCoreStopCancel = checkCancelled();
      if (afterCoreStopCancel.cancelled) {
        const restored = await restoreFallbackIfNeeded();
        const postCancel = checkCancelled();
        if (postCancel.cancelled && postCancel.destructive) {
          return { ok: false, outcome: "blocked", blockedReason: postCancel.reason };
        }
        if (!afterCoreStopCancel.destructive && !restored) {
          return { ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL };
        }
        return { ok: false, outcome: "blocked", blockedReason: afterCoreStopCancel.reason };
      }
      if (isGuardLeaseLost()) {
        return await abortAfterUnexpectedNavigation();
      }

      await ports.recoverBeforePrepare();

      const afterRecoverCancel = checkCancelled();
      if (afterRecoverCancel.cancelled) {
        const restored = await restoreFallbackIfNeeded();
        const postCancel = checkCancelled();
        if (postCancel.cancelled && postCancel.destructive) {
          return { ok: false, outcome: "blocked", blockedReason: postCancel.reason };
        }
        if (!afterRecoverCancel.destructive && !restored) {
          return { ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL };
        }
        return { ok: false, outcome: "blocked", blockedReason: afterRecoverCancel.reason };
      }
      if (isGuardLeaseLost()) {
        return await abortAfterUnexpectedNavigation();
      }

      const release = await ports.prepareForLaunch();
      if (release.probation) {
        preparedCandidateReleaseId = release.releaseId;
      }

      const afterPrepareCancel = checkCancelled();
      if (afterPrepareCancel.cancelled) {
        await convergePreparedCandidate(new InPlaceRefreshCancelledError(afterPrepareCancel.reason));
        const restored = await restoreFallbackIfNeeded();
        const postCancel = checkCancelled();
        if (postCancel.cancelled && postCancel.destructive) {
          return { ok: false, outcome: "blocked", blockedReason: postCancel.reason };
        }
        if (!afterPrepareCancel.destructive && (convergenceFailed || !restored)) {
          return { ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL };
        }
        return { ok: false, outcome: "blocked", blockedReason: afterPrepareCancel.reason };
      }
      if (isGuardLeaseLost()) {
        return await abortAfterUnexpectedNavigation();
      }

      if (!ports.hasStandaloneCoreBundle(release)) {
        await convergePreparedCandidate(
          new Error("Candidate release is missing standalone core/shell entries for in-place refresh"),
          "STANDALONE_BUNDLE_MISSING"
        );
        const restored = await restoreFallbackIfNeeded();
        const postCancel = checkCancelled();
        if (postCancel.cancelled && postCancel.destructive) {
          return { ok: false, outcome: "blocked", blockedReason: postCancel.reason };
        }
        ports.logDiagnostic(restored && !convergenceFailed ? "runtime-inplace-refresh-rolled-back" : "runtime-inplace-refresh-recovery-failed", {
          targetReleaseId: release.releaseId,
          activeReleaseId: fallbackRelease?.releaseId ?? snapshot.previousReleaseId,
          reason: "STANDALONE_BUNDLE_MISSING",
          restored,
          convergenceFailed
        });
        if (convergenceFailed || !restored) {
          return {
            ok: false,
            outcome: "recovery-failed",
            detail: DEFAULT_RECOVERY_FAILED_DETAIL
          };
        }
        return {
          ok: false,
          outcome: "rolled-back",
          detail: "新版本缺少独立核心组件，已自动回退到当前版本。"
        };
      }

      const launched = await ports.configureAndLaunch(release, snapshot);

      const afterLaunchCancel = checkCancelled();
      if (afterLaunchCancel.cancelled) {
        await convergePreparedCandidate(new InPlaceRefreshCancelledError(afterLaunchCancel.reason));
        const restored = await restoreFallbackIfNeeded();
        const postCancel = checkCancelled();
        if (postCancel.cancelled && postCancel.destructive) {
          return { ok: false, outcome: "blocked", blockedReason: postCancel.reason };
        }
        if (!afterLaunchCancel.destructive && (convergenceFailed || !restored)) {
          return { ok: false, outcome: "recovery-failed", detail: DEFAULT_RECOVERY_FAILED_DETAIL };
        }
        return { ok: false, outcome: "blocked", blockedReason: afterLaunchCancel.reason };
      }

      if (!ports.isCoreRunning()) {
        throw new Error("Standalone core exited before in-place refresh completed");
      }

      const rolledBack = launched.releaseId !== release.releaseId;
      ports.logDiagnostic(rolledBack ? "runtime-inplace-refresh-rolled-back" : "runtime-inplace-refresh-complete", {
        targetReleaseId: release.releaseId,
        activeReleaseId: launched.releaseId,
        port: launched.port,
        reusedPort: snapshot.previousPort !== undefined && launched.port === snapshot.previousPort,
        harnessInstalled: launched.harnessInstalled
      });
      if (rolledBack) {
        navigatedToNewDocument = true;
        return {
          ok: false,
          outcome: "rolled-back",
          detail: DEFAULT_ROLLBACK_DETAIL
        };
      }
      navigatedToNewDocument = true;
      return { ok: true, outcome: "applied" };
    } catch (error) {
      const cancel = checkCancelled();
      await convergePreparedCandidate(error);
      if (cancel.cancelled && cancel.destructive) {
        ports.logDiagnostic("runtime-inplace-refresh-cancelled", {
          reason: cancel.reason,
          candidateConverged,
          convergenceFailed
        });
        return { ok: false, outcome: "blocked", blockedReason: cancel.reason };
      }
      const restored = await restoreFallbackIfNeeded();
      const postCancel = checkCancelled();
      if (postCancel.cancelled && postCancel.destructive) {
        ports.logDiagnostic("runtime-inplace-refresh-cancelled", {
          reason: postCancel.reason,
          candidateConverged,
          convergenceFailed
        });
        return { ok: false, outcome: "blocked", blockedReason: postCancel.reason };
      }
      ports.logDiagnostic("runtime-inplace-refresh-failed", {
        error: error instanceof Error ? error.stack ?? error.message : String(error),
        candidateConverged,
        convergenceFailed,
        restored
      });
      if (convergenceFailed || !restored || !ports.isCoreRunning()) {
        return {
          ok: false,
          outcome: "recovery-failed",
          detail: DEFAULT_RECOVERY_FAILED_DETAIL
        };
      }
      if (error instanceof InPlaceRefreshCancelledError) {
        navigatedToNewDocument = true;
        return {
          ok: false,
          outcome: "blocked",
          blockedReason: error.message
        };
      }
      if (candidateConverged) {
        return {
          ok: false,
          outcome: "rolled-back",
          detail: DEFAULT_ROLLBACK_DETAIL
        };
      }
      return {
        ok: false,
        outcome: "blocked",
        blockedReason: "刷新未完成，已保持当前版本，可稍后重试。"
      };
    }
  } finally {
    if (rendererGuardAttempted && !navigatedToNewDocument) {
      ports.releaseRendererRefreshGuard(guardLeaseToken);
    }
    ports.endRefreshPhase();
  }
}
