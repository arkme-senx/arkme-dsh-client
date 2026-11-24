import { withStagingCleanup } from "./cleanup-diagnostics.js";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isDeterministicRuntimeArtifactError,
  RuntimeArtifactValidationError,
  runtimeArtifactFailureCode,
  RuntimePluginReadinessError,
  runtimeFailureScope
} from "./errors.js";
import {
  compareElectronRuntimeCandidate,
  parseElectronRuntimeManifest,
  type ElectronRuntimeContext,
  type ElectronRuntimeManifest
} from "./manifest.js";
import {
  beginRuntimeCandidate,
  completeRuntimeCandidate,
  createEmptyRuntimeState,
  markRuntimeCandidateAttempted,
  parseRuntimeInstallState,
  quarantineRuntimeRelease,
  recordRuntimeLaunchFailure,
  rollbackRuntimeCandidate,
  type RuntimeFailurePhase,
  type RuntimeFailureScope,
  type RuntimeInstallState
} from "./state.js";
import type { RuntimeEnvironment } from "./service-config.js";
import { validateInstalledElectronRuntime } from "./installer.js";

export interface ResolvedElectronRuntime {
  releaseId: string;
  releasePath: string;
  manifest: ElectronRuntimeManifest;
  probation: boolean;
  dshBinPath: string;
  pluginPath: string;
  packageManagerBinPath: string;
  packageManagerCliPath: string;
}

export interface RuntimeInstallProgress {
  kind: "runtime-installing";
  phase: "download" | "verify" | "install";
  harnessPercent: number;
  pluginPercent: number;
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
    progress?: (state: RuntimeInstallProgress) => void
  ) => Promise<void>;
  now?: () => Date;
  validateRelease?: (manifest: ElectronRuntimeManifest, releasePath: string) => Promise<void>;
}

interface RuntimeManagerOptions extends RuntimeManagerDependencies {
  root: string;
  environment: RuntimeEnvironment;
  manifestContext: ElectronRuntimeContext;
  cacheEpoch?: number;
  initialBaseline?: ElectronRuntimeManifest;
  readInitialBaseline?: () => Promise<ElectronRuntimeManifest | undefined>;
  profileRecoveryKey?: () => Promise<string>;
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
  private readonly legacyUnmarkedReleaseIds = new Set<string>();
  private discardExistingRuntime = false;
  private stateNeedsPersistence = false;
  private resetInFlight: Promise<ResolvedElectronRuntime> | undefined;
  private prepareForLaunchInFlight: Promise<ResolvedElectronRuntime> | undefined;
  private stageLatestInFlight: Promise<ElectronRuntimeStageLatestResult> | undefined;
  private lastManifestCheckStartedAtMillis?: number;

