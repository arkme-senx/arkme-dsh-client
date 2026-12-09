import { isElectronRuntimeReleaseId } from "./manifest.js";
import type { RuntimeEnvironment } from "./service-config.js";

export type RuntimeFailurePhase =
  | "manifest"
  | "download"
  | "verify"
  | "install"
  | "profile"
  | "harness-start"
  | "workspace-registration"
  | "plugin-health"
  | "unknown";

export type RuntimeFailureScope =
  | "artifact"
  | "network"
  | "environment"
  | "profile"
  | "workspace"
  | "user"
  | "unknown";

export interface RuntimeLaunchFailureInput {
  phase: RuntimeFailurePhase;
  scope: RuntimeFailureScope;
  code: string;
  reason: string;
  occurredAt: string;
}

export interface RuntimeLaunchFailure extends RuntimeLaunchFailureInput {
  releaseId: string;
  retryable: true;
  legacyUnclassified?: true;
}

export interface BadRuntimeRelease {
  releaseId: string;
  code: string;
  reason: string;
  failedAt: string;
}

export interface RuntimeInstallState {
  schemaVersion: 2;
  environment: RuntimeEnvironment;
  activeReleaseId?: string;
  previousReleaseId?: string;
  candidateReleaseId?: string;
  candidateAttemptedAt?: string;
  /**
   * True once `candidateReleaseId` passed Standalone Core validation under
   * `dshLazyMode` and is only awaiting a deferred Harness trial. Allows newer
   * plugin releases to supersede it while preserving `activeReleaseId` as the
   * verified full-Harness rollback baseline.
   */
  candidateStandaloneVerified?: boolean;
  /**
   * Previous lazy-deferred candidate still running in memory after a newer
   * candidate superseded it in `candidateReleaseId`. Kept referenced until the
   * newer candidate launches (or this release completes/fails Harness trial).
   */
  supersededCandidateReleaseId?: string;
  /** True once the user has installed the local DeepSeek Harness runtime at least once. */
  harnessProvisioned?: boolean;
  badReleases: BadRuntimeRelease[];
  deferredReleases: RuntimeLaunchFailure[];
  launchFailures: RuntimeLaunchFailure[];
  profileRecoveryAttempts?: Array<{releaseId: string; key: string}>;
  lastError?: { message: string; occurredAt: string };
}

interface LegacyRuntimeInstallState {
  schemaVersion: 1;
  activeReleaseId?: string;
  previousReleaseId?: string;
  pendingReleaseId?: string;
  probationReleaseId?: string;
  badReleases: Array<{ releaseId: string; reason: string; failedAt: string }>;
  lastError?: { message: string; occurredAt: string };
}

export function createEmptyRuntimeState(
  environment: RuntimeEnvironment = "prod"
): RuntimeInstallState {
  return {
    schemaVersion: 2,
    environment,
    badReleases: [],
    deferredReleases: [],
    launchFailures: []
  };
}

export function beginRuntimeCandidate(
  state: RuntimeInstallState,
  releaseId: string
): void {
  if (state.candidateReleaseId !== undefined) {
    throw new Error("An Electron runtime candidate is already pending validation");
  }
  if (state.activeReleaseId === releaseId) {
    throw new Error("The active Electron runtime release cannot also be a candidate");
  }
  state.candidateReleaseId = releaseId;
  delete state.candidateAttemptedAt;
  delete state.candidateStandaloneVerified;
}

export function supersedeDeferredRuntimeCandidate(
  state: RuntimeInstallState,
  releaseId: string
): string | undefined {
  if (state.activeReleaseId === releaseId) {
    throw new Error("The active Electron runtime release cannot also be a candidate");
  }
  const previousCandidate = state.candidateReleaseId;
  if (previousCandidate !== undefined && (state.candidateStandaloneVerified !== true || state.candidateAttemptedAt !== undefined)) {
    throw new Error("An Electron runtime candidate is already pending validation");
  }
  if (previousCandidate !== undefined && previousCandidate !== releaseId) {
    state.supersededCandidateReleaseId = previousCandidate;
  }
  state.candidateReleaseId = releaseId;
  delete state.candidateAttemptedAt;
  delete state.candidateStandaloneVerified;
  return previousCandidate;
}

