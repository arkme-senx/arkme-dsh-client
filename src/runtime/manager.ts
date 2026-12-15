// PARITY_SPEC: docs/feature-parity/on-demand-harness-install.md
import { withStagingCleanup } from "./cleanup-diagnostics.js";
import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { access, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isDeterministicRuntimeArtifactError,
  RuntimeArtifactValidationError,
  runtimeArtifactFailureCode,
  RuntimePluginReadinessError,
  runtimeFailureScope
} from "./errors.js";
import { RuntimeDownloadError, RuntimeNetworkWaitingError } from "./download.js";
import {
  compareElectronRuntimeCandidate,
  parseElectronRuntimeManifest,
  type ElectronRuntimeContext,
  type ElectronRuntimeManifest,
  type ElectronRuntimeRefreshPolicy
} from "./manifest.js";
import {
  beginRuntimeCandidate,
  completeRuntimeCandidate,
  completeSupersededRuntimeRelease,
  createEmptyRuntimeState,
  markRuntimeCandidateAttempted,
  parseRuntimeInstallState,
  quarantineRuntimeRelease,
  recordRuntimeLaunchFailure,
  rollbackRuntimeCandidate,
  supersedeDeferredRuntimeCandidate,
  type RuntimeFailurePhase,
  type RuntimeFailureScope,
  type RuntimeInstallState
} from "./state.js";
import type { RuntimeEnvironment } from "./service-config.js";
import {
  hasFullElectronRuntimeReceipt,
  hasPluginOnlyReceipt,
  PLUGIN_ONLY_DIRECTORY,
  validateInstalledElectronPlugin,
  validateInstalledElectronRuntime
} from "./installer.js";

export interface ResolvedElectronRuntime {
  releaseId: string;
  releasePath: string;
  manifest: ElectronRuntimeManifest;
  probation: boolean;
  harnessInstalled: boolean;
  dshBinPath: string;
  pluginPath: string;
  standalonePluginPath: string;
  packageManagerBinPath: string;
  packageManagerCliPath: string;
}

export interface RuntimeInstallProgress {
  kind: "runtime-installing";
  phase: "download" | "verify" | "install";
  harnessPercent: number;
  pluginPercent: number;
  scope?: "full" | "plugin-only" | "harness-only";
}

export interface RuntimeCandidateFailure {
  phase: RuntimeFailurePhase;
  scope: RuntimeFailureScope;
  code: string;
  reason: string;
}

export type ElectronRuntimeStageLatestResult = "current" | "stale" | "bad" | "deferred" | "staged" | "no-active";
export type ElectronRuntimeStageLatestIfStaleResult = ElectronRuntimeStageLatestResult | "throttled";

export class BadRuntimeReleaseBlockedError extends Error {
  readonly displayTitle = "当前运行环境无法使用";
  readonly suggestion = "重新加载只会下载当前环境的运行组件，不会删除项目、设置、市集插件或其他用户数据。";
  readonly technicalDetails: string;
  readonly showWorkspaceAction = false;
  readonly showReloadRuntimeAction = true;

  constructor(
    readonly releaseId: string,
    readonly environment: RuntimeEnvironment,
    reason: string
  ) {
    super("检测到当前运行组件校验失败，Arkme 无法继续启动。");
    this.name = "BadRuntimeReleaseBlockedError";
    this.technicalDetails = `${environment === "test" ? "测试" : "生产"}环境 · ${releaseId} · ${reason}`;
  }
}

interface RuntimeManagerDependencies {
  fetchManifest: (baseline?: ElectronRuntimeManifest) => Promise<ElectronRuntimeManifest>;
  installRelease: (
    manifest: ElectronRuntimeManifest,
    stagingPath: string,
    progress?: (state: RuntimeInstallProgress) => void,
    options?: { reuseHarnessFromReleasePath?: string }
  ) => Promise<void>;
  installPluginOnly?: (
    manifest: ElectronRuntimeManifest,
    stagingPath: string,
    progress?: (state: RuntimeInstallProgress) => void
  ) => Promise<void>;
  installHarnessIntoRelease?: (
    manifest: ElectronRuntimeManifest,
    releasePath: string,
    stagingPath: string,
    progress?: (state: RuntimeInstallProgress) => void,
    signal?: AbortSignal
  ) => Promise<void>;
  now?: () => Date;
  validateRelease?: (manifest: ElectronRuntimeManifest, releasePath: string) => Promise<void>;
  validatePluginOnly?: (manifest: ElectronRuntimeManifest, releasePath: string) => Promise<void>;
}

const DEFAULT_TRANSIENT_FAILURE_BACKOFF_MS: readonly number[] = Object.freeze([30_000, 120_000, 300_000]);

export function isRetryableRuntimeStageError(error: unknown): boolean {
  if (error instanceof RuntimeNetworkWaitingError) return true;
  if (error instanceof RuntimeDownloadError) return !error.permanent;
  if (
    error instanceof BadRuntimeReleaseBlockedError
    || error instanceof RuntimeArtifactValidationError
    || error instanceof RuntimePluginReadinessError
    || error instanceof SyntaxError
  ) {
    return false;
  }
  if (error instanceof Error && error.name === "AbortError") return false;
  if (error instanceof Error && "code" in error) {
    const code = String((error as NodeJS.ErrnoException).code ?? "");
    if (["EACCES", "EPERM", "ENOSPC", "EROFS", "EISDIR", "ENOTDIR", "ENOENT"].includes(code)) {
      return false;
    }
  }
  return error instanceof Error;
}

interface RuntimeManagerOptions extends RuntimeManagerDependencies {
  root: string;
  environment: RuntimeEnvironment;
  manifestContext: ElectronRuntimeContext;
  cacheEpoch?: number;
  preferPluginOnlyInstall?: boolean;
  initialBaseline?: ElectronRuntimeManifest;
  readInitialBaseline?: () => Promise<ElectronRuntimeManifest | undefined>;
  profileRecoveryKey?: () => Promise<string>;
  /**
   * Returns true if this userData profile has previously committed a Harness
   * runtime data container (e.g. `committed-containers.json`), allowing
   * auto-recovery for existing Harness users whose `state.json` lost
   * `harnessProvisioned` after clicking "重置环境" in v3.0.42.
   */
  hasHistoricalHarnessCommitment?: () => Promise<boolean>;
  transientFailureBackoffMs?: readonly number[];
  onRefreshPolicyObserved?: (policy: ElectronRuntimeRefreshPolicy | undefined) => void;
}

const RELEASE_ENVIRONMENT_RECEIPT = "runtime-environment.json";

export class ElectronRuntimeManager {
  private readonly statePath: string;
  private readonly releasesPath: string;
  private readonly stagingPath: string;
  private readonly downloadsPath: string;
  private readonly acquisitionPath: string;
  private readonly now: () => Date;
  private readonly validateRelease: (manifest: ElectronRuntimeManifest, releasePath: string) => Promise<void>;
  private readonly validatePluginOnly: (manifest: ElectronRuntimeManifest, releasePath: string) => Promise<void>;
  private readonly legacyUnmarkedReleaseIds = new Set<string>();
  private discardExistingRuntime = false;
  private stateNeedsPersistence = false;
  private resetInFlight: Promise<ResolvedElectronRuntime> | undefined;
  private prepareForLaunchInFlight: Promise<ResolvedElectronRuntime> | undefined;
  private stageLatestInFlight: Promise<ElectronRuntimeStageLatestResult> | undefined;
  private installHarnessInFlight: { releaseId: string; task: Promise<ResolvedElectronRuntime> } | undefined;
  private stateCommitTail: Promise<void> = Promise.resolve();
  private lastManifestCheckStartedAtMillis?: number;
  private nextTransientFailureRetryAtMillis: number | undefined;
  private lastTransientFailureAtMillis: number | undefined;
  private consecutiveTransientFailures = 0;
  private observedRefreshPolicy: ElectronRuntimeRefreshPolicy | undefined;