  constructor(private readonly options: RuntimeManagerOptions) {
    this.statePath = path.join(options.root, "state.json");
    this.releasesPath = path.join(options.root, "releases");
    this.stagingPath = path.join(options.root, "staging");
    this.downloadsPath = path.join(options.root, "downloads");
    this.acquisitionPath = path.join(options.root, "acquisition.json");
    this.now = options.now ?? (() => new Date());
    this.validateRelease = options.validateRelease ?? validateInstalledElectronRuntime;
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
    await this.ensureDirectories();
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
            await this.markProfileCandidateAttempted(state);
            await this.writeState(state);
            return candidate;
          }
          rollbackRuntimeCandidate(state, {
            phase: "harness-start",
            scope: "unknown",
            code: "CANDIDATE_START_INTERRUPTED",
            reason: "The previous candidate launch ended before validation completed",
            occurredAt: this.now().toISOString()
          });
          await this.writeState(state);
        } catch (error) {
          const quarantined = await this.handleCandidateValidationFailure(state, candidateId, error);
          if (!quarantined && state.activeReleaseId === undefined) throw error;
        }
      } else {
        try {
          const candidate = await this.resolveRelease(candidateId, true);
          await this.markProfileCandidateAttempted(state);
          await this.writeState(state);
          return candidate;
        } catch (error) {
          const quarantined = await this.handleCandidateValidationFailure(state, candidateId, error);
          if (!quarantined && state.activeReleaseId === undefined) throw error;
        }
      }
    }
    const active = await this.resolveActiveReleaseOrRecover(state);
    if (active !== undefined) return active;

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
    const incompatible = state.deferredReleases.find(item => item.releaseId === manifest.releaseId
      && (item.code === "PLUGIN_DESKTOP_READINESS_UNSUPPORTED"
        // Recognize failures persisted by Code 7 before the dedicated error code.
        || item.reason === "Required plugin does not support desktop Harness readiness v1"));
    if (incompatible !== undefined) throw new RuntimePluginReadinessError();
    const bad = state.badReleases.find(item => item.releaseId === manifest.releaseId);
    if (bad !== undefined) {
      throw new BadRuntimeReleaseBlockedError(manifest.releaseId, this.options.environment, bad.reason);
    }
    try {
      await this.install(manifest, progress);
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
    beginRuntimeCandidate(state, manifest.releaseId);
    await this.markProfileCandidateAttempted(state);
    await this.writeState(state);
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
    if (this.resetInFlight !== undefined) return Promise.resolve("deferred");
    if (this.stageLatestInFlight !== undefined) return this.stageLatestInFlight;
    const task = this.performStageLatest(progress);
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
    if (this.resetInFlight !== undefined) return Promise.resolve("deferred");
    if (this.stageLatestInFlight !== undefined) return this.stageLatestInFlight;
    const nowMillis = this.now().getTime();
    if (this.lastManifestCheckStartedAtMillis !== undefined) {
      const elapsedMillis = nowMillis - this.lastManifestCheckStartedAtMillis;
      if (elapsedMillis >= 0 && elapsedMillis < minimumIntervalMs) {
        return Promise.resolve("throttled");
      }
    }
    const previousCheckStartedAtMillis = this.lastManifestCheckStartedAtMillis;
    return this.stageLatest(progress).catch(error => {
      // Failed local preparation must still be throttled. Successful skips,
      // however, are not requests and must not postpone the next real check.
      if (this.lastManifestCheckStartedAtMillis === previousCheckStartedAtMillis) {
        this.lastManifestCheckStartedAtMillis = nowMillis;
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
    if (state.candidateReleaseId !== undefined) {
      try {
        baseline = await this.resolveRelease(state.candidateReleaseId, true);
      } catch (error) {
        const candidateId = state.candidateReleaseId;
        await this.handleCandidateValidationFailure(state, candidateId, error);
      }
    }
    const candidate = await this.fetchLatestManifest(baseline.manifest);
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
    // Preserve an existing candidate even if the feed has advanced. This state
    // snapshot may also predate a concurrent commit/rollback; never write it
    // back or install a second candidate. A later check uses the settled state.
    if (state.candidateReleaseId !== undefined) return "staged";
    await this.install(candidate, progress);
    beginRuntimeCandidate(state, candidate.releaseId);
    await this.writeState(state);
    return "staged";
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

  private fetchLatestManifest(baseline?: ElectronRuntimeManifest): Promise<ElectronRuntimeManifest> {
    this.lastManifestCheckStartedAtMillis = this.now().getTime();
    return this.options.fetchManifest(baseline);
  }

  /** Finish a durable data-commit decision before normal interrupted-candidate recovery. */
  async recoverCommittedCandidate(releaseId: string): Promise<void> {
    if (this.prepareForLaunchInFlight !== undefined || this.stageLatestInFlight !== undefined) {
      throw new Error("Cannot recover a committed runtime while another operation is running");
    }
    const state = await this.readState();
    if (state.activeReleaseId !== releaseId && state.candidateReleaseId !== releaseId) {
      throw new Error("Committed runtime release does not match the local active or candidate release");
    }
    // Never resolve another epoch or silently fall back for a committed decision.
    await this.resolveRelease(releaseId, false);
    if (state.activeReleaseId === releaseId) return;
    await this.completeCandidate();
  }

  async completeCandidate(): Promise<void> {
    const state = await this.readState();
    completeRuntimeCandidate(state);
    await this.writeState(state);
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
    failure: RuntimeCandidateFailure
  ): Promise<ResolvedElectronRuntime | undefined> {
    const state = await this.readState();
    rollbackRuntimeCandidate(state, {
      ...failure,
      occurredAt: this.now().toISOString()
    });
    await this.writeState(state);
    await this.pruneUnreferencedRuntimeData(state).catch(() => undefined);
    return state.activeReleaseId === undefined
      ? undefined
      : await this.resolveRelease(state.activeReleaseId, false);
  }

  async quarantineCandidate(
    failure: { code: string; reason: string }
  ): Promise<ResolvedElectronRuntime | undefined> {
    const state = await this.readState();
    const releaseId = state.candidateReleaseId;
    if (releaseId === undefined) throw new Error("No Electron runtime candidate is awaiting validation");
    quarantineRuntimeRelease(state, releaseId, {
      ...failure,
      failedAt: this.now().toISOString()
    });
    await this.writeState(state);
    await rm(path.join(this.releasesPath, releaseId), { recursive: true, force: true }).catch(() => undefined);
    await this.pruneUnreferencedRuntimeData(state).catch(() => undefined);
    return state.activeReleaseId === undefined
      ? undefined
      : await this.resolveRelease(state.activeReleaseId, false);
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([this.prepareForLaunchInFlight, this.stageLatestInFlight]);
  }

  resetCurrentEnvironment(
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<ResolvedElectronRuntime> {
    if (this.resetInFlight !== undefined) return this.resetInFlight;
    const task = this.performReset(progress);
    this.resetInFlight = task;
    const clear = () => { if (this.resetInFlight === task) this.resetInFlight = undefined; };
    void task.then(clear, clear);
    return task;
  }

  private async performReset(progress?: (state: RuntimeInstallProgress) => void): Promise<ResolvedElectronRuntime> {
    await this.waitForIdle();
    if ((await lstat(this.options.root)).isSymbolicLink()) {
      throw new Error("Refusing to reset a linked runtime cache root");
    }
    const previous = await this.readState();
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
    // Keep the selected compatible baseline durable across interruption of cleanup.
    await this.writeAcquisition(manifest);
    await this.writeState(state);
    await Promise.all([this.releasesPath, this.downloadsPath, this.stagingPath]
      .map(target => rm(target, { recursive: true, force: true })));
    this.legacyUnmarkedReleaseIds.clear();
    this.discardExistingRuntime = false;
    await this.ensureDirectories();
    await this.install(manifest, progress);
    beginRuntimeCandidate(state, manifest.releaseId);
    await this.markProfileCandidateAttempted(state);
    await this.writeState(state);
    return this.resolveRelease(manifest.releaseId, true);
  }

  async reloadCurrentEnvironment(
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<ResolvedElectronRuntime> {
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
    try {
      await this.install(manifest, progress);
    } catch (error) {
      throw this.badReleaseError(
        manifest.releaseId,
        `重新加载失败：${errorMessage(error)}`
      );
    }
    beginRuntimeCandidate(state, manifest.releaseId);
    await this.markProfileCandidateAttempted(state);
    await this.writeState(state);
    return await this.resolveRelease(manifest.releaseId, true);
  }

  private async install(
    manifest: ElectronRuntimeManifest,
    progress?: (state: RuntimeInstallProgress) => void
  ): Promise<void> {
    // Persist the selected pair before downloading either archive. A retry may
    // finish entirely from local verified archives without reaching the feed.
    await this.writeAcquisition(manifest);
    const releasePath = path.join(this.releasesPath, manifest.releaseId);
    if (!this.discardExistingRuntime) {
      try {
        await this.resolveRelease(manifest.releaseId, false);
        return;
      } catch {
        // A complete same-environment release is reusable; every other shape is replaced through staging.
      }
    }
    const stagingPath = path.join(this.stagingPath, `${manifest.releaseId}-${randomUUID()}`);
    await rm(stagingPath, { recursive: true, force: true });
    await mkdir(stagingPath, { recursive: true });
    await withStagingCleanup(async () => {
      await this.options.installRelease(manifest, stagingPath, progress);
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
    const pluginPath = path.join(releasePath, manifest.artifacts.requiredPlugin.target);
    const packageManagerBinPath = path.join(releasePath, "harness", "node_modules", ".bin");
    const packageManagerCliPath = path.join(releasePath, "harness", "node_modules", "pnpm", "bin", "pnpm.cjs");
    try {
      await Promise.all([
        access(dshBinPath),
        access(path.join(pluginPath, "package.json")),
        access(path.join(pluginPath, "lib", "index.js")),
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
    return { releaseId, releasePath, manifest, probation, dshBinPath, pluginPath, packageManagerBinPath, packageManagerCliPath };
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

  private async ensureDirectories(): Promise<void> {
    await mkdir(this.options.root, { recursive: true });
    await Promise.all([
      mkdir(this.releasesPath, { recursive: true }),
      rm(this.stagingPath, { recursive: true, force: true })
    ]);
    await mkdir(this.stagingPath, { recursive: true });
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
        return parseRuntimeInstallState(document, this.options.environment);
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

  private async writeState(state: RuntimeInstallState): Promise<void> {
    await writeDurableJson(this.statePath, state);
  }

  private async persistMigratedStateIfNeeded(state: RuntimeInstallState): Promise<void> {
    if (!this.stateNeedsPersistence) return;
    await this.writeState(state);
    this.stateNeedsPersistence = false;
  }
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


async function writeDurableJson(destination: string, value: unknown): Promise<void> {
  const temporaryPath = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporaryPath, destination);
  } finally {
    // Rename is the commit point; cleanup must never report it as a failed write.
    await rm(temporaryPath, {force:true}).catch(() => undefined);
  }
}
