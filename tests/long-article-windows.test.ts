import { describe, expect, it, vi } from "vitest";
import { LongArticleWindows } from "../src/long-article-windows.js";
const target = { accountKey: "prod:7", sourceKey: "chat:1", sourceRef: "signed-ref", displayName: "Product" };
function setup() {
  let scope = "runtime-1";
  const windows: any[] = [];
  const notify = vi.fn();
  const manager = new LongArticleWindows({
    scope: () => scope,
    create: () => {
      const handlers: Record<string, Function> = {};
      const window = { id: windows.length + 1, show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isMinimized: () => false,
        on: (name: string, fn: Function) => { handlers[name] = fn }, send: vi.fn(),
        close: vi.fn(() => { const event = { preventDefault: vi.fn() }; handlers.close?.(event); if (!event.preventDefault.mock.calls.length) handlers.closed?.() }),
        load: vi.fn(async () => {}), handlers };
      windows.push(window); return window;
    }, notify,
  });
  manager.setAccount(target.accountKey);
  return { manager, windows, notify, changeScope: () => { scope = "runtime-2" } };
}
describe("long article windows", () => {
  it("deduplicates by account and source key while retaining original target", async () => {
    const { manager, windows } = setup();
    await manager.open(target); await manager.open({ ...target, sourceRef: "new-ref" });
    expect(windows).toHaveLength(1); expect(windows[0].focus).toHaveBeenCalled();
    expect(manager.context(1)?.sourceRef).toBe("signed-ref");
  });
  it("rejects malformed and stale account targets", async () => {
    const { manager, windows } = setup();
    await expect(manager.open({ ...target, accountKey: "prod:8" })).rejects.toThrow();
    await expect(manager.open({ ...target, sourceRef: "" })).rejects.toThrow();
    expect(windows).toHaveLength(0);
  });
  it("invalidates on account change, including switching back", async () => {
    const { manager, windows, notify } = setup(); await manager.open(target);
    manager.setAccount("prod:8"); manager.setAccount(target.accountKey);
    expect(manager.isActive(1)).toBe(false);
    expect(windows[0].send).toHaveBeenCalledWith("invalidated", undefined);
    expect(manager.created(1, { itemUid: "record" })).toBe(false); expect(notify).not.toHaveBeenCalled();
  });
  it("rejects operations after runtime scope changes", async () => {
    const { manager, changeScope } = setup(); await manager.open(target); changeScope();
    expect(manager.isActive(1)).toBe(false);
  });
  it("blocks native close until renderer handles draft", async () => {
    const { manager, windows } = setup(); await manager.open(target);
    manager.ready(1); windows[0].close(); expect(manager.size).toBe(1);
    expect(windows[0].send).toHaveBeenCalledWith("request-close", undefined);
    manager.finishClose(1); expect(manager.size).toBe(0);
  });
  it("does not continue quit when editor cancels", async () => {
    const { manager } = setup(); await manager.open(target); const quit = vi.fn();
    manager.ready(1); expect(manager.requestQuit(quit)).toBe(true); manager.cancelClose();
    manager.finishClose(1); expect(quit).not.toHaveBeenCalled();
  });
  it("resumes quit only after all editors close", async () => {
    const { manager } = setup(); await manager.open(target); await manager.open({ ...target, sourceKey: "chat:2" });
    manager.ready(1); manager.ready(2); const quit = vi.fn(); manager.requestQuit(quit); manager.finishClose(1); expect(quit).not.toHaveBeenCalled();
    manager.finishClose(2); expect(quit).toHaveBeenCalledOnce();
  });
  it("allows closing a failed boot that never registered an editor", async () => {
    const { manager, windows } = setup(); await manager.open(target);
    windows[0].close(); expect(manager.size).toBe(0);
  });
  it("routes receipt with immutable target and refuses unknown senders", async () => {
    const { manager, notify } = setup(); await manager.open(target);
    expect(manager.created(99, { itemUid: "x" })).toBe(false);
    expect(manager.created(1, { itemUid: "x" })).toBe(true);
    expect(notify).toHaveBeenCalledWith({ ...target, item: { itemUid: "x" } });
  });
});