  getObservedRefreshPolicy(): ElectronRuntimeRefreshPolicy | undefined {
    return this.observedRefreshPolicy;
  }

  nextTransientRetryDelayMs(): number | undefined {
    if (this.nextTransientFailureRetryAtMillis === undefined) return undefined;
    return Math.max(0, this.nextTransientFailureRetryAtMillis - this.now().getTime());
  }

  constructor(private readonly options: RuntimeManagerOptions) {
    this.statePath = path.join(options.root, "state.json");
    this.releasesPath = path.join(options.root, "releases");
    this.stagingPath = path.join(options.root, "staging");
    this.downloadsPath = path.join(options.root, "downloads");
    this.acquisitionPath = path.join(options.root, "acquisition.json");
    this.now = options.now ?? (() => new Date());
    this.validateRelease = options.validateRelease ?? validateInstalledElectronRuntime;
    this.validatePluginOnly = options.validatePluginOnly ?? validateInstalledElectronPlugin;
  }

  prepareForLaunch(
    progress?: (state: RuntimeInstallProgress) => void,
    options: { manualRetry?: boolean } = {}
  ): Promise<ResolvedElectronRuntime> {
    if (this.resetInFlight !== undefined) return this.resetInFlight;
    if (this.prepareForLaunchInFlight !== undefined) return this.prepareForLaunchInFlight;
    const task = this.performPrepareForLaunch(progress, options.manualRetry === true);
    this.prepareForLaunchInFlight = task;
    const clear = () => {
      if (this.prepareForLaunchInFlight === task) this.prepareForLaunchInFlight = undefined;
    };
    void task.then(clear, clear);
    return task;
  }

  private async performPrepareForLaunch(
    progress?: (state: RuntimeInstallProgress) => void,
    manualRetry = false
  ): Promise<ResolvedElectronRuntime> {
    const canCleanStaging = this.stageLatestInFlight === undefined
      && this.installHarnessInFlight === undefined
      && this.resetInFlight === undefined;
    await this.ensureDirectories({ cleanStaging: canCleanStaging });
    const state = await this.readState();
    await this.persistMigratedStateIfNeeded(state);
    if (state.candidateReleaseId !== undefined) {
      const candidateId = state.candidateReleaseId;
      if (state.candidateAttemptedAt !== undefined) {
        try {
          const candidate = await this.resolveRelease(candidateId, state.activeReleaseId === undefined);
          if (state.activeReleaseId === undefined) {
            // A fresh epoch has no verified fallback. Give a fully local candidate
            // one trial per explicit bootstrap after the data transaction recovered.
            await this.runStateCommit(async () => {
              if (candidate.harnessInstalled) state.harnessProvisioned = true;
              await this.markProfileCandidateAttempted(state);
              await this.writeState(state);
            });
            return await this.ensureProvisionedHarness(state, candidate, progress);
          }
          await this.runStateCommit(async () => {
            rollbackRuntimeCandidate(state, {
              phase: "harness-start",
              scope: "unknown",
              code: "CANDIDATE_START_INTERRUPTED",
              reason: "The previous candidate launch ended before validation completed",
              occurredAt: this.now().toISOString()
            });
            await this.writeState(state);
          });
        } catch (error) {
          const quarantined = await this.handleCandidateValidationFailure(state, candidateId, error);
          if (!quarantined && state.activeReleaseId === undefined) throw error;
        }
      } else {
        try {
          const candidate = await this.resolveRelease(candidateId, true);
          await this.runStateCommit(async () => {
            if (candidate.harnessInstalled) state.harnessProvisioned = true;
            delete state.candidateStandaloneVerified;
            await this.markProfileCandidateAttempted(state);
            await this.writeState(state);
          });
          return await this.ensureProvisionedHarness(state, candidate, progress);
        } catch (error) {
          const quarantined = await this.handleCandidateValidationFailure(state, candidateId, error);
          if (!quarantined && state.activeReleaseId === undefined) throw error;
        }
      }
    }
    const active = await this.resolveActiveReleaseOrRecover(state);
    if (active !== undefined) {
      if (active.harnessInstalled && state.harnessProvisioned !== true) {
        await this.runStateCommit(async () => {
          const latest = await this.readState();
          latest.harnessProvisioned = true;
          state.harnessProvisioned = true;
          await this.writeState(latest);
        });
      }
      return await this.ensureProvisionedHarness(state, active, progress);
    }

    const acquisition = await this.readAcquisition();
    const failedAcquisition = acquisition === undefined ? undefined : state.deferredReleases.find(item =>
      item.releaseId === acquisition.releaseId
      && !["install", "download", "verify", "manifest"].includes(item.phase)
    );
    let manifest: ElectronRuntimeManifest;
    if (manualRetry && acquisition !== undefined && failedAcquisition !== undefined) {
      // A failed trial must not pin explicit recovery to an obsolete pair forever.
      // Fetch before replacing acquisition; failures leave all local bytes intact.
      manifest = await this.fetchLatestManifest(acquisition);
      if (compareElectronRuntimeCandidate(acquisition, manifest) === "stale") {
        throw new RuntimeArtifactValidationError("RECOVERY_BASELINE_CODE_REGRESSION",
          "Runtime component Code cannot decrease from the failed acquisition baseline", "manifest");
      }
    } else if (acquisition !== undefined
      && !state.badReleases.some(item => item.releaseId === acquisition.releaseId)) {
      manifest = acquisition;
    } else {
      const baseline = this.options.readInitialBaseline === undefined
        ? this.options.initialBaseline : await this.options.readInitialBaseline();
      manifest = await this.fetchLatestManifest(baseline);
      if (baseline !== undefined && compareElectronRuntimeCandidate(baseline, manifest) === "stale") {
        throw new RuntimeArtifactValidationError("INITIAL_BASELINE_CODE_REGRESSION",
          "Runtime component Code cannot decrease from the previous cache baseline", "manifest");
      }
    }
    const manifestToUse = manifest;
    if (manifestToUse.refreshPolicy !== undefined) {
      this.recordObservedRefreshPolicy(manifestToUse.refreshPolicy);
    }
    const incompatible = state.deferredReleases.find(item => item.releaseId === manifest.releaseId
      && (item.code === "PLUGIN_DESKTOP_READINESS_UNSUPPORTED"
        // Recognize failures persisted by Code 7 before the dedicated error code.
        || item.reason === "Required plugin does not support desktop Harness readiness v1"));
    if (incompatible !== undefined) throw new RuntimePluginReadinessError();
    const bad = state.badReleases.find(item => item.releaseId === manifest.releaseId);
    if (bad !== undefined) {
      throw new BadRuntimeReleaseBlockedError(manifest.releaseId, this.options.environment, bad.reason);
    }
    const installMode = this.shouldInstallPluginOnly(state) ? "plugin-only" : "full";
    try {
      await this.install(manifest, progress, installMode);
    } catch (error) {
      if (isDeterministicRuntimeArtifactError(error)) {
        this.quarantineStateRelease(state, manifest.releaseId, error);
        await this.writeState(state);
        await rm(path.join(this.releasesPath, manifest.releaseId), { recursive: true, force: true }).catch(() => undefined);
        throw this.badReleaseError(manifest.releaseId, errorMessage(error));
      }
      recordRuntimeLaunchFailure(state, manifest.releaseId, {
        phase: "install",
        scope: runtimeFailureScope(error),
        code: systemErrorCode(error) ?? "RUNTIME_INSTALL_FAILED",
        reason: errorMessage(error),
        occurredAt: this.now().toISOString()
      });
      await this.writeState(state);
      throw error;
    }
    await this.runStateCommit(async () => {
      if (installMode === "full") state.harnessProvisioned = true;
      beginRuntimeCandidate(state, manifest.releaseId);
      await this.markProfileCandidateAttempted(state);
      await this.writeState(state);
    });
    try {
      return await this.resolveRelease(manifest.releaseId, true);
    } catch (error) {
      const quarantined = await this.handleCandidateValidationFailure(state, manifest.releaseId, error);
      if (quarantined) throw this.badReleaseError(manifest.releaseId, errorMessage(error));
      throw error;
    }
  }

