export type AppQuitMode = "quit" | "signal";
export type AppQuitSignal = "SIGTERM" | "SIGINT";

export interface AppQuitContext {
  mode: AppQuitMode;
  signal?: AppQuitSignal;
}

export interface AppQuitEvent {
  preventDefault(): void;
}

export interface AppQuitGuard {
  allowImmediateQuit(): void;
  restoreGuardedQuit(): void;
  isQuitting(): boolean;
  notifyWillQuit(): void;
  handleBeforeQuit(event: AppQuitEvent): void;
  handleSignal(signal: AppQuitSignal): void;
}

const DEFAULT_QUIT_HARD_TIMEOUT_MS = 15_000;
const DEFAULT_SIGNAL_HARD_TIMEOUT_MS = 8_500;
const DEFAULT_CLEANUP_STEP_TIMEOUT_MS = 1_500;
const DEFAULT_BADGE_STEP_TIMEOUT_MS = 1_000;

async function runBoundedStep(
  fn: () => Promise<void> | void,
  timeoutMs: number,
  onError?: (error: unknown) => void
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Quit cleanup step timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs);
        timer.unref?.();
      })
    ]);
  } catch (error) {
    onError?.(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createAppQuitGuard(options: {
  stopHarness: (context: AppQuitContext) => Promise<void>;
  closeDirectoryPicker: () => Promise<void> | void;
  closeDesktopCapabilities?: () => Promise<void> | void;
  clearNativeBadge?: () => Promise<void> | void;
  quit: () => void;
  forceExit?: (reason: "hard-timeout" | "signal-repeated" | "signal-after-complete" | "quit-fallback", signal?: AppQuitSignal) => void;
  onStopError?: (error: unknown, context: AppQuitContext) => void;
  onCloseError?: (error: unknown) => void;
  onDesktopCapabilitiesCloseError?: (error: unknown) => void;
  onBadgeClearError?: (error: unknown) => void;
  onHardTimeout?: (context: AppQuitContext) => void;
  onSignalInterrupt?: (signal: AppQuitSignal) => void;
  onComplete?: (context: AppQuitContext) => void;
  hardTimeoutMs?: number;
  signalHardTimeoutMs?: number;
  stepTimeoutMs?: number;
  badgeTimeoutMs?: number;
  quitFallbackMs?: number;
}): AppQuitGuard {
  const hardTimeoutMs = options.hardTimeoutMs ?? DEFAULT_QUIT_HARD_TIMEOUT_MS;
  const signalHardTimeoutMs = options.signalHardTimeoutMs ?? DEFAULT_SIGNAL_HARD_TIMEOUT_MS;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_CLEANUP_STEP_TIMEOUT_MS;
  const badgeTimeoutMs = options.badgeTimeoutMs ?? DEFAULT_BADGE_STEP_TIMEOUT_MS;

  let phase: "idle" | "shutting-down" | "complete" = "idle";
  let immediateQuitAllowed = false;
  let shutdownToken = 0;
  let shutdownStartedAtMs = 0;
  let signalInterruptCount = 0;
  let hardTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let quitFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let finalized = false;

  const clearTimers = (): void => {
    if (hardTimeoutTimer !== undefined) {
      clearTimeout(hardTimeoutTimer);
      hardTimeoutTimer = undefined;
    }
    if (quitFallbackTimer !== undefined) {
      clearTimeout(quitFallbackTimer);
      quitFallbackTimer = undefined;
    }
  };

  const triggerForceExit = (
    reason: "hard-timeout" | "signal-repeated" | "signal-after-complete" | "quit-fallback",
    signal?: AppQuitSignal
  ): void => {
    clearTimers();
    phase = "complete";
    finalized = true;
    if (options.forceExit) {
      options.forceExit(reason, signal);
    } else {
      options.quit();
    }
  };

  const scheduleHardTimeout = (context: AppQuitContext, delayMs: number): void => {
    if (hardTimeoutTimer !== undefined) clearTimeout(hardTimeoutTimer);
    const token = shutdownToken;
    hardTimeoutTimer = setTimeout(() => {
      hardTimeoutTimer = undefined;
      if (token !== shutdownToken || finalized) return;
      options.onHardTimeout?.(context);
      triggerForceExit("hard-timeout", context.signal);
    }, Math.max(0, delayMs));
    hardTimeoutTimer.unref?.();
  };

  const startShutdown = (mode: AppQuitMode, signal?: AppQuitSignal): void => {
    const context: AppQuitContext = signal === undefined ? { mode } : { mode, signal };
    const token = ++shutdownToken;
    phase = "shutting-down";
    finalized = false;
    shutdownStartedAtMs = Date.now();
    signalInterruptCount = mode === "signal" ? 1 : 0;
    const budgetMs = mode === "signal" ? signalHardTimeoutMs : hardTimeoutMs;
    scheduleHardTimeout(context, budgetMs);

    void (async () => {
      // Stop Harness & flush drafts with bounded time; never abort quit on failure or timeout.
      try {
        await options.stopHarness(context);
      } catch (error) {
        if (token === shutdownToken && !finalized) {
          options.onStopError?.(error, context);
        }
      }
      if (token !== shutdownToken || finalized) return;

      await runBoundedStep(options.closeDirectoryPicker, stepTimeoutMs, options.onCloseError);
      if (token !== shutdownToken || finalized) return;

      if (options.closeDesktopCapabilities) {
        await runBoundedStep(
          options.closeDesktopCapabilities,
          stepTimeoutMs,
          options.onDesktopCapabilitiesCloseError
        );
        if (token !== shutdownToken || finalized) return;
      }

      if (options.clearNativeBadge) {
        await runBoundedStep(options.clearNativeBadge, badgeTimeoutMs, options.onBadgeClearError);
        if (token !== shutdownToken || finalized) return;
      }

      clearTimers();
      phase = "complete";
      finalized = true;
      options.onComplete?.(context);
      options.quit();
      if (options.quitFallbackMs !== undefined && options.quitFallbackMs >= 0) {
        quitFallbackTimer = setTimeout(() => {
          quitFallbackTimer = undefined;
          if (token !== shutdownToken) return;
          triggerForceExit("quit-fallback", context.signal);
        }, options.quitFallbackMs);
        quitFallbackTimer.unref?.();
      }
    })();
  };

  return {
    allowImmediateQuit(): void {
      clearTimers();
      immediateQuitAllowed = true;
      phase = "complete";
      finalized = true;
    },

    restoreGuardedQuit(): void {
      clearTimers();
      shutdownToken += 1;
      immediateQuitAllowed = false;
      phase = "idle";
      finalized = false;
      signalInterruptCount = 0;
    },

    isQuitting(): boolean {
      return phase === "shutting-down" || phase === "complete";
    },

    notifyWillQuit(): void {
      if (quitFallbackTimer !== undefined) {
        clearTimeout(quitFallbackTimer);
        quitFallbackTimer = undefined;
      }
    },

    handleBeforeQuit(event: AppQuitEvent): void {
      if (immediateQuitAllowed || phase === "complete") return;
      event.preventDefault();
      if (phase === "shutting-down") return;
      startShutdown("quit");
    },

    handleSignal(signal: AppQuitSignal): void {
      if (immediateQuitAllowed || phase === "complete") {
        triggerForceExit("signal-after-complete", signal);
        return;
      }
      if (phase === "shutting-down") {
        if (signalInterruptCount > 0) {
          triggerForceExit("signal-repeated", signal);
          return;
        }
        signalInterruptCount = 1;
        const nextContext: AppQuitContext = { mode: "signal", signal };
        options.onSignalInterrupt?.(signal);
        const remaining = Math.min(
          signalHardTimeoutMs,
          Math.max(0, shutdownStartedAtMs + signalHardTimeoutMs - Date.now())
        );
        scheduleHardTimeout(nextContext, remaining);
        return;
      }
      startShutdown("signal", signal);
    }
  };
}