it("keeps existing articles separate from creation and deduplicates the same article", async () => {
 const { manager, windows } = setup();
 await manager.open(target);
 await manager.open({ ...target, article: { mode: 'existing', item: { itemUid: 'a' } } });
 await manager.open({ ...target, article: { mode: 'existing', item: { itemUid: 'b' } } });
 await manager.open({ ...target, article: { mode: 'existing', item: { itemUid: 'a' } } });
 expect(windows).toHaveLength(3);
 expect(manager.created(2, { itemUid: 'wrong' })).toBe(false);
 expect(manager.created(2, { itemUid: 'a' })).toBe(true);
});
it("never accepts write receipts from snapshots", async () => {
 const { manager } = setup();
 await manager.open({ ...target, article: { mode: 'snapshot', item: { itemUid: 'a' } } });
 expect(manager.created(1, { itemUid: 'a' })).toBe(false);
});

it('keeps location, library and article windows separate and reuses each browser surface', async () => {
  const { manager, windows } = setup();
  await manager.open(target);
  await manager.open({ ...target, surface: 'location' });
  await manager.open({ ...target, surface: 'library' });
  await manager.open({ ...target, surface: 'library' });
  expect(windows).toHaveLength(3);
  expect(windows[2].focus).toHaveBeenCalledOnce();
  expect(manager.created(2, { itemUid: 'record' })).toBe(false);
  expect(manager.created(3, { itemUid: 'record' })).toBe(false);
});
it('updates the existing location window with the newly requested day and keeps account invalidation permanent', async () => {
  const { manager, windows } = setup();
  const first = { ...target, surface: 'location', location: { initialDate: { bucketDate: '2026-10-25', timezone: 'Asia/Shanghai' } } };
  await manager.open(first);
  const next = { ...first, location: { initialDate: { bucketDate: '2026-10-26', timezone: 'Asia/Shanghai' } } };
  await manager.open(next);
  expect(windows).toHaveLength(1);
  expect(windows[0].send).toHaveBeenCalledWith('context-changed', next);
  expect(manager.context(1)).toEqual(next);
  manager.setAccount('prod:8'); manager.setAccount(target.accountKey);
  await manager.open(next);
  expect(windows).toHaveLength(2);
  expect(manager.isActive(1)).toBe(false);
});
it('rejects unsupported surfaces, mixed article contexts and oversized location payloads', async () => {
  const { manager, windows } = setup();
  for (const extra of [ { surface: 'unknown' }, { surface: 'library', article: { mode: 'existing', item: { itemUid: 'x' } } },
    { surface: 'location', location: { initialDate: { bucketDate: 'bad', timezone: 'UTC' } } },
    { surface: 'location', location: { initialLocation: { text: 'x'.repeat(70000) } } }, { location: {} } ]) {
    await expect(manager.open({ ...target, ...extra })).rejects.toThrow();
  }
  expect(windows).toHaveLength(0);
});
it('does not reuse a chat send draft for an automatically published library draft', async () => {
  const { manager, windows } = setup();
  await manager.open(target); await manager.open({ ...target, autoPublish: true });
  expect(windows).toHaveLength(2);
});