export function completeSupersededRuntimeRelease(
  state: RuntimeInstallState,
  releaseId: string
): void {
  if (state.activeReleaseId === releaseId) {
    if (state.supersededCandidateReleaseId === releaseId) {
      delete state.supersededCandidateReleaseId;
    }
    return;
  }
  if (state.candidateReleaseId === releaseId) {
    completeRuntimeCandidate(state);
    return;
  }
  if (state.supersededCandidateReleaseId !== releaseId) {
    throw new Error("Expected Electron runtime release is not pending validation");
  }
  if (state.activeReleaseId === undefined) delete state.previousReleaseId;
  else state.previousReleaseId = state.activeReleaseId;
  state.activeReleaseId = releaseId;
  delete state.supersededCandidateReleaseId;
  state.badReleases = state.badReleases.filter(item => item.releaseId !== releaseId);
  state.deferredReleases = state.deferredReleases.filter(item => item.releaseId !== releaseId);
  delete state.lastError;
}

export function markRuntimeCandidateAttempted(
  state: RuntimeInstallState,
  attemptedAt: string
): void {
  if (state.candidateReleaseId === undefined) {
    throw new Error("No Electron runtime candidate is awaiting validation");
  }
  state.candidateAttemptedAt = attemptedAt;
}

export function completeRuntimeCandidate(state: RuntimeInstallState): string {
  const candidate = state.candidateReleaseId;
  if (candidate === undefined) {
    throw new Error("No Electron runtime candidate is awaiting validation");
  }
  if (state.activeReleaseId === undefined) delete state.previousReleaseId;
  else state.previousReleaseId = state.activeReleaseId;
  state.activeReleaseId = candidate;
  delete state.candidateReleaseId;
  delete state.candidateAttemptedAt;
  delete state.candidateStandaloneVerified;
  delete state.supersededCandidateReleaseId;
  state.badReleases = state.badReleases.filter(item => item.releaseId !== candidate);
  state.deferredReleases = state.deferredReleases.filter(item => item.releaseId !== candidate);
  delete state.lastError;
  return candidate;
}

export function rollbackRuntimeCandidate(
  state: RuntimeInstallState,
  failure: RuntimeLaunchFailureInput
): string {
  const candidate = state.candidateReleaseId;
  if (candidate === undefined) {
    throw new Error("No Electron runtime candidate is awaiting validation");
  }
  const record: RuntimeLaunchFailure = {
    releaseId: candidate,
    ...failure,
    retryable: true
  };
  delete state.candidateReleaseId;
  delete state.candidateAttemptedAt;
  delete state.candidateStandaloneVerified;
  delete state.supersededCandidateReleaseId;
  state.deferredReleases = [
    ...state.deferredReleases.filter(item => item.releaseId !== candidate),
    record
  ].slice(-20);
  state.launchFailures = [...state.launchFailures, record].slice(-50);
  state.lastError = { message: failure.reason, occurredAt: failure.occurredAt };
  return candidate;
}

export function quarantineRuntimeRelease(
  state: RuntimeInstallState,
  releaseId: string,
  failure: Omit<BadRuntimeRelease, "releaseId">
): void {
  state.badReleases = [
    ...state.badReleases.filter(item => item.releaseId !== releaseId),
    { releaseId, ...failure }
  ].slice(-20);
  state.deferredReleases = state.deferredReleases.filter(item => item.releaseId !== releaseId);
  if (state.candidateReleaseId === releaseId) delete state.candidateReleaseId;
  if (state.supersededCandidateReleaseId === releaseId) delete state.supersededCandidateReleaseId;
  if (state.candidateReleaseId === undefined) {
    delete state.candidateAttemptedAt;
    delete state.candidateStandaloneVerified;
  }
  if (state.activeReleaseId === releaseId) delete state.activeReleaseId;
  state.lastError = { message: failure.reason, occurredAt: failure.failedAt };
}

export function recordRuntimeLaunchFailure(
  state: RuntimeInstallState,
  releaseId: string,
  failure: RuntimeLaunchFailureInput
): void {
  const record: RuntimeLaunchFailure = {
    releaseId,
    ...failure,
    retryable: true
  };
  state.launchFailures = [...state.launchFailures, record].slice(-50);
  state.lastError = { message: failure.reason, occurredAt: failure.occurredAt };
}

