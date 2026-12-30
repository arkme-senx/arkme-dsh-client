import { afterEach, describe, expect, test, vi } from "vitest";
import { AppQuitCancelledError, createAppQuitGuard } from "../src/app-quit-guard.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createAppQuitGuard", () => {
  test("allows updater-driven quitAndInstall after the app update flow prepared shutdown", () => {
    const stopHarness = vi.fn(async () => undefined);
    const closeDirectoryPicker = vi.fn(async () => undefined);
    const quit = vi.fn();
    const guard = createAppQuitGuard({ stopHarness, closeDirectoryPicker, quit });
    const event = { preventDefault: vi.fn() };

    expect(guard.allowImmediateQuit()).toBe(true);
    guard.handleBeforeQuit(event);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(stopHarness).not.toHaveBeenCalled();
    expect(closeDirectoryPicker).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  test("restores guarded quit if launching the updater fails synchronously", async () => {
    const stopHarness = vi.fn(async () => undefined);
    const quit = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness,
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
    });
    expect(guard.allowImmediateQuit()).toBe(true);
    expect(guard.restoreGuardedQuit()).toBe(true);

    const event = { preventDefault: vi.fn() };
    guard.handleBeforeQuit(event);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(stopHarness).toHaveBeenCalledWith({ mode: "quit" });
  });

  test("normal quit waits for Harness shutdown and then resumes app quit", async () => {
    const stopHarness = vi.fn(async () => undefined);
    const closeDirectoryPicker = vi.fn(async () => undefined);
    const onComplete = vi.fn();
    const quit = vi.fn();
    const guard = createAppQuitGuard({ stopHarness, closeDirectoryPicker, onComplete, quit });
    const event = { preventDefault: vi.fn() };

    guard.handleBeforeQuit(event);
    expect(guard.isQuitting()).toBe(true);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(stopHarness).toHaveBeenCalledWith({ mode: "quit" });
    expect(closeDirectoryPicker).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledWith({ mode: "quit" });
  });

  test("preserves windows and bridges on AppQuitCancelledError during ordinary quit, then allows retry", async () => {
    const stopHarness = vi.fn()
      .mockRejectedValueOnce(new AppQuitCancelledError("draft save failed"))
      .mockResolvedValueOnce(undefined);
    const closeDirectoryPicker = vi.fn(async () => undefined);
    const quit = vi.fn();
    const onStopError = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness,
      closeDirectoryPicker,
      quit,
      onStopError,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(onStopError).toHaveBeenCalledOnce());
    expect(guard.isQuitting()).toBe(false);
    expect(closeDirectoryPicker).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
    expect(stopHarness).toHaveBeenCalledTimes(2);
    expect(closeDirectoryPicker).toHaveBeenCalledOnce();
  });

  test("continues bridge cleanup and exits on non-cancellation stop failure or when SIGTERM interrupts", async () => {
    const stopHarness = vi.fn().mockRejectedValueOnce(new Error("harness hang"));
    const closeDirectoryPicker = vi.fn(async () => undefined);
    const closeDesktopCapabilities = vi.fn(async () => undefined);
    const clearNativeBadge = vi.fn();
    const quit = vi.fn();
    const onStopError = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness,
      closeDirectoryPicker,
      closeDesktopCapabilities,
      clearNativeBadge,
      quit,
      onStopError
    });

    const firstEvent = { preventDefault: vi.fn() };
    guard.handleBeforeQuit(firstEvent);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());

    expect(firstEvent.preventDefault).toHaveBeenCalledOnce();
    expect(onStopError).toHaveBeenCalledWith(expect.any(Error), { mode: "quit" });
    expect(closeDirectoryPicker).toHaveBeenCalledOnce();
    expect(closeDesktopCapabilities).toHaveBeenCalledOnce();
    expect(clearNativeBadge).toHaveBeenCalledOnce();

    // Subsequent before-quit after shutdown completes passes straight through.
    const finalEvent = { preventDefault: vi.fn() };
    guard.handleBeforeQuit(finalEvent);
    expect(finalEvent.preventDefault).not.toHaveBeenCalled();

    // SIGTERM upgrades an in-flight quit so even AppQuitCancelledError re-runs stopHarness in signal mode and exits.
    let rejectStop!: (error: unknown) => void;
    const quit2 = vi.fn();
    const close2 = vi.fn(async () => undefined);
    const stop2 = vi.fn((context: { mode: string }) => context.mode === "signal"
      ? Promise.resolve()
      : new Promise<void>((_resolve, reject) => { rejectStop = reject; }));
    const guard2 = createAppQuitGuard({
      stopHarness: stop2,
      closeDirectoryPicker: close2,
      quit: quit2,
    });
    guard2.handleBeforeQuit({ preventDefault: vi.fn() });
    guard2.handleSignal("SIGTERM");
    rejectStop(new AppQuitCancelledError("draft save failed"));
    await vi.waitFor(() => expect(quit2).toHaveBeenCalledOnce());
    expect(stop2).toHaveBeenLastCalledWith({ mode: "signal", signal: "SIGTERM" });
    expect(close2).toHaveBeenCalledOnce();
  });

  test("coalesces repeated before-quit events while Harness shutdown is pending", async () => {
    let releaseStop!: () => void;
    const stopHarness = vi.fn(async () => {
      await new Promise<void>(resolve => { releaseStop = resolve; });
    });
    const closeDirectoryPicker = vi.fn(async () => undefined);
    const quit = vi.fn();
    const guard = createAppQuitGuard({ stopHarness, closeDirectoryPicker, quit });
    const firstEvent = { preventDefault: vi.fn() };
    const duplicateEvent = { preventDefault: vi.fn() };

    guard.handleBeforeQuit(firstEvent);
    guard.handleBeforeQuit(duplicateEvent);

    expect(stopHarness).toHaveBeenCalledOnce();
    expect(firstEvent.preventDefault).toHaveBeenCalledOnce();
    expect(duplicateEvent.preventDefault).toHaveBeenCalledOnce();
    releaseStop();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
    expect(closeDirectoryPicker).toHaveBeenCalledOnce();
  });

  test("closes both bridges and clears the native badge even when an earlier cleanup fails or hangs", async () => {
    vi.useFakeTimers();
    const closeDesktopCapabilities = vi.fn(async () => undefined);
    const clearNativeBadge = vi.fn();
    const quit = vi.fn();
    const onCloseError = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness: vi.fn(async () => undefined),
      closeDirectoryPicker: vi.fn(() => new Promise<void>(() => undefined)),
      closeDesktopCapabilities,
      clearNativeBadge,
      quit,
      onCloseError,
      stepTimeoutMs: 50,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(60);

    expect(onCloseError).toHaveBeenCalledOnce();
    expect(closeDesktopCapabilities).toHaveBeenCalledOnce();
    expect(clearNativeBadge).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  test("triggers hard timeout forceExit when stopHarness hangs forever", async () => {
    vi.useFakeTimers();
    const onHardTimeout = vi.fn();
    const forceExit = vi.fn();
    const quit = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness: vi.fn(() => new Promise<void>(() => undefined)),
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
      forceExit,
      onHardTimeout,
      hardTimeoutMs: 100,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(110);

    expect(onHardTimeout).toHaveBeenCalledWith({ mode: "quit" });
    expect(forceExit).toHaveBeenCalledWith("hard-timeout", undefined);
    expect(quit).not.toHaveBeenCalled();
  });

  test("handles SIGTERM gracefully, ignores update rollback/handoff during shutdown, and force-exits on repeated signal", async () => {
    vi.useFakeTimers();
    const onSignalInterrupt = vi.fn();
    const onHardTimeout = vi.fn();
    const forceExit = vi.fn();
    const quit = vi.fn();
    const stopHarness = vi.fn(() => new Promise<void>(() => undefined));
    const guard = createAppQuitGuard({
      stopHarness,
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
      forceExit,
      onSignalInterrupt,
      onHardTimeout,
      hardTimeoutMs: 10_000,
      signalHardTimeoutMs: 200,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    guard.handleSignal("SIGTERM");
    expect(onSignalInterrupt).toHaveBeenCalledWith("SIGTERM");
    // Updater handoff or rollback must never cancel an in-flight SIGTERM shutdown.
    expect(guard.allowImmediateQuit()).toBe(false);
    expect(guard.restoreGuardedQuit()).toBe(false);

    await vi.advanceTimersByTimeAsync(210);
    expect(onHardTimeout).toHaveBeenCalledWith({ mode: "signal", signal: "SIGTERM" });
    expect(forceExit).toHaveBeenCalledWith("hard-timeout", "SIGTERM");

    const repeatedForceExit = vi.fn();
    const guardRepeated = createAppQuitGuard({
      stopHarness,
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit: vi.fn(),
      forceExit: repeatedForceExit,
    });
    guardRepeated.handleSignal("SIGTERM");
    guardRepeated.handleSignal("SIGTERM");
    expect(repeatedForceExit).toHaveBeenCalledWith("signal-repeated", "SIGTERM");
  });

  test("respects beforeunload cancellation in ordinary quit but still force-exits in signal mode or when fallback triggers", async () => {
    vi.useFakeTimers();
    const forceExit = vi.fn();
    const quit = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness: vi.fn(async () => undefined),
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
      forceExit,
      quitFallbackMs: 100,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(20);
    expect(quit).toHaveBeenCalledOnce();
    expect(guard.notifyBeforeUnloadPrevented()).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(forceExit).not.toHaveBeenCalled();

    const sigForceExit = vi.fn();
    const sigQuit = vi.fn();
    const sigGuard = createAppQuitGuard({
      stopHarness: vi.fn(async () => undefined),
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit: sigQuit,
      forceExit: sigForceExit,
      quitFallbackMs: 100,
    });
    sigGuard.handleSignal("SIGTERM");
    await vi.advanceTimersByTimeAsync(20);
    expect(sigQuit).toHaveBeenCalledOnce();
    expect(sigGuard.notifyBeforeUnloadPrevented()).toBe(false);
    await vi.advanceTimersByTimeAsync(120);
    expect(sigForceExit).toHaveBeenCalledWith("quit-fallback", "SIGTERM");
  });

  test("restoreGuardedQuit after updater immediate-quit handoff keeps stale state isolated", async () => {
    let releaseStop!: () => void;
    const quit = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness: vi.fn(() => new Promise<void>(resolve => { releaseStop = resolve; })),
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
    });

    expect(guard.allowImmediateQuit()).toBe(true);
    expect(guard.restoreGuardedQuit()).toBe(true);
    expect(guard.isQuitting()).toBe(false);
    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    expect(guard.restoreGuardedQuit()).toBe(false);
    releaseStop();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  });

  test("rejects updater handoff and rollback after SIGTERM enters complete before will-quit", async () => {
    vi.useFakeTimers();
    const quit = vi.fn();
    const forceExit = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness: vi.fn(async () => undefined),
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
      forceExit,
      quitFallbackMs: 120,
    });

    guard.handleSignal("SIGTERM");
    await vi.advanceTimersByTimeAsync(10);
    expect(quit).toHaveBeenCalledOnce();
    expect(guard.allowImmediateQuit()).toBe(false);
    expect(guard.restoreGuardedQuit()).toBe(false);

    await vi.advanceTimersByTimeAsync(130);
    expect(forceExit).toHaveBeenCalledWith("quit-fallback", "SIGTERM");
  });

  test("re-runs stopHarness in signal mode when SIGTERM interrupts a cancelled ordinary quit preflight", async () => {
    let rejectQuitStop!: (error: Error) => void;
    const stopCalls: Array<{ mode: string; signal?: string }> = [];
    const quit = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness: context => {
        stopCalls.push(context);
        if (context.mode === "quit") {
          return new Promise<void>((_resolve, reject) => { rejectQuitStop = reject; });
        }
        return Promise.resolve();
      },
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    expect(guard.getMode()).toBe("quit");
    guard.handleSignal("SIGTERM");
    expect(guard.getMode()).toBe("signal");
    rejectQuitStop(new AppQuitCancelledError("active submission"));

    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
    expect(stopCalls).toEqual([
      { mode: "quit" },
      { mode: "signal", signal: "SIGTERM" },
    ]);
  });
});
