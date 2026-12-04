import { archiveFailureDiagnostic } from "./archive-diagnostics.js";
// Only fixed error codes and syscall names enter startup telemetry; never paths/messages.
function errorFields(error: unknown): Record<string, string> {
  const value = error as { code?: unknown; syscall?: unknown } | null;
  const codes = ["ENOTEMPTY", "EBUSY", "EPERM", "EACCES", "ENOENT", "ENOSPC", "EIO"];
  const calls = ["rmdir", "unlink", "rename", "open", "mkdir", "stat"];
  return {
    code: typeof value?.code === "string" && codes.includes(value.code) ? value.code : "other",
    syscall: typeof value?.syscall === "string" && calls.includes(value.syscall) ? value.syscall : "other"
  };
}
export async function withStagingCleanup(operation: () => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
  let primary: unknown;
  let failed = false;
  try { await operation(); }
  catch (error) { failed = true; primary = error; throw error; }
  finally {
    const started = Date.now();
    try { await cleanup(); }
    catch (error) {
      // Preserve existing error identity/message and failure policy, adding bounded safe context.
      try {
        if (error instanceof Error) {
          const diagnostic = JSON.stringify({ operation: "staging-cleanup", elapsedMs: Date.now() - started,
            operationFailed: failed, primary: failed ? errorFields(primary) : null, cleanup: errorFields(error) });
          error.stack = `${archiveFailureDiagnostic(primary) ? archiveFailureDiagnostic(primary) + "\n" : ""}${error.name}: ${error.message}\n[runtime-cleanup] ${diagnostic}\n${error.stack ?? ""}`;
        }
      } catch { /* Diagnostics must not replace the cleanup error. */ }
      throw error;
    }
  }
}