export function parseRuntimeInstallState(
  value: unknown,
  expectedEnvironment: RuntimeEnvironment = "prod"
): RuntimeInstallState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Electron runtime state must be an object");
  }
  const state = value as Record<string, unknown>;
  if (state.schemaVersion === 1) {
    return migrateLegacyRuntimeInstallState(state, expectedEnvironment);
  }
  if (state.schemaVersion !== 2) {
    throw new Error("Electron runtime state schema is unsupported");
  }
  if (state.environment !== expectedEnvironment) {
    throw new Error(
      `Electron runtime state environment mismatch: expected ${expectedEnvironment}, received ${String(state.environment)}`
    );
  }
  validateReleaseIds(state, [
    "activeReleaseId",
    "previousReleaseId",
    "candidateReleaseId",
    "supersededCandidateReleaseId"
  ]);
  if (
    state.candidateAttemptedAt !== undefined
    && (typeof state.candidateAttemptedAt !== "string" || state.candidateReleaseId === undefined)
  ) {
    throw new Error("Electron runtime state contains an invalid candidate attempt");
  }
  if (
    state.candidateStandaloneVerified !== undefined
    && (typeof state.candidateStandaloneVerified !== "boolean" || state.candidateReleaseId === undefined)
  ) {
    throw new Error("Electron runtime state contains an invalid candidateStandaloneVerified flag");
  }
  if (state.harnessProvisioned !== undefined && typeof state.harnessProvisioned !== "boolean") {
    throw new Error("Electron runtime state contains an invalid harnessProvisioned flag");
  }
  validateStateArrays(state);
  if (state.profileRecoveryAttempts !== undefined) {
    if (!Array.isArray(state.profileRecoveryAttempts) || state.profileRecoveryAttempts.length > 20) {
      throw new Error("Invalid Profile recovery attempts");
    }
    for (const attempt of state.profileRecoveryAttempts) {
      if (attempt === null || typeof attempt !== "object"
        || !isElectronRuntimeReleaseId(attempt.releaseId)
        || typeof attempt.key !== "string" || !/^[a-f0-9]{64}$/.test(attempt.key)) {
        throw new Error("Invalid Profile recovery attempt");
      }
    }
  }
  return state as unknown as RuntimeInstallState;
}

function migrateLegacyRuntimeInstallState(
  value: Record<string, unknown>,
  environment: RuntimeEnvironment
): RuntimeInstallState {
  validateReleaseIds(value, [
    "activeReleaseId",
    "previousReleaseId",
    "pendingReleaseId",
    "probationReleaseId"
  ]);
  if (!Array.isArray(value.badReleases)) {
    throw new Error("Electron runtime state schema is unsupported");
  }
  const legacy = value as unknown as LegacyRuntimeInstallState;
  const migrated = createEmptyRuntimeState(environment);
  if (legacy.probationReleaseId !== undefined) {
    if (legacy.previousReleaseId !== undefined) migrated.activeReleaseId = legacy.previousReleaseId;
    migrated.candidateReleaseId = legacy.probationReleaseId;
    migrated.candidateAttemptedAt = "1970-01-01T00:00:00.000Z";
  } else {
    if (legacy.activeReleaseId !== undefined) migrated.activeReleaseId = legacy.activeReleaseId;
    if (legacy.previousReleaseId !== undefined) migrated.previousReleaseId = legacy.previousReleaseId;
    if (legacy.pendingReleaseId !== undefined) migrated.candidateReleaseId = legacy.pendingReleaseId;
  }
  for (const item of legacy.badReleases) {
    validateReleaseRecord(item);
    const record: RuntimeLaunchFailure = {
      releaseId: item.releaseId,
      phase: "unknown",
      scope: "unknown",
      code: "LEGACY_UNCLASSIFIED",
      reason: item.reason,
      occurredAt: item.failedAt,
      retryable: true,
      legacyUnclassified: true
    };
    migrated.deferredReleases.push(record);
    migrated.launchFailures.push(record);
  }
  if (legacy.lastError !== undefined) migrated.lastError = legacy.lastError;
  return migrated;
}

function validateStateArrays(state: Record<string, unknown>): void {
  if (
    !Array.isArray(state.badReleases)
    || !Array.isArray(state.deferredReleases)
    || !Array.isArray(state.launchFailures)
  ) {
    throw new Error("Electron runtime state schema is unsupported");
  }
  for (const item of state.badReleases) validateReleaseRecord(item);
  for (const item of [...state.deferredReleases, ...state.launchFailures]) {
    validateReleaseRecord(item);
    if ((item as { retryable?: unknown }).retryable !== true) {
      throw new Error("Electron runtime state contains an invalid failure record");
    }
  }
}

function validateReleaseIds(
  state: Record<string, unknown>,
  keys: string[]
): void {
  for (const key of keys) {
    const releaseId = state[key];
    if (releaseId !== undefined && (
      typeof releaseId !== "string" || !isElectronRuntimeReleaseId(releaseId)
    )) {
      throw new Error("Electron runtime state contains an invalid release id");
    }
  }
}

function validateReleaseRecord(value: unknown): void {
  if (
    value === null
    || typeof value !== "object"
    || !isElectronRuntimeReleaseId((value as { releaseId?: unknown }).releaseId)
  ) {
    throw new Error("Electron runtime state contains an invalid release id");
  }
}