it('force-closes unresponsive ready windows after quitTimeoutMs without resetting on repeated quit', async () => {
  vi.useFakeTimers();
  try {
    const onQuitTimeout = vi.fn();
    const windows: any[] = [];
    const manager = new LongArticleWindows({
      scope: () => 'runtime-1',
      quitTimeoutMs: 100,
      onQuitTimeout,
      create: () => {
        const handlers: Record<string, Function> = {};
        const window = {
          id: windows.length + 1,
          show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isMinimized: () => false,
          on: (name: string, fn: Function) => { handlers[name] = fn; },
          send: vi.fn(),
          close: vi.fn(),
          destroy: vi.fn(() => handlers.closed?.()),
          load: vi.fn(async () => {}),
        };
        windows.push(window);
        return window;
      },
      notify: vi.fn(),
    });
    manager.setAccount(target.accountKey);
    await manager.open(target);
    manager.ready(1);
    const quit = vi.fn();

    expect(manager.requestQuit(quit)).toBe(true);
    await vi.advanceTimersByTimeAsync(60);
    // Repeated quit coalesces without resetting the timeout deadline.
    expect(manager.requestQuit(quit)).toBe(true);
    await vi.advanceTimersByTimeAsync(50);

    expect(onQuitTimeout).toHaveBeenCalledWith([1]);
    expect(windows[0].destroy).toHaveBeenCalledOnce();
    expect(manager.size).toBe(0);
    expect(quit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('cancels the quit timeout on cancelClose and closes immediately when request-close send throws', async () => {
  vi.useFakeTimers();
  try {
    const onQuitTimeout = vi.fn();
    const windows: any[] = [];
    const manager = new LongArticleWindows({
      scope: () => 'runtime-1',
      quitTimeoutMs: 100,
      onQuitTimeout,
      create: () => {
        const handlers: Record<string, Function> = {};
        const window = {
          id: windows.length + 1,
          show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isMinimized: () => false,
          on: (name: string, fn: Function) => { handlers[name] = fn; },
          send: vi.fn(),
          close: vi.fn(() => { const event = { preventDefault: vi.fn() }; handlers.close?.(event); if (!event.preventDefault.mock.calls.length) handlers.closed?.(); }),
          load: vi.fn(async () => {}),
        };
        windows.push(window);
        return window;
      },
      notify: vi.fn(),
    });
    manager.setAccount(target.accountKey);
    await manager.open(target);
    manager.ready(1);
    const quit = vi.fn();
    manager.requestQuit(quit);
    manager.cancelClose();
    await vi.advanceTimersByTimeAsync(200);
    expect(onQuitTimeout).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(manager.size).toBe(1);

    windows[0].send.mockImplementationOnce(() => { throw new Error('renderer dead'); });
    expect(manager.requestQuit(quit)).toBe(true);
    expect(manager.size).toBe(0);
    expect(quit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps responsive acknowledged editors open for user confirmation and force-closes if they later hang', async () => {
  vi.useFakeTimers();
  try {
    const onQuitTimeout = vi.fn();
    const onQuitWaiting = vi.fn();
    let responsive = true;
    const windows: any[] = [];
    const manager = new LongArticleWindows({
      scope: () => 'runtime-1',
      quitTimeoutMs: 100,
      onQuitTimeout,
      onQuitWaiting,
      probeResponsive: async () => responsive,
      create: () => {
        const handlers: Record<string, Function> = {};
        const window = {
          id: windows.length + 1,
          show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isMinimized: () => false,
          on: (name: string, fn: Function) => { handlers[name] = fn; },
          send: vi.fn(),
          close: vi.fn(),
          destroy: vi.fn(() => handlers.closed?.()),
          load: vi.fn(async () => {}),
        };
        windows.push(window);
        return window;
      },
      notify: vi.fn(),
    });
    manager.setAccount(target.accountKey);
    await manager.open(target);
    manager.ready(1);
    const quit = vi.fn();

    expect(manager.requestQuit(quit)).toBe(true);
    manager.markCloseAcknowledged(1);
    await vi.advanceTimersByTimeAsync(120);
    expect(onQuitWaiting).toHaveBeenCalledWith([1]);
    expect(onQuitTimeout).not.toHaveBeenCalled();
    expect(windows[0].destroy).not.toHaveBeenCalled();
    expect(manager.size).toBe(1);
    expect(quit).not.toHaveBeenCalled();

    // If the renderer later freezes and the user quits again, force-close kicks in.
    responsive = false;
    expect(manager.requestQuit(quit)).toBe(true);
    await vi.advanceTimersByTimeAsync(120);
    expect(onQuitTimeout).toHaveBeenCalledWith([1]);
    expect(windows[0].destroy).toHaveBeenCalledOnce();
    expect(manager.size).toBe(0);
    expect(quit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('blocks opening new windows during quit and restores opening after cancelClose without breaking active quit', async () => {
  vi.useFakeTimers();
  try {
    let quitting = false;
    const windows: any[] = [];
    const onQuitTimeout = vi.fn();
    let shouldFailLoad = false;
    const manager = new LongArticleWindows({
      scope: () => 'runtime-1',
      quitTimeoutMs: 100,
      onQuitTimeout,
      canOpen: () => !quitting,
      create: () => {
        const handlers: Record<string, Function> = {};
        const fail = shouldFailLoad;
        const window = {
          id: windows.length + 1,
          show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isMinimized: () => false,
          on: (name: string, fn: Function) => { handlers[name] = fn; },
          send: vi.fn(),
          close: vi.fn(() => handlers.closed?.()),
          destroy: vi.fn(() => handlers.closed?.()),
          load: vi.fn(async () => { if (fail) throw new Error('load failed'); }),
        };
        windows.push(window);
        return window;
      },
      notify: vi.fn(),
    });
    manager.setAccount(target.accountKey);
    await manager.open(target);
    manager.ready(1);
    const quit = vi.fn();
    manager.requestQuit(quit);
    await expect(manager.open({ ...target, sourceKey: 'chat:2' })).rejects.toThrow('正在退出');
    expect(windows).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120);
    expect(onQuitTimeout).toHaveBeenCalledWith([1]);
    expect(quit).toHaveBeenCalledOnce();

    // Also block opening while appQuitGuard is still draining conversation drafts.
    quitting = true;
    await expect(manager.open({ ...target, sourceKey: 'chat:3' })).rejects.toThrow('正在退出');
    quitting = false;
    shouldFailLoad = true;
    await expect(manager.open({ ...target, sourceKey: 'chat:4' })).rejects.toThrow('load failed');
    shouldFailLoad = false;
    await manager.open({ ...target, sourceKey: 'chat:5' });
    expect(manager.size).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('force-closes an unready window whose close() hangs while keeping a responsive acknowledged editor', async () => {
  vi.useFakeTimers();
  try {
    const onQuitTimeout = vi.fn();
    const onQuitWaiting = vi.fn();
    const windows: any[] = [];
    const manager = new LongArticleWindows({
      scope: () => 'runtime-1',
      quitTimeoutMs: 100,
      onQuitTimeout,
      onQuitWaiting,
      probeResponsive: async () => true,
      create: () => {
        const handlers: Record<string, Function> = {};
        const window = {
          id: windows.length + 1,
          show: vi.fn(), focus: vi.fn(), restore: vi.fn(), isMinimized: () => false,
          on: (name: string, fn: Function) => { handlers[name] = fn; },
          send: vi.fn(),
          close: vi.fn(), // hangs without emitting closed
          destroy: vi.fn(() => handlers.closed?.()),
          load: vi.fn(async () => {}),
        };
        windows.push(window);
        return window;
      },
      notify: vi.fn(),
    });
    manager.setAccount(target.accountKey);
    await manager.open(target); // window 1: ready & responsive
    manager.ready(1);
    await manager.open({ ...target, sourceKey: 'chat:2' }); // window 2: never ready, close hangs

    const quit = vi.fn();
    expect(manager.requestQuit(quit)).toBe(true);
    manager.markCloseAcknowledged(1);
    await vi.advanceTimersByTimeAsync(120);

    expect(onQuitTimeout).toHaveBeenCalledWith([2]);
    expect(windows[1].destroy).toHaveBeenCalledOnce();
    expect(onQuitWaiting).toHaveBeenCalledWith([1]);
    expect(windows[0].destroy).not.toHaveBeenCalled();
    expect(manager.size).toBe(1);
    expect(quit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
