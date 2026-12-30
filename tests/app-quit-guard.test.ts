import { afterEach, describe, expect, test, vi } from "vitest";
import { createAppQuitGuard } from "../src/app-quit-guard.js";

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

    guard.allowImmediateQuit();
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
    guard.allowImmediateQuit();
    guard.restoreGuardedQuit();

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

  test("continues bridge cleanup and exits even when stopHarness rejects instead of deadlocking", async () => {
    const stopHarness = vi.fn().mockRejectedValueOnce(new Error("draft save failed"));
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

  test("handles SIGTERM gracefully, tightens active quit deadline, and force-exits on repeated signal", async () => {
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

    await vi.advanceTimersByTimeAsync(210);
    expect(onHardTimeout).toHaveBeenCalledWith({ mode: "signal", signal: "SIGTERM" });
    expect(forceExit).toHaveBeenCalledWith("hard-timeout", "SIGTERM");

    // Repeated signal during an active shutdown forces immediate exit.
    guard.restoreGuardedQuit();
    forceExit.mockClear();
    guard.handleSignal("SIGTERM");
    guard.handleSignal("SIGTERM");
    expect(forceExit).toHaveBeenCalledWith("signal-repeated", "SIGTERM");
  });

  test("falls back to forceExit if quit() never triggers will-quit, and cancels fallback when notified", async () => {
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
    guard.notifyWillQuit();
    await vi.advanceTimersByTimeAsync(150);
    expect(forceExit).not.toHaveBeenCalled();

    guard.restoreGuardedQuit();
    quit.mockClear();
    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(150);
    expect(quit).toHaveBeenCalledOnce();
    expect(forceExit).toHaveBeenCalledWith("quit-fallback", undefined);
  });

  test("restoreGuardedQuit invalidates an in-flight shutdown so stale completion cannot call quit()", async () => {
    let releaseStop!: () => void;
    const quit = vi.fn();
    const guard = createAppQuitGuard({
      stopHarness: vi.fn(() => new Promise<void>(resolve => { releaseStop = resolve; })),
      closeDirectoryPicker: vi.fn(async () => undefined),
      quit,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    guard.restoreGuardedQuit();
    expect(guard.isQuitting()).toBe(false);
    releaseStop();
    await Promise.resolve();
    await Promise.resolve();
    expect(quit).not.toHaveBeenCalled();
  });
});
