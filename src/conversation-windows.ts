import type { ConversationDraftPersistence } from './conversation-draft-storage.js';
export interface ConversationTarget {
  accountKey: string;
  sourceKey: string;
  source: { kind: 'private_chat' | 'group_chat' | 'send_to_self'; sourceRef: string; displayName: string; sourceKey?: string; [key: string]: unknown };
}
export interface ConversationBootstrap {
  version: 1; accountKey: string; sourceKey: string;
  auth: {status: 'authenticated'; environment: 'prod' | 'test'; userId: number};
  config?: Record<string, unknown>; content?: Record<string, unknown>;
}
export const CONVERSATION_BOOTSTRAP_MAX_BYTES = 2_000_000;
/** Discard an optional bad/oversized seed without preventing the ordinary local-cache fallback. */
export function validateConversationBootstrap(value: unknown, target: ConversationTarget): ConversationBootstrap | undefined {
  if (value === undefined || value === null) return;
  try {
    const raw = value as ConversationBootstrap;
    if (raw.version !== 1 || raw.accountKey !== target.accountKey || raw.sourceKey !== target.sourceKey
      || raw.auth?.status !== 'authenticated' || !['prod', 'test'].includes(raw.auth.environment)
      || !Number.isSafeInteger(raw.auth.userId) || raw.auth.userId <= 0
      || `${raw.auth.environment}:${raw.auth.userId}` !== target.accountKey
      || raw.config !== undefined && (!raw.config || raw.config.environment !== raw.auth.environment)
      || raw.content !== undefined && (!raw.content || typeof raw.content !== 'object'
        || !raw.content.timeline || !Array.isArray((raw.content.timeline as {items?: unknown}).items))) return;
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > CONVERSATION_BOOTSTRAP_MAX_BYTES) return;
    // Auth is deliberately reconstructed, never copied as an extensible credential bag.
    return structuredClone({ version: 1, accountKey: target.accountKey, sourceKey: target.sourceKey,
      auth: {status: 'authenticated', environment: raw.auth.environment, userId: raw.auth.userId},
      ...(raw.config ? {config: raw.config} : {}), ...(raw.content ? {content: raw.content} : {}) });
  } catch { return; }
}
export type ConversationEvent = {kind: 'article'; key: string; value: unknown; revision?: number; restored?: boolean} | {kind: 'call'; source: ConversationTarget['source']; mediaType: 'audio' | 'video'} | { kind: 'draft'; key: string; value: unknown; revision?: number } | { kind: 'changed' } | { kind: 'activate'; source: ConversationTarget['source'] } | { kind: 'busy'; key: string; value: boolean };
export interface ConversationWindow {
  id: number; show(): void; focus(): void; restore(): void; isMinimized(): boolean;
  close(): void; destroy?(): void; load(): Promise<void>; send(event: string, value?: unknown): void;
  on(event: 'closed', listener: () => void): void;
}
export class ConversationWindows {
  private entries = new Map<number, { target: ConversationTarget; scope: string; window: ConversationWindow; bootstrap?: ConversationBootstrap }>();
  private account: string | null = null;
  private accountScope = "";
  private closing = new Set<number>();
  matchesAccount(account: unknown): boolean { return account === this.account && account !== null && !this.loadFailed && this.accountScope === this.ports.scope(); }
  private drafts = new Map<string, ConversationEvent>();
  private persistence: ConversationDraftPersistence | undefined;
  private hydration: Promise<void> = Promise.resolve();
  private generation = 0;
  private revision = 0;
  private loadFailed = false;
  private locks = new Map<string, {sender: number; token: string}>();
  private submissions = new Map<string, {sender: number; key: string}>();
  constructor(private readonly ports: { scope(): string; create(target: ConversationTarget): ConversationWindow; notify(event: ConversationEvent): void; persistence?(account: string): ConversationDraftPersistence | undefined; canOpen?(): boolean }) {}
  get size() { return this.entries.size; }
  hasActiveSubmissions(): boolean { return this.submissions.size > 0; }
  setAccount(account: string | null): Promise<void> {
    if (account === this.account && this.accountScope === this.ports.scope() && !this.loadFailed) return this.hydration;
    const generation = ++this.generation;
    this.account = account; this.accountScope = this.ports.scope(); this.closeAll(); this.drafts.clear(); this.locks.clear();
    this.loadFailed = false;
    const previous = this.persistence, priorHydration = this.hydration;
    let persistenceError: unknown;
    try { this.persistence = account === null ? undefined : this.ports.persistence?.(account); }
    catch (error) { this.persistence = undefined; persistenceError = error; }
    const persistence = this.persistence;
    this.hydration = priorHydration.catch(() => undefined).then(() => previous?.flush()).then(() => {
      if (persistenceError) throw persistenceError;
      return persistence?.load() ?? [];
    }).then(events => {
      if (generation === this.generation) for (const event of events) {
        this.revision = Math.max(this.revision, event.revision ?? 0);
        this.drafts.set(event.key, event.kind === 'article' ? {...event, restored: true} : event);
      }
    }).catch(error => { if (generation === this.generation) this.loadFailed = true; throw error; });
    return this.hydration;
  }
  async flush(): Promise<void> { await this.hydration; await this.persistence?.flush(); }
  validateTarget(value: unknown): ConversationTarget {
    const raw = value as ConversationTarget | null;
    if (!raw || typeof raw !== 'object' || !raw.source || !['private_chat', 'group_chat', 'send_to_self'].includes(raw.source.kind)
      || [raw.accountKey, raw.sourceKey, raw.source.sourceRef, raw.source.displayName].some(v => typeof v !== 'string' || !v.trim() || v.length > 16384)
      || JSON.stringify(raw).length > 100000 || !this.matchesAccount(raw.accountKey)) throw new Error('Invalid conversation target');
    const identity = raw.source.kind === 'send_to_self' ? raw.source.sourceRef : raw.source.sourceKey?.trim() || raw.source.sourceRef;
    if (identity !== raw.sourceKey) throw new Error('Conversation identity mismatch');
    return structuredClone({ accountKey: raw.accountKey, sourceKey: raw.sourceKey, source: raw.source });
  }
  async open(value: unknown, initialState?: unknown): Promise<void> {
    const raw = this.validateTarget(value);
    for (const entry of this.entries.values()) {
      if (this.isActive(entry.window.id) && entry.target.sourceKey === raw.sourceKey) {
        if (entry.window.isMinimized()) entry.window.restore(); entry.window.show(); entry.window.focus(); return;
      }
    }
    if (this.ports.canOpen && !this.ports.canOpen()) {
      throw new Error('应用正在退出，暂不能打开新会话窗口');
    }
    const target = structuredClone(raw);
    const bootstrap = validateConversationBootstrap(initialState, target);
    const window = this.ports.create(target);
    this.entries.set(window.id, {target, scope: this.ports.scope(), window, ...(bootstrap ? {bootstrap} : {})});
    window.on('closed', () => {
      this.entries.delete(window.id);
      for (const [token, item] of this.submissions) if (item.sender === window.id) this.release(item.sender, item.key, token);
    });
    try { await window.load(); if (this.isActive(window.id)) { window.show(); window.focus(); } }
    catch (error) { if (window.destroy) window.destroy(); else window.close(); throw error; }
  }
  context(id: number): (ConversationTarget & {bootstrap?: ConversationBootstrap}) | undefined {
    if (!this.isActive(id)) return;
    const entry = this.entries.get(id)!;
    return structuredClone({...entry.target, ...(entry.bootstrap ? {bootstrap: entry.bootstrap} : {})});
  }
  isActive(id: number): boolean {
    const entry = this.entries.get(id);
    return !!entry && entry.target.accountKey === this.account && entry.scope === this.ports.scope();
  }
  closeAll(): void {
    this.closing.clear();
    this.locks.clear();
    this.submissions.clear();
    const pending = [...this.entries.values()];
    this.entries.clear();
    for (const entry of pending) {
      if (entry.window.destroy) entry.window.destroy();
      else entry.window.close();
    }
  }
  deferClose(id: number): boolean {
    if (![...this.submissions.values()].some(item => item.sender === id)) return false;
    this.closing.add(id); return true;
  }
  close(id: number): void { if (!this.deferClose(id)) this.entries.get(id)?.window.close(); }
  snapshot(): ConversationEvent[] { return [...this.drafts.values(), ...[...this.locks.keys()].map(key => ({kind: 'busy' as const, key, value: true}))]; }
  async publish(sender: number, event: ConversationEvent): Promise<void> {
    if (sender > 0 && !this.isActive(sender)) return;
    if (event.kind === 'draft' || event.kind === 'article') {
      if (this.loadFailed) throw new Error('草稿恢复失败，原文件已保留，请重试');
      if (!this.drafts.has(event.key) && this.drafts.size >= 1000) throw new Error('本地草稿数量超过保存上限');
    }
    if (event.kind === 'draft' || event.kind === 'article') {
      event = event.kind === 'article' ? {...event, revision: ++this.revision, restored: false} : {...event, revision: ++this.revision};
      this.drafts.set(event.key, event);
    }
    const scoped = {...event, accountKey: this.account ?? undefined};
    if (sender !== 0) this.ports.notify(scoped);
    for (const entry of this.entries.values()) if (entry.window.id !== sender && this.isActive(entry.window.id)) entry.window.send('event', scoped);
    return (event.kind === 'draft' || event.kind === 'article') ? this.persistence?.save(event) ?? Promise.resolve() : Promise.resolve();
  }
  acquire(sender: number, key: string, token = key): boolean {
    if ((this.ports.canOpen && !this.ports.canOpen()) || (sender !== 0 && !this.isActive(sender)) || this.locks.has(key) || this.submissions.has(token)) return false;
    this.locks.set(key, {sender, token}); this.submissions.set(token, {sender, key});
    this.publish(-1, {kind: 'busy', key, value: true}); return true;
  }
  consumed(sender: number, key: string, token = key): void {
    const lock = this.locks.get(key);
    if (lock?.sender !== sender || lock.token !== token) return;
    this.locks.delete(key); this.publish(-1, {kind: 'busy', key, value: false});
  }
  release(sender: number, key: string, token = key): void {
    const submission = this.submissions.get(token);
    if (submission?.sender !== sender || submission.key !== key) return;
    this.consumed(sender, key, token); this.submissions.delete(token);
    if (this.closing.has(sender) && ![...this.submissions.values()].some(item => item.sender === sender)) {
      this.closing.delete(sender); this.entries.get(sender)?.window.close();
    }
  }
}