  stageLatest(
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<ElectronRuntimeStageLatestResult> {
    if (this.resetInFlight !== undefined || this.installHarnessInFlight !== undefined) {
      return Promise.resolve("deferred");
    }
    if (this.stageLatestInFlight !== undefined) return this.stageLatestInFlight;
    const task = this.performStageLatest(progress).then(
      result => {
        this.nextTransientFailureRetryAtMillis = undefined;
        this.lastTransientFailureAtMillis = undefined;
        this.consecutiveTransientFailures = 0;
        return result;
      },
      error => {
        if (isRetryableRuntimeStageError(error)) {
          const backoffs = this.options.transientFailureBackoffMs ?? DEFAULT_TRANSIENT_FAILURE_BACKOFF_MS;
          const delayMs = backoffs[Math.min(this.consecutiveTransientFailures, backoffs.length - 1)] ?? 300_000;
          this.consecutiveTransientFailures += 1;
          const failedAtMillis = this.now().getTime();
          this.lastTransientFailureAtMillis = failedAtMillis;
          this.nextTransientFailureRetryAtMillis = failedAtMillis + delayMs;
        }
        throw error;
      }
    );
    this.stageLatestInFlight = task;
    const clear = () => {
      if (this.stageLatestInFlight === task) this.stageLatestInFlight = undefined;
    };
    void task.then(clear, clear);
    return task;
  }

  stageLatestIfStale(
    minimumIntervalMs: number,
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<ElectronRuntimeStageLatestIfStaleResult> {
    if (this.prepareForLaunchInFlight !== undefined) {
      return this.prepareForLaunchInFlight.then(
        () => "throttled" as const,
        () => "throttled" as const
      );
    }
    if (this.resetInFlight !== undefined || this.installHarnessInFlight !== undefined) {
      return Promise.resolve("deferred");
    }
    if (this.stageLatestInFlight !== undefined) return this.stageLatestInFlight;
    const nowMillis = this.now().getTime();
    if (this.nextTransientFailureRetryAtMillis !== undefined) {
      const clockMovedBackward = this.lastTransientFailureAtMillis !== undefined
        && nowMillis < this.lastTransientFailureAtMillis;
      if (!clockMovedBackward && nowMillis < this.nextTransientFailureRetryAtMillis) {
        return Promise.resolve("throttled");
      }
    } else if (this.lastManifestCheckStartedAtMillis !== undefined) {
      const elapsedMillis = nowMillis - this.lastManifestCheckStartedAtMillis;
      if (elapsedMillis >= 0 && elapsedMillis < minimumIntervalMs) {
        return Promise.resolve("throttled");
      }
    }
    const previousCheckStartedAtMillis = this.lastManifestCheckStartedAtMillis;
    return this.stageLatest(progress).catch(error => {
      if (isRetryableRuntimeStageError(error)) {
        if (
          minimumIntervalMs > 0
          && this.lastTransientFailureAtMillis !== undefined
          && this.nextTransientFailureRetryAtMillis !== undefined
          && this.nextTransientFailureRetryAtMillis - this.lastTransientFailureAtMillis > minimumIntervalMs
        ) {
          this.nextTransientFailureRetryAtMillis = this.lastTransientFailureAtMillis + minimumIntervalMs;
        }
      } else {
        this.nextTransientFailureRetryAtMillis = undefined;
        this.lastTransientFailureAtMillis = undefined;
        this.consecutiveTransientFailures = 0;
        // Failed local preparation must still be throttled. Successful skips,
        // however, are not requests and must not postpone the next real check.
        if (this.lastManifestCheckStartedAtMillis === previousCheckStartedAtMillis) {
          this.lastManifestCheckStartedAtMillis = nowMillis;
        }
      }
      throw error;
    });
  }

  private async performStageLatest(
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<ElectronRuntimeStageLatestResult> {
    await this.ensureDirectories();
    const state = await this.readState();
    await this.persistMigratedStateIfNeeded(state);
    if (state.activeReleaseId === undefined) return "no-active";
    // Launch preparation ends before Harness/plugin health validation. Until
    // that trial settles, background checks must not validate or mutate it.
    if (state.candidateAttemptedAt !== undefined) return "staged";
    let baseline = await this.resolveRelease(state.activeReleaseId, false);
    if (baseline.harnessInstalled && state.harnessProvisioned !== true) {
      await this.runStateCommit(async () => {
        const latest = await this.readState();
        latest.harnessProvisioned = true;
        state.harnessProvisioned = true;
        await this.writeState(latest);
      });
    }
    if (state.candidateReleaseId !== undefined) {
      try {
        baseline = await this.resolveRelease(state.candidateReleaseId, true);
      } catch (error) {
        const candidateId = state.candidateReleaseId;
        await this.handleCandidateValidationFailure(state, candidateId, error);
      }
    }
    const candidate = await this.fetchLatestManifest(baseline.manifest);
    this.recordObservedRefreshPolicy(candidate.refreshPolicy);
    const decision = compareElectronRuntimeCandidate(baseline.manifest, candidate);
    if (decision === "current" && state.candidateReleaseId === candidate.releaseId) return "staged";
    if (decision !== "newer") return decision;
    if (state.badReleases.some(item => item.releaseId === candidate.releaseId)) return "bad";
    const deferred = state.deferredReleases.find(item => item.releaseId === candidate.releaseId);
    let recoveryKey: string | undefined;
    if (deferred !== undefined) {
      // Retry only the known core/Profile failure after an effective policy or
      // Profile change. Artifact/readiness/disk failures retain their own rules.
      const coreFailure = deferred.phase === "unknown" && deferred.scope === "unknown"
        && /ARKME_CORE_DEPENDENCY_CONFLICT|disabling profile plugin row "(?:llm|settings)": Plugin @deepseek-ai\/dsh-(?:llm|settings)@[^\n]*incompatible/.test(deferred.reason);
      if ((!coreFailure && !(deferred.scope === "profile" && deferred.code === "PROFILE_EXTENSION_START_FAILED"))
        || this.options.profileRecoveryKey === undefined) return "deferred";
      recoveryKey = await this.options.profileRecoveryKey();
      if (!/^[a-f0-9]{64}$/.test(recoveryKey)) throw new Error("Invalid Profile recovery key");
      if (state.profileRecoveryAttempts?.some(item => item.releaseId === candidate.releaseId && item.key === recoveryKey)) return "deferred";
    }
    // Preserve an unlaunched candidate even if the feed has advanced. Only a
    // candidate that already passed Standalone Core validation under
    // `dshLazyMode` (awaiting a deferred Harness trial) may be superseded so
    // non-DSH users can continue receiving newer plugin updates while keeping
    // `activeReleaseId` as the verified full-Harness rollback baseline.
    const canSupersedeDeferredCandidate = state.candidateReleaseId !== undefined
      && state.candidateStandaloneVerified === true
      && state.candidateAttemptedAt === undefined;
    if (state.candidateReleaseId !== undefined && !canSupersedeDeferredCandidate) return "staged";
    const freshBeforeInstall = await this.readState();
    const expectedCandidateStillEligible = canSupersedeDeferredCandidate
      ? freshBeforeInstall.candidateReleaseId === state.candidateReleaseId
        && freshBeforeInstall.candidateStandaloneVerified === true
        && freshBeforeInstall.candidateAttemptedAt === undefined
      : freshBeforeInstall.candidateReleaseId === undefined;
    if (!expectedCandidateStillEligible || freshBeforeInstall.activeReleaseId !== state.activeReleaseId) {
      return "staged";
    }
    const installMode = this.shouldInstallPluginOnly(freshBeforeInstall, baseline) ? "plugin-only" : "full";
    const reuseHarnessFromReleasePath = installMode === "full"
      && baseline.harnessInstalled
      && baseline.manifest.artifacts.harness.sha256 === candidate.artifacts.harness.sha256
      ? baseline.releasePath
      : undefined;
    await this.install(
      candidate,
      progress,
      installMode,
      reuseHarnessFromReleasePath === undefined ? undefined : { reuseHarnessFromReleasePath }
    );
    return await this.runStateCommit(async () => {
      const latestState = await this.readState();
      const canCommitCandidate = canSupersedeDeferredCandidate
        ? latestState.candidateReleaseId === state.candidateReleaseId
          && latestState.candidateStandaloneVerified === true
          && latestState.candidateAttemptedAt === undefined
        : latestState.candidateReleaseId === undefined;
      if (latestState.activeReleaseId !== state.activeReleaseId || !canCommitCandidate) {
        await this.cleanupUnreferencedCandidate(latestState, candidate.releaseId);
        return "staged";
      }
      if (latestState.harnessProvisioned === true && installMode === "plugin-only") {
        // Harness was provisioned concurrently while staging a plugin-only update.
        // Preserve the monotonic harnessProvisioned flag and defer so the next
        // check stages a full release containing Harness.
        await this.cleanupUnreferencedCandidate(latestState, candidate.releaseId);
        return "deferred";
      }
      if (canSupersedeDeferredCandidate) {
        supersedeDeferredRuntimeCandidate(latestState, candidate.releaseId);
      } else {
        beginRuntimeCandidate(latestState, candidate.releaseId);
      }
      await this.writeState(latestState);
      return "staged";
    });
  }

  ensureHarnessInstalled(
    releaseId: string,
    progress?: (state: RuntimeInstallProgress) => void,
    signal?: AbortSignal
  ): Promise<ResolvedElectronRuntime> {
    if (this.resetInFlight !== undefined) {
      return Promise.reject(new Error("Cannot install Harness while runtime reset is in progress"));
    }
    if (this.installHarnessInFlight?.releaseId === releaseId) {
      return this.installHarnessInFlight.task;
    }
    const task = this.performEnsureHarnessInstalled(releaseId, progress, signal);
    const entry = { releaseId, task };
    this.installHarnessInFlight = entry;
    const clear = () => {
      if (this.installHarnessInFlight === entry) this.installHarnessInFlight = undefined;
    };
    void task.then(clear, clear);
    return task;
  }

  private async performEnsureHarnessInstalled(
    releaseId: string,
    progress?: (state: RuntimeInstallProgress) => void,
    signal?: AbortSignal
  ): Promise<ResolvedElectronRuntime> {
    await this.ensureDirectories();
    const initialState = await this.readState();
    const isCandidate = initialState.candidateReleaseId === releaseId;
    const current = await this.resolveRelease(releaseId, isCandidate);
    if (current.harnessInstalled) {
      if (initialState.harnessProvisioned !== true) {
        await this.runStateCommit(async () => {
          const latest = await this.readState();
          latest.harnessProvisioned = true;
          await this.writeState(latest);
        });
      }
      return current;
    }
    if (this.options.installHarnessIntoRelease === undefined) {
      throw new Error("On-demand Harness installation is not configured");
    }
    signal?.throwIfAborted();
    const stagingPath = path.join(this.stagingPath, `${releaseId}-harness-${randomUUID()}`);
    await rm(stagingPath, { recursive: true, force: true });
    await mkdir(stagingPath, { recursive: true });
    await withStagingCleanup(async () => {
      await this.options.installHarnessIntoRelease!(
        current.manifest,
        current.releasePath,
        stagingPath,
        progress,
        signal
      );
    }, () => rm(stagingPath, { recursive: true, force: true }));
    return await this.runStateCommit(async () => {
      const latestState = await this.readState();
      const updated = await this.resolveRelease(releaseId, latestState.candidateReleaseId === releaseId);
      if (!updated.harnessInstalled) {
        throw new RuntimeArtifactValidationError(
          "HARNESS_INSTALL_INCOMPLETE",
          `DeepSeek Harness installation did not complete for ${releaseId}`,
          "verify"
        );
      }
      latestState.harnessProvisioned = true;
      if (latestState.candidateReleaseId !== undefined && latestState.candidateReleaseId !== releaseId) {
        const stagedHasHarness = await this.resolveRelease(latestState.candidateReleaseId, true)
          .then(staged => staged.harnessInstalled, () => false);
        if (!stagedHasHarness) {
          const staleCandidateId = latestState.candidateReleaseId;
          delete latestState.candidateReleaseId;
          delete latestState.candidateAttemptedAt;
          delete latestState.candidateStandaloneVerified;
          await rm(path.join(this.releasesPath, staleCandidateId), { recursive: true, force: true }).catch(() => undefined);
        }
      }
      await this.writeState(latestState);
      return updated;
    });
  }

  private async ensureProvisionedHarness(
    state: RuntimeInstallState,
    resolved: ResolvedElectronRuntime,
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<ResolvedElectronRuntime> {
    if (
      state.harnessProvisioned !== true
      || resolved.harnessInstalled
      || this.options.installHarnessIntoRelease === undefined
    ) {
      return resolved;
    }
    return await this.performEnsureHarnessInstalled(resolved.releaseId, progress);
  }

  private shouldInstallPluginOnly(
    state: RuntimeInstallState,
    baseline?: ResolvedElectronRuntime
  ): boolean {
    if (this.options.preferPluginOnlyInstall !== true || this.options.installPluginOnly === undefined) {
      return false;
    }
    if (state.harnessProvisioned === true) return false;
    if (baseline?.harnessInstalled === true) return false;
    return true;
  }

  private async markProfileCandidateAttempted(state: RuntimeInstallState): Promise<void> {
    const releaseId = state.candidateReleaseId;
    if (releaseId === undefined) throw new Error("No Electron runtime candidate is awaiting validation");
    if (this.options.profileRecoveryKey !== undefined) {
      const key = await this.options.profileRecoveryKey();
      if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid Profile recovery key");
      if (!state.profileRecoveryAttempts?.some(item => item.releaseId === releaseId && item.key === key)) {
        state.profileRecoveryAttempts = [...(state.profileRecoveryAttempts ?? []), {releaseId, key}].slice(-20);
      }
    }
    markRuntimeCandidateAttempted(state, this.now().toISOString());
  }

  private recordObservedRefreshPolicy(policy: ElectronRuntimeRefreshPolicy | undefined): void {
    if (
      policy !== undefined
      && this.observedRefreshPolicy !== undefined
      && policy.revision > 0
      && this.observedRefreshPolicy.revision > 0
      && policy.revision < this.observedRefreshPolicy.revision
    ) {
      return;
    }
    this.observedRefreshPolicy = policy;
    this.options.onRefreshPolicyObserved?.(policy);
  }

  private fetchLatestManifest(baseline?: ElectronRuntimeManifest): Promise<ElectronRuntimeManifest> {
    this.lastManifestCheckStartedAtMillis = this.now().getTime();
    return this.options.fetchManifest(baseline);
  }

  /** Finish a durable data-commit decision before normal interrupted-candidate recovery. */
  async recoverCommittedCandidate(releaseId: string): Promise<void> {
    if (
      this.prepareForLaunchInFlight !== undefined
      || this.stageLatestInFlight !== undefined
      || this.installHarnessInFlight !== undefined
    ) {
      throw new Error("Cannot recover a committed runtime while another operation is running");
    }
    const state = await this.readState();
    if (
      state.activeReleaseId !== releaseId
      && state.candidateReleaseId !== releaseId
      && state.supersededCandidateReleaseId !== releaseId
    ) {
      throw new Error("Committed runtime release does not match the local active or candidate release");
    }
    // Never resolve another epoch or silently fall back for a committed decision.
    await this.resolveRelease(releaseId, false);
    if (state.activeReleaseId === releaseId) return;
    await this.completeCandidate(releaseId);
  }

  /**
   * When dshLazyMode is active and Standalone Core of a full candidate release
   * has already started cleanly, defer the Harness probation mark until the
   * user actually starts Harness so closing the app without touching Harness
   * does not falsely roll back the candidate.
   */
  async deferCandidateTrialUntilHarnessStart(
    releaseId: string,
    options?: { readonly assertCanCommit?: () => void }
  ): Promise<void> {
    const committed = await this.runStateCommit(async () => {
      options?.assertCanCommit?.();
      const state = await this.readState();
      options?.assertCanCommit?.();
      if (state.candidateReleaseId !== releaseId) return undefined;
      if (
        state.candidateAttemptedAt === undefined
        && state.candidateStandaloneVerified === true
        && state.supersededCandidateReleaseId === undefined
      ) return undefined;
      delete state.candidateAttemptedAt;
      delete state.supersededCandidateReleaseId;
      state.candidateStandaloneVerified = true;
      await this.writeState(state, options?.assertCanCommit);
      return state;
    });
    if (committed !== undefined) {
      await this.pruneUnreferencedRuntimeData(committed).catch(() => undefined);
    }
  }

  /**
   * Persist the candidate attempted timestamp immediately before actually
   * spawning Harness for a lazy-deferred candidate trial.
   */
  async beginCandidateHarnessTrial(releaseId: string): Promise<void> {
    await this.runStateCommit(async () => {
      const state = await this.readState();
      if (state.candidateReleaseId !== releaseId) return;
      if (state.candidateAttemptedAt !== undefined) return;
      delete state.candidateStandaloneVerified;
      await this.markProfileCandidateAttempted(state);
      await this.writeState(state);
    });
  }

  async completeCandidate(
    expectedReleaseId?: string,
    options?: { readonly assertCanCommit?: () => void }
  ): Promise<void> {
    const state = await this.runStateCommit(async () => {
      options?.assertCanCommit?.();
      const latest = await this.readState();
      options?.assertCanCommit?.();
      if (expectedReleaseId !== undefined && latest.candidateReleaseId !== expectedReleaseId) {
        if (latest.activeReleaseId === expectedReleaseId) {
          if (latest.supersededCandidateReleaseId === expectedReleaseId) {
            delete latest.supersededCandidateReleaseId;
            await this.writeState(latest, options?.assertCanCommit);
          }
          return latest;
        }
        if (latest.supersededCandidateReleaseId === expectedReleaseId) {
          await this.resolveRelease(expectedReleaseId, false);
          options?.assertCanCommit?.();
          completeSupersededRuntimeRelease(latest, expectedReleaseId);
          await this.writeState(latest, options?.assertCanCommit);
          return latest;
        }
        throw new Error(`Expected Electron runtime candidate ${expectedReleaseId} is not awaiting validation`);
      }
      completeRuntimeCandidate(latest);
      await this.writeState(latest, options?.assertCanCommit);
      return latest;
    });
    try {
      if ((await this.readAcquisition())?.releaseId === state.activeReleaseId) {
        await rm(this.acquisitionPath, { force: true });
      }
    } catch {
      // The active pointer is committed; optional cache cleanup cannot undo it.
    }
    await this.pruneUnreferencedRuntimeData(state).catch(() => undefined);
  }

  async rollbackCandidate(
    failure: RuntimeCandidateFailure,
    expectedReleaseId?: string
  ): Promise<ResolvedElectronRuntime | undefined> {
    const state = await this.runStateCommit(async () => {
      const latest = await this.readState();
      const occurredAt = this.now().toISOString();
      if (expectedReleaseId !== undefined && latest.candidateReleaseId !== expectedReleaseId) {
        if (latest.supersededCandidateReleaseId === expectedReleaseId) {
          delete latest.supersededCandidateReleaseId;
          const record = { releaseId: expectedReleaseId, ...failure, occurredAt, retryable: true as const };
          latest.deferredReleases = [
            ...latest.deferredReleases.filter(item => item.releaseId !== expectedReleaseId),
            record
          ].slice(-20);
          latest.launchFailures = [...latest.launchFailures, record].slice(-50);
          latest.lastError = { message: failure.reason, occurredAt };
          await this.writeState(latest);
          return latest;
        }
        throw new Error(`Expected Electron runtime candidate ${expectedReleaseId} is not awaiting validation`);
      }
      rollbackRuntimeCandidate(latest, {
        ...failure,
        occurredAt
      });
      await this.writeState(latest);
      return latest;
    });
    await this.pruneUnreferencedRuntimeData(state).catch(() => undefined);
    return state.activeReleaseId === undefined
      ? undefined
      : await this.resolveRelease(state.activeReleaseId, false);
  }

  async quarantineCandidate(
    failure: { code: string; reason: string },
    expectedReleaseId?: string
  ): Promise<ResolvedElectronRuntime | undefined> {
    const { state, releaseId } = await this.runStateCommit(async () => {
      const latest = await this.readState();
      let candidateId: string | undefined;
      if (expectedReleaseId !== undefined && latest.candidateReleaseId !== expectedReleaseId) {
        if (latest.supersededCandidateReleaseId === expectedReleaseId) {
          candidateId = expectedReleaseId;
        } else {
          throw new Error(`Expected Electron runtime candidate ${expectedReleaseId} is not awaiting validation`);
        }
      } else {
        candidateId = latest.candidateReleaseId;
        if (candidateId !== undefined) {
          delete latest.supersededCandidateReleaseId;
        }
      }
      if (candidateId === undefined) throw new Error("No Electron runtime candidate is awaiting validation");
      quarantineRuntimeRelease(latest, candidateId, {
        ...failure,
        failedAt: this.now().toISOString()
      });
      await this.writeState(latest);
      return { state: latest, releaseId: candidateId };
    });
    await rm(path.join(this.releasesPath, releaseId), { recursive: true, force: true }).catch(() => undefined);
    await this.pruneUnreferencedRuntimeData(state).catch(() => undefined);
    return state.activeReleaseId === undefined
      ? undefined
      : await this.resolveRelease(state.activeReleaseId, false);
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([
      this.prepareForLaunchInFlight,
      this.stageLatestInFlight,
      this.installHarnessInFlight?.task,
      this.stateCommitTail
    ]);
  }

  resetCurrentEnvironment(
    progress?: (state: RuntimeInstallProgress) => void,
    options: { clearHarnessProvisioned?: boolean } = {}
  ): Promise<ResolvedElectronRuntime> {
    if (this.resetInFlight !== undefined) return this.resetInFlight;
    const task = this.performReset(progress, options);
    this.resetInFlight = task;
    const clear = () => { if (this.resetInFlight === task) this.resetInFlight = undefined; };
    void task.then(clear, clear);
    return task;
  }

  private async performReset(
    progress?: (state: RuntimeInstallProgress) => void,
    options: { clearHarnessProvisioned?: boolean } = {}
  ): Promise<ResolvedElectronRuntime> {
    await this.waitForIdle();
    if ((await lstat(this.options.root)).isSymbolicLink()) {
      throw new Error("Refusing to reset a linked runtime cache root");
    }
    const previous = await this.readState();
    let wasHarnessProvisioned = options.clearHarnessProvisioned === true
      ? false
      : previous.harnessProvisioned === true;
    if (!wasHarnessProvisioned && options.clearHarnessProvisioned !== true) {
      const inspectedReleaseIds = [previous.candidateReleaseId, previous.activeReleaseId].filter(
        (id): id is string => id !== undefined
      );
      for (const inspectedId of inspectedReleaseIds) {
        if (await hasFullElectronRuntimeReceipt(path.join(this.releasesPath, inspectedId))) {
          wasHarnessProvisioned = true;
          break;
        }
      }
    }
    if (
      !wasHarnessProvisioned
      && options.clearHarnessProvisioned !== true
      && previous.harnessProvisioned !== false
      && this.options.hasHistoricalHarnessCommitment !== undefined
      && await this.options.hasHistoricalHarnessCommitment().catch(() => false)
    ) {
      wasHarnessProvisioned = true;
    }
    let baseline = await this.readAcquisition();
    const releaseId = previous.candidateReleaseId ?? previous.activeReleaseId;
    if (releaseId !== undefined) {
      // Read the manifest without validating damaged runtime files.
      baseline = parseElectronRuntimeManifest(JSON.parse(await readFile(
        path.join(this.releasesPath, releaseId, "release.json"), "utf8"
      )), this.options.manifestContext);
    }
    baseline ??= this.options.readInitialBaseline === undefined
      ? this.options.initialBaseline : await this.options.readInitialBaseline();
    const manifest = parseElectronRuntimeManifest(await this.fetchLatestManifest(baseline), this.options.manifestContext);
    if (baseline !== undefined && compareElectronRuntimeCandidate(baseline, manifest) === "stale") {
      throw new RuntimeArtifactValidationError("RECOVERY_BASELINE_CODE_REGRESSION",
        "Runtime component Code cannot decrease during reset", "manifest");
    }
    // Only this environment's current cache epoch is disposable. Never remove
    // userData, dsh-containers, profiles, or data-transaction journals.
    const state = createEmptyRuntimeState(this.options.environment);
    if (wasHarnessProvisioned) {
      state.harnessProvisioned = true;
    } else if (options.clearHarnessProvisioned === true) {
      state.harnessProvisioned = false;
    }
    // Keep the selected compatible baseline durable across interruption of cleanup.
    await this.writeAcquisition(manifest);
    await this.runStateCommit(() => this.writeState(state));
    await Promise.all([this.releasesPath, this.downloadsPath, this.stagingPath]
      .map(target => rm(target, { recursive: true, force: true })));
    this.legacyUnmarkedReleaseIds.clear();
    this.discardExistingRuntime = false;
    await this.ensureDirectories({ cleanStaging: true });
    const resetInstallMode = this.shouldInstallPluginOnly(state) ? "plugin-only" : "full";
    await this.install(manifest, progress, resetInstallMode);
    await this.runStateCommit(async () => {
      beginRuntimeCandidate(state, manifest.releaseId);
      await this.markProfileCandidateAttempted(state);
      await this.writeState(state);
    });
    return this.resolveRelease(manifest.releaseId, true);
  }

  async hasProvisionedHarness(): Promise<boolean> {
    const state = await this.readState();
    if (state.harnessProvisioned === true) return true;
    const inspectedReleaseIds = [state.candidateReleaseId, state.activeReleaseId].filter(
      (id): id is string => id !== undefined
    );
    for (const inspectedId of inspectedReleaseIds) {
      if (await hasFullElectronRuntimeReceipt(path.join(this.releasesPath, inspectedId))) {
        return true;
      }
    }
    return false;
  }

  async stagedCandidateReleaseId(): Promise<string | undefined> {
    const state = await this.readState();
    return state.candidateReleaseId !== undefined
      && state.candidateAttemptedAt === undefined
      && state.candidateStandaloneVerified !== true
      ? state.candidateReleaseId
      : undefined;
  }

  async activeCandidateReleaseId(): Promise<string | undefined> {
    const state = await this.readState();
    return state.candidateReleaseId;
  }

  async resolveActiveRelease(): Promise<ResolvedElectronRuntime | undefined> {
    const state = await this.readState();
    if (state.activeReleaseId === undefined) return undefined;
    return await this.resolveRelease(state.activeReleaseId, false);
  }

  async reloadCurrentEnvironment(
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<ResolvedElectronRuntime> {
    if (this.resetInFlight !== undefined || this.installHarnessInFlight !== undefined) {
      throw new Error("Cannot reload runtime environment while another runtime operation is running");
    }
    await this.ensureDirectories();
    const state = await this.readState();
    await this.persistMigratedStateIfNeeded(state);
    if (state.activeReleaseId !== undefined) {
      throw new Error("The current environment is already using a verified runtime release");
    }
    if (state.candidateReleaseId !== undefined) {
      throw new Error("A runtime candidate is already awaiting validation");
    }
    if (state.badReleases.length === 0) {
      throw new Error("The current environment is not blocked by a Bad Release");
    }
    const manifest = await this.options.fetchManifest();
    await Promise.all([
      rm(path.join(this.downloadsPath, `${manifest.artifacts.harness.sha256}.tar.zst`), { force: true }),
      rm(path.join(this.downloadsPath, `${manifest.artifacts.requiredPlugin.sha256}.tar.zst`), { force: true })
    ]);
    this.discardExistingRuntime = true;
    const installMode = this.shouldInstallPluginOnly(state) ? "plugin-only" : "full";
    try {
      await this.install(manifest, progress, installMode);
    } catch (error) {
      throw this.badReleaseError(
        manifest.releaseId,
        `重新加载失败：${errorMessage(error)}`
      );
    }
    await this.runStateCommit(async () => {
      if (installMode === "full") state.harnessProvisioned = true;
      beginRuntimeCandidate(state, manifest.releaseId);
      await this.markProfileCandidateAttempted(state);
      await this.writeState(state);
    });
    return await this.resolveRelease(manifest.releaseId, true);
  }

  private async install(
    manifest: ElectronRuntimeManifest,
    progress?: (state: RuntimeInstallProgress) => void,
    mode: "full" | "plugin-only" = "full",
    options?: { reuseHarnessFromReleasePath?: string }
  ): Promise<void> {
    // Persist the selected pair before downloading either archive. A retry may
    // finish entirely from local verified archives without reaching the feed.
    await this.writeAcquisition(manifest);
    const releasePath = path.join(this.releasesPath, manifest.releaseId);
    if (!this.discardExistingRuntime) {
      try {
        const existing = await this.resolveRelease(manifest.releaseId, false);
        if (mode === "plugin-only" || existing.harnessInstalled) {
          return;
        }
      } catch {
        // A complete same-environment release is reusable; every other shape is replaced through staging.
      }
    }
    const stagingPath = path.join(this.stagingPath, `${manifest.releaseId}-${randomUUID()}`);
    await rm(stagingPath, { recursive: true, force: true });
    await mkdir(stagingPath, { recursive: true });
    await withStagingCleanup(async () => {
      if (mode === "plugin-only" && this.options.installPluginOnly !== undefined) {
        await this.options.installPluginOnly(manifest, stagingPath, progress);
      } else {
        await this.options.installRelease(manifest, stagingPath, progress, options);
      }
      await writeFile(
        path.join(stagingPath, RELEASE_ENVIRONMENT_RECEIPT),
        `${JSON.stringify({ schemaVersion: 1, environment: this.options.environment }, null, 2)}\n`,
        { flag: "wx", mode: 0o600 }
      );
      await writeFile(path.join(stagingPath, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
      await rm(releasePath, { recursive: true, force: true });
      await rename(stagingPath, releasePath);
      this.discardExistingRuntime = false;
      await this.resolveRelease(manifest.releaseId, false);
    }, () => rm(stagingPath, { recursive: true, force: true }));
  }

  private async resolveRelease(releaseId: string, probation: boolean): Promise<ResolvedElectronRuntime> {
    const releasePath = path.join(this.releasesPath, releaseId);
    let document: unknown;
    try {
      document = JSON.parse(await readFile(path.join(releasePath, "release.json"), "utf8")) as unknown;
    } catch (error) {
      if (isMissingFile(error)) {
        throw new RuntimeArtifactValidationError(
          "REQUIRED_FILE_MISSING",
          "Electron runtime stored release manifest is missing",
          "verify",
          { cause: error }
        );
      }
      if (!(error instanceof SyntaxError)) throw error;
      throw new RuntimeArtifactValidationError("RELEASE_MANIFEST_INVALID", "Electron runtime stored release manifest is invalid", "verify", { cause: error });
    }
    const manifest = parseElectronRuntimeManifest(document, this.options.manifestContext);
    if (manifest.releaseId !== releaseId) {
      throw new RuntimeArtifactValidationError("RELEASE_IDENTITY_MISMATCH", "Electron runtime release identity mismatch");
    }
    await this.assertReleaseEnvironment(releaseId, releasePath);
    const dshBinPath = path.join(releasePath, manifest.artifacts.harness.entry);
    const harnessPluginPath = path.join(releasePath, manifest.artifacts.requiredPlugin.target);
    const standalonePluginDir = path.join(releasePath, PLUGIN_ONLY_DIRECTORY);
    const packageManagerBinPath = path.join(releasePath, "harness", "node_modules", ".bin");
    const packageManagerCliPath = path.join(releasePath, "harness", "node_modules", "pnpm", "bin", "pnpm.cjs");
    const [hasFullReceipt, hasPluginReceipt] = await Promise.all([
      hasFullElectronRuntimeReceipt(releasePath),
      hasPluginOnlyReceipt(releasePath)
    ]);
    if (hasPluginReceipt && !hasFullReceipt) {
      try {
        await Promise.all([
          access(path.join(standalonePluginDir, "package.json")),
          access(path.join(standalonePluginDir, "lib", "index.js"))
        ]);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
        throw new RuntimeArtifactValidationError(
          "REQUIRED_FILE_MISSING",
          `Electron runtime plugin release ${releaseId} is missing a required file`,
          "verify",
          { cause: error }
        );
      }
      await this.validatePluginOnly(manifest, releasePath);
      return {
        releaseId,
        releasePath,
        manifest,
        probation,
        harnessInstalled: false,
        dshBinPath,
        pluginPath: standalonePluginDir,
        standalonePluginPath: standalonePluginDir,
        packageManagerBinPath,
        packageManagerCliPath
      };
    }
    try {
      await Promise.all([
        access(dshBinPath),
        access(path.join(harnessPluginPath, "package.json")),
        access(path.join(harnessPluginPath, "lib", "index.js")),
        access(packageManagerCliPath)
      ]);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      throw new RuntimeArtifactValidationError(
        "REQUIRED_FILE_MISSING",
        `Electron runtime release ${releaseId} is missing a required file`,
        "verify",
        { cause: error }
      );
    }
    await this.validateRelease(manifest, releasePath);
    let standalonePluginPath = harnessPluginPath;
    if (hasPluginReceipt) {
      // Never execute the independent plugin/ copy without verifying its own receipt.
      await this.validatePluginOnly(manifest, releasePath);
      standalonePluginPath = standalonePluginDir;
    }
    return {
      releaseId,
      releasePath,
      manifest,
      probation,
      harnessInstalled: true,
      dshBinPath,
      pluginPath: harnessPluginPath,
      standalonePluginPath,
      packageManagerBinPath,
      packageManagerCliPath
    };
  }

  private async assertReleaseEnvironment(releaseId: string, releasePath: string): Promise<void> {
    const receiptPath = path.join(releasePath, RELEASE_ENVIRONMENT_RECEIPT);
    try {
      let receipt: {
        schemaVersion?: unknown;
        environment?: unknown;
      };
      try {
        receipt = JSON.parse(await readFile(receiptPath, "utf8")) as typeof receipt;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new RuntimeArtifactValidationError("ENVIRONMENT_RECEIPT_INVALID", `Electron runtime release environment receipt is invalid for ${releaseId}`, "verify", { cause: error });
      }
      if (receipt.schemaVersion !== 1 || receipt.environment !== this.options.environment) {
        throw new RuntimeArtifactValidationError("ENVIRONMENT_MISMATCH", `Electron runtime release environment mismatch for ${releaseId}`);
      }
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      if (!this.legacyUnmarkedReleaseIds.has(releaseId)) {
        throw new RuntimeArtifactValidationError(
          "ENVIRONMENT_RECEIPT_MISSING",
          `Electron runtime release environment receipt is missing for ${releaseId}`,
          "verify",
          { cause: error }
        );
      }
      await writeFile(
        receiptPath,
        `${JSON.stringify({ schemaVersion: 1, environment: this.options.environment }, null, 2)}\n`,
        { flag: "wx", mode: 0o600 }
      );
      this.legacyUnmarkedReleaseIds.delete(releaseId);
    }
  }

  private async resolveActiveReleaseOrRecover(
    state: RuntimeInstallState
  ): Promise<ResolvedElectronRuntime | undefined> {
    const activeId = state.activeReleaseId;
    if (activeId === undefined) return undefined;
    try {
      return await this.resolveRelease(activeId, false);
    } catch (error) {
      const occurredAt = this.now().toISOString();
      recordRuntimeLaunchFailure(state, activeId, {
        phase: "verify",
        scope: runtimeFailureScope(error),
        code: systemErrorCode(error) ?? "ACTIVE_RELEASE_UNAVAILABLE",
        reason: errorMessage(error),
        occurredAt
      });
      if (!isDeterministicRuntimeArtifactError(error)) {
        await this.writeState(state);
        throw error;
      }
      const fallbackId = state.previousReleaseId;
      if (fallbackId !== undefined && fallbackId !== activeId) {
        try {
          const fallback = await this.resolveRelease(fallbackId, false);
          state.activeReleaseId = fallbackId;
          delete state.previousReleaseId;
          await this.writeState(state);
          await rm(path.join(this.releasesPath, activeId), { recursive: true, force: true }).catch(() => undefined);
          return fallback;
        } catch (fallbackError) {
          recordRuntimeLaunchFailure(state, fallbackId, {
            phase: "verify",
            scope: runtimeFailureScope(fallbackError),
            code: systemErrorCode(fallbackError) ?? "FALLBACK_RELEASE_UNAVAILABLE",
            reason: errorMessage(fallbackError),
            occurredAt
          });
          if (!isDeterministicRuntimeArtifactError(fallbackError)) {
            await this.writeState(state);
            throw fallbackError;
          }
          delete state.activeReleaseId;
          delete state.previousReleaseId;
          await this.writeState(state);
          await Promise.all([
            rm(path.join(this.releasesPath, activeId), { recursive: true, force: true }).catch(() => undefined),
            rm(path.join(this.releasesPath, fallbackId), { recursive: true, force: true }).catch(() => undefined)
          ]);
          return undefined;
        }
      }
      delete state.activeReleaseId;
      delete state.previousReleaseId;
      await this.writeState(state);
      await rm(path.join(this.releasesPath, activeId), { recursive: true, force: true }).catch(() => undefined);
      return undefined;
    }
  }

  private async handleCandidateValidationFailure(
    state: RuntimeInstallState,
    releaseId: string,
    error: unknown
  ): Promise<boolean> {
    if (isDeterministicRuntimeArtifactError(error)) {
      this.quarantineStateRelease(state, releaseId, error);
      await this.writeState(state);
      await rm(path.join(this.releasesPath, releaseId), { recursive: true, force: true }).catch(() => undefined);
      return true;
    }
    rollbackRuntimeCandidate(state, {
      phase: "verify",
      scope: runtimeFailureScope(error),
      code: systemErrorCode(error) ?? "RELEASE_VALIDATION_RETRYABLE",
      reason: errorMessage(error),
      occurredAt: this.now().toISOString()
    });
    await this.writeState(state);
    return false;
  }

  private quarantineStateRelease(
    state: RuntimeInstallState,
    releaseId: string,
    error: unknown
  ): void {
    quarantineRuntimeRelease(state, releaseId, {
      code: runtimeArtifactFailureCode(error),
      reason: errorMessage(error),
      failedAt: this.now().toISOString()
    });
  }

  private badReleaseError(releaseId: string, reason: string): BadRuntimeReleaseBlockedError {
    return new BadRuntimeReleaseBlockedError(releaseId, this.options.environment, reason);
  }

  private async pruneUnreferencedRuntimeData(state: RuntimeInstallState): Promise<void> {
    const acquisition = await this.readAcquisition();
    const referencedReleaseIds = new Set([
      state.activeReleaseId,
      state.previousReleaseId,
      state.candidateReleaseId,
      state.supersededCandidateReleaseId,
      ...state.deferredReleases.map(item => item.releaseId)
    ].filter((releaseId): releaseId is string => releaseId !== undefined));
    const referencedDownloads = new Set<string>();
    if (acquisition !== undefined) {
      referencedReleaseIds.add(acquisition.releaseId);
      for (const artifact of Object.values(acquisition.artifacts)) {
        referencedDownloads.add(`${artifact.sha256}.tar.zst`);
        referencedDownloads.add(`${artifact.sha256}.tar.zst.part`);
      }
    }
    for (const releaseId of referencedReleaseIds) {
      try {
        const manifest = parseElectronRuntimeManifest(
          JSON.parse(await readFile(path.join(this.releasesPath, releaseId, "release.json"), "utf8")) as unknown,
          this.options.manifestContext
        );
        referencedDownloads.add(`${manifest.artifacts.harness.sha256}.tar.zst`);
        referencedDownloads.add(`${manifest.artifacts.requiredPlugin.sha256}.tar.zst`);
      } catch {
        // A retained deferred release may already have been removed by local cleanup.
      }
    }
    await Promise.all((await readdir(this.releasesPath, { withFileTypes: true }))
      .filter(entry => !referencedReleaseIds.has(entry.name))
      .map(entry => rm(path.join(this.releasesPath, entry.name), { recursive: true, force: true })));
    await mkdir(this.downloadsPath, { recursive: true });
    await Promise.all((await readdir(this.downloadsPath, { withFileTypes: true }))
      .filter(entry => !referencedDownloads.has(entry.name))
      .map(entry => rm(path.join(this.downloadsPath, entry.name), { recursive: true, force: true })));
  }

  private async runStateCommit<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.stateCommitTail;
    let release!: () => void;
    this.stateCommitTail = new Promise<void>(resolve => { release = resolve; });
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
    }
  }

  private async cleanupUnreferencedCandidate(state: RuntimeInstallState, releaseId: string): Promise<void> {
    const referenced = new Set([
      state.activeReleaseId,
      state.previousReleaseId,
      state.candidateReleaseId,
      ...state.deferredReleases.map(item => item.releaseId)
    ]);
    if (referenced.has(releaseId)) return;
    await rm(path.join(this.releasesPath, releaseId), { recursive: true, force: true }).catch(() => undefined);
  }

  private async ensureDirectories(options: { cleanStaging?: boolean } = {}): Promise<void> {
    await mkdir(this.options.root, { recursive: true });
    if (options.cleanStaging === true) {
      await Promise.all([
        mkdir(this.releasesPath, { recursive: true }),
        rm(this.stagingPath, { recursive: true, force: true })
      ]);
      await mkdir(this.stagingPath, { recursive: true });
      return;
    }
    await Promise.all([
      mkdir(this.releasesPath, { recursive: true }),
      mkdir(this.stagingPath, { recursive: true })
    ]);
  }

  private async readAcquisition(): Promise<ElectronRuntimeManifest | undefined> {
    let document: unknown;
    try {
      document = JSON.parse(await readFile(this.acquisitionPath, "utf8"));
    } catch (error) {
      if (isMissingFile(error) || error instanceof SyntaxError) return undefined;
      throw error;
    }
    if (document === null || typeof document !== "object") return undefined;
    const record = document as Record<string, unknown>;
    if (record.schemaVersion !== 1 || record.environment !== this.options.environment
      || record.cacheEpoch !== (this.options.cacheEpoch ?? 1)) return undefined;
    try {
      return parseElectronRuntimeManifest(record.manifest, this.options.manifestContext);
    } catch (error) {
      if (isDeterministicRuntimeArtifactError(error)) return undefined;
      throw error;
    }
  }

  private async writeAcquisition(manifest: ElectronRuntimeManifest): Promise<void> {
    parseElectronRuntimeManifest(manifest, this.options.manifestContext);
    await writeDurableJson(this.acquisitionPath, {
      schemaVersion: 1,
      environment: this.options.environment,
      cacheEpoch: this.options.cacheEpoch ?? 1,
      manifest
    });
  }

  private async readState(): Promise<RuntimeInstallState> {
    try {
      const document = JSON.parse(await readFile(this.statePath, "utf8")) as Record<string, unknown>;
      if (document.schemaVersion === 1) {
        for (const key of ["activeReleaseId", "previousReleaseId", "pendingReleaseId", "probationReleaseId"]) {
          if (typeof document[key] === "string") this.legacyUnmarkedReleaseIds.add(document[key]);
        }
        this.stateNeedsPersistence = true;
      }
      try {
        const parsed = parseRuntimeInstallState(document, this.options.environment);
        if (healLegacyReceiptFalseQuarantines(parsed)) {
          this.stateNeedsPersistence = true;
        }
        if (
          parsed.harnessProvisioned === undefined
          && (parsed.activeReleaseId !== undefined || parsed.candidateReleaseId !== undefined)
          && this.options.hasHistoricalHarnessCommitment !== undefined
          && await this.options.hasHistoricalHarnessCommitment().catch(() => false)
        ) {
          parsed.harnessProvisioned = true;
          this.stateNeedsPersistence = true;
        }
        return parsed;
      } catch (error) {
        if (!/environment mismatch/i.test(errorMessage(error))) throw error;
        this.discardExistingRuntime = true;
        this.stateNeedsPersistence = true;
        return createEmptyRuntimeState(this.options.environment);
      }
    } catch (error) {
      if (isMissingFile(error)) return createEmptyRuntimeState(this.options.environment);
      throw error;
    }
  }

  private async writeState(state: RuntimeInstallState, assertBeforeCommit?: () => void): Promise<void> {
    await writeDurableJson(this.statePath, state, assertBeforeCommit);
  }

  private async persistMigratedStateIfNeeded(state: RuntimeInstallState): Promise<void> {
    if (!this.stateNeedsPersistence) return;
    await this.writeState(state);
    this.stateNeedsPersistence = false;
  }
}

const LEGACY_FULL_RECEIPT_INVALID_MESSAGE = "Electron runtime installation integrity receipt is invalid";

function isLegacyReceiptFalseQuarantine(entry: { code: string; reason: string }): boolean {
  return entry.code === "INTEGRITY_RECEIPT_INVALID"
    && entry.reason === LEGACY_FULL_RECEIPT_INVALID_MESSAGE;
}

/**
 * Clears badReleases entries falsely quarantined by v3.0.42 when validating
 * v3.0.41's 11-key install-receipt.json format, and preserves harnessProvisioned
 * since only full runtime receipts emit LEGACY_FULL_RECEIPT_INVALID_MESSAGE.
 */
function healLegacyReceiptFalseQuarantines(state: RuntimeInstallState): boolean {
  let changed = false;
  const remainingBad = state.badReleases.filter(entry => !isLegacyReceiptFalseQuarantine(entry));
  const clearedBad = remainingBad.length !== state.badReleases.length;
  if (clearedBad) {
    state.badReleases = remainingBad;
    changed = true;
  }
  const hadLegacyReceiptFailure = clearedBad
    || state.launchFailures.some(isLegacyReceiptFalseQuarantine);
  if (hadLegacyReceiptFailure && state.harnessProvisioned !== true) {
    state.harnessProvisioned = true;
    changed = true;
  }
  return changed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFile(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function systemErrorCode(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}


async function writeDurableJson(
  destination: string,
  value: unknown,
  assertBeforeCommit?: () => void
): Promise<void> {
  assertBeforeCommit?.();
  const temporaryPath = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      assertBeforeCommit?.();
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      assertBeforeCommit?.();
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (assertBeforeCommit !== undefined) {
      // Indivisible in the JS event loop: final validity check + atomic rename occur
      // synchronously in the same turn with zero intervening awaits (P1-A).
      assertBeforeCommit();
      renameSync(temporaryPath, destination);
    } else {
      await rename(temporaryPath, destination);
    }
  } finally {
    // Rename is the commit point; cleanup must never report it as a failed write.
    await rm(temporaryPath, {force:true}).catch(() => undefined);
  }
}
