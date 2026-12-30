export interface LongArticleTarget {
  accountKey: string;
  sourceKey: string;
  sourceRef: string;
  displayName: string;
  surface?: "location" | "library";
  location?: { initialDate?: { bucketDate: string; timezone: string }; initialLocation?: Record<string, unknown> };
  autoPublish?: boolean;
  article?: { mode: "existing" | "snapshot"; item: { itemUid: string; [key: string]: unknown } };
}
export interface ArticleWindow {
  id: number;
  show(): void;
  focus(): void;
  restore(): void;
  isMinimized(): boolean;
  close(): void;
  destroy?(): void;
  load(): Promise<void>;
  send(event: string, value?: unknown): void;
  on(event: "close", listener: (event: { preventDefault(): void }) => void): void;
  on(event: "closed", listener: () => void): void;
}
const DEFAULT_LONG_ARTICLE_QUIT_TIMEOUT_MS = 5_000;
interface Entry {
  target: LongArticleTarget;
  scope: string;
  window: ArticleWindow;
  invalidated: boolean;
  closing: boolean;
  published: boolean;
  ready: boolean;
  closeAcknowledged: boolean;
}
export class LongArticleWindows {
  private entries = new Map<number, Entry>();
  private account: string | null = null;
  private quit: (() => void) | undefined;
  private quitTimer: ReturnType<typeof setTimeout> | undefined;
  private quitAttemptToken = 0;
  private quitRequestedIds = new Set<number>();
  private readonly quitTimeoutMs: number;
  constructor(private readonly ports: {
    scope(): string;
    create(target: LongArticleTarget): ArticleWindow;
    notify(value: LongArticleTarget & { item: unknown }): void;
    quitTimeoutMs?: number;
    onQuitTimeout?: (windowIds: number[]) => void;
    onQuitWaiting?: (windowIds: number[]) => void;
    probeResponsive?: (id: number) => Promise<boolean>;
    canOpen?: () => boolean;
  }) {
    this.quitTimeoutMs = ports.quitTimeoutMs ?? DEFAULT_LONG_ARTICLE_QUIT_TIMEOUT_MS;
  }
  get size(): number { return this.entries.size; }
  setAccount(account: string | null): void {
    this.account = account;
    for (const entry of this.entries.values()) {
      if (entry.target.accountKey !== account && !entry.invalidated) {
        entry.invalidated = true;
        entry.window.send("invalidated", undefined);
      }
    }
  }
  async open(value: unknown): Promise<void> {
    if (!value || typeof value !== "object") throw new Error("Invalid article target");
    const raw = value as Record<string, unknown>;
    for (const key of ["accountKey", "sourceKey", "sourceRef", "displayName"]) {
      if (typeof raw[key] !== "string" || !raw[key].trim() || raw[key].length > 16384) throw new Error("Invalid article target");
    }
    if (raw.accountKey !== this.account) throw new Error("Article account changed");
    const target: LongArticleTarget = { accountKey: raw.accountKey as string, sourceKey: raw.sourceKey as string,
      sourceRef: raw.sourceRef as string, displayName: raw.displayName as string };
    if (raw.surface !== undefined) {
      if (raw.surface !== "location" && raw.surface !== "library") throw new Error("Invalid window surface");
      if (raw.article !== undefined || raw.autoPublish !== undefined) throw new Error("Invalid surface context");
      target.surface = raw.surface;
    }
    if (raw.autoPublish !== undefined) {
      if (typeof raw.autoPublish !== "boolean") throw new Error("Invalid compose mode");
      target.autoPublish = raw.autoPublish;
    }
    if (raw.location !== undefined) {
      if (target.surface !== "location" || !raw.location || typeof raw.location !== "object" || JSON.stringify(raw.location).length > 65536) throw new Error("Invalid location context");
      const location = raw.location as NonNullable<LongArticleTarget["location"]>;
      if (location.initialDate && (!/^\d{4}-\d{2}-\d{2}$/.test(location.initialDate.bucketDate) || typeof location.initialDate.timezone !== "string" || location.initialDate.timezone.length > 128)) throw new Error("Invalid location date");
      target.location = structuredClone(location);
    }
    if (raw.article !== undefined) {
      const article = raw.article as NonNullable<LongArticleTarget["article"]>;
      if (!article || !["existing", "snapshot"].includes(article.mode) || !article.item || typeof article.item.itemUid !== "string" || !article.item.itemUid.trim() || JSON.stringify(article).length > 2_000_000) throw new Error("Invalid article context");
      target.article = structuredClone(article);
    }
    for (const entry of this.entries.values()) {
      if (entry.target.surface === target.surface && entry.target.autoPublish === target.autoPublish && entry.target.article?.mode === target.article?.mode && entry.target.article?.item.itemUid === target.article?.item.itemUid && this.isActive(entry.window.id) && entry.target.sourceKey === target.sourceKey) {
        if (target.surface === "location") {
          entry.target = target;
          entry.window.send("context-changed", target);
        }
        if (entry.window.isMinimized()) entry.window.restore();
        entry.window.show(); entry.window.focus(); return;
      }
    }
    if (this.quit !== undefined || (this.ports.canOpen && !this.ports.canOpen())) {
      throw new Error("应用正在退出，暂不能打开新长文窗口");
    }
    const window = this.ports.create(target);
    const entry: Entry = { target, scope: this.ports.scope(), window, invalidated: false, closing: false, published: false, ready: false, closeAcknowledged: false };
    this.entries.set(window.id, entry);
    window.on("close", event => {
      if (entry.closing || !entry.ready) return;
      event.preventDefault(); window.send("request-close", undefined);
    });
    window.on("closed", () => {
      this.entries.delete(window.id);
      this.quitRequestedIds.delete(window.id);
      if (!this.entries.size && this.quit) {
        this.clearQuitTimer();
        this.quitRequestedIds.clear();
        const quit = this.quit;
        this.quit = undefined;
        quit();
      }
    });
    try { await window.load(); window.show(); }
    catch (error) { this.finishClose(window.id); throw error; }
  }
  ready(id: number): void { const entry = this.entries.get(id); if (entry) entry.ready = true; }
  markCloseAcknowledged(id: number): void { const entry = this.entries.get(id); if (entry) entry.closeAcknowledged = true; }
  context(id: number): LongArticleTarget | undefined { return this.entries.get(id)?.target; }
  isActive(id: number): boolean {
    const entry = this.entries.get(id);
    return !!entry && !entry.invalidated && entry.scope === this.ports.scope() && entry.target.accountKey === this.account;
  }
  created(id: number, item: unknown): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.target.surface || !this.isActive(id) || entry.published || !item || typeof item !== "object"
      || typeof (item as { itemUid?: unknown }).itemUid !== "string") return false;
    if (entry.target.article && (entry.target.article.mode === "snapshot" || (item as { itemUid: string }).itemUid !== entry.target.article.item.itemUid)) return false;
    entry.published = true;
    this.ports.notify({ ...entry.target, item }); return true;
  }
  finishClose(id: number): void {
    const entry = this.entries.get(id);
    if (entry) { entry.closing = true; entry.window.close(); }
  }
  cancelClose(): void {
    this.quitAttemptToken += 1;
    this.clearQuitTimer();
    this.quitRequestedIds.clear();
    this.quit = undefined;
  }
  forceCloseAll(): void {
    this.quitAttemptToken += 1;
    this.clearQuitTimer();
    this.quitRequestedIds.clear();
    this.quit = undefined;
    for (const entry of [...this.entries.values()]) {
      entry.closing = true;
      try {
        if (entry.window.destroy) entry.window.destroy();
        else entry.window.close();
      } catch {}
    }
    this.entries.clear();
  }
  requestQuit(quit: () => void): boolean {
    if (!this.entries.size) return false;
    // Coalesce while a timeout check is active; allow a fresh probe if a previous check kept alive editors waiting.
    if (this.quit && this.quitTimer !== undefined) return true;
    this.quit = quit;
    this.quitRequestedIds.clear();
    const token = ++this.quitAttemptToken;
    this.quitTimer = setTimeout(() => {
      void this.handleQuitTimeout(token);
    }, this.quitTimeoutMs);
    this.quitTimer.unref?.();
    for (const entry of [...this.entries.values()]) {
      entry.closeAcknowledged = false;
      this.quitRequestedIds.add(entry.window.id);
      if (entry.ready) {
        try {
          entry.window.show();
          entry.window.send("request-close", undefined);
        } catch {
          this.finishClose(entry.window.id);
        }
      } else {
        entry.closing = true;
        try { entry.window.close(); } catch { this.entries.delete(entry.window.id); this.quitRequestedIds.delete(entry.window.id); }
      }
    }
    if (!this.entries.size && this.quit) {
      this.clearQuitTimer();
      this.quitRequestedIds.clear();
      const pendingQuit = this.quit;
      this.quit = undefined;
      pendingQuit();
    }
    return true;
  }
  private async handleQuitTimeout(token: number): Promise<void> {
    if (token !== this.quitAttemptToken || !this.quit) return;
    // Only inspect windows that actually received request-close during this quit attempt.
    const snapshot: Array<[number, Entry]> = [];
    for (const id of this.quitRequestedIds) {
      const entry = this.entries.get(id);
      if (entry) snapshot.push([id, entry]);
    }
    const aliveIds: number[] = [];
    const unresponsiveIds: number[] = [];
    await Promise.all(snapshot.map(async ([id, entry]) => {
      if (entry.closeAcknowledged && this.ports.probeResponsive) {
        let responsive = false;
        try { responsive = await this.ports.probeResponsive(id); } catch { responsive = false; }
        if (responsive) {
          aliveIds.push(id);
          return;
        }
      }
      unresponsiveIds.push(id);
    }));
    if (token !== this.quitAttemptToken || !this.quit) return;
    this.clearQuitTimer();
    if (unresponsiveIds.length > 0) {
      for (const id of unresponsiveIds) {
        const entry = this.entries.get(id);
        if (!entry) continue;
        entry.closing = true;
        this.entries.delete(id);
        try {
          if (entry.window.destroy) entry.window.destroy();
          else entry.window.close();
        } catch {}
      }
      this.ports.onQuitTimeout?.(unresponsiveIds);
    }
    if (!this.entries.size) {
      const pendingQuit = this.quit;
      this.quit = undefined;
      pendingQuit?.();
      return;
    }
    // Keep alive editors open so the user can finish their save/discard/cancel prompt.
    const remainingAlive = aliveIds.filter(id => this.entries.has(id));
    for (const id of remainingAlive) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      try {
        if (entry.window.isMinimized()) entry.window.restore();
        entry.window.show();
        entry.window.focus();
      } catch {}
    }
    if (remainingAlive.length > 0) this.ports.onQuitWaiting?.(remainingAlive);
  }
  private clearQuitTimer(): void {
    if (this.quitTimer !== undefined) {
      clearTimeout(this.quitTimer);
      this.quitTimer = undefined;
    }
  }
}
