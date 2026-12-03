// PARITY_SPEC: docs/feature-parity/desktop-preferences-and-upload-directory.md (跨端对齐必读：产品红线、已下线项与实测避坑清单)
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DesktopPreferences } from './settings.js';

export interface PresentationPreferences { locale?: 'zh-CN' | 'en'; displayTimeZone?: string }
export const PRESENTATION_PREFERENCES_CHANNEL = 'arkme-desktop:presentation-preferences';
export function normalizePresentationPreferences(value: unknown): PresentationPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid presentation preferences');
  const raw = value as Record<string, unknown>, result: PresentationPreferences = {};
  if ('locale' in raw) {
    if (raw.locale !== 'zh-CN' && raw.locale !== 'en') throw new Error('Invalid locale');
    result.locale = raw.locale;
  }
  if ('displayTimeZone' in raw) {
    if (typeof raw.displayTimeZone !== 'string' || raw.displayTimeZone.length > 80) throw new Error('Invalid time zone');
    result.displayTimeZone = raw.displayTimeZone === 'system' ? 'system' : new Intl.DateTimeFormat('en', { timeZone: raw.displayTimeZone }).resolvedOptions().timeZone;
  }
  return result;
}

/** One process owner; acknowledge small preference writes only after atomic durable storage. */
export class DesktopPreferenceStore {
  private value: (DesktopPreferences & PresentationPreferences) | undefined;
  private loadFailed = false;
  constructor(private readonly file: () => string) {}
  read(): DesktopPreferences & PresentationPreferences {
    if (!this.value) {
      const file = this.file();
      if (!existsSync(file)) this.value = { dshLazyStartup: false };
      else {
        try {
          if (statSync(file).size > 16_384) throw new Error('Preferences too large');
          const raw = JSON.parse(readFileSync(file, 'utf8'));
          this.value = { ...normalizePresentationPreferences(raw), dshLazyStartup: raw.dshLazyStartup === true };
        } catch {
          // Continue cold startup, but preserve unreadable/corrupt data instead of overwriting it.
          this.loadFailed = true;
          this.value = { dshLazyStartup: false };
        }
      }
    }
    return { ...this.value };
  }
  presentation(): PresentationPreferences {
    return normalizePresentationPreferences(this.read());
  }
  update(patch: PresentationPreferences & Partial<DesktopPreferences>): DesktopPreferences & PresentationPreferences {
    const current = this.read();
    if (this.loadFailed) throw new Error('Preferences unavailable');
    const next = { ...current, ...normalizePresentationPreferences(patch),
      ...('dshLazyStartup' in patch ? { dshLazyStartup: patch.dshLazyStartup === true } : {}) };
    const file = this.file(), temporary = `${file}.${randomUUID()}.tmp`;
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(next) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, file);
      this.value = next;
      return { ...next };
    } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }
}

export function registerPresentationPreferencesIpc<E extends { returnValue?: unknown }>(
  ipc: { on(channel: string, handler: (event: E, patch?: unknown) => void): unknown },
  store: DesktopPreferenceStore, authorized: (event: E, write: boolean) => boolean,
): void {
  ipc.on(PRESENTATION_PREFERENCES_CHANNEL, (event, patch) => {
    if (!authorized(event, patch !== undefined)) { event.returnValue = { ok: false, error: '本机设置访问被拒绝' }; return; }
    try {
      if (patch !== undefined) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)
          || Object.keys(patch).some(key => !['locale', 'displayTimeZone'].includes(key))) throw new Error('Invalid patch');
        store.update(normalizePresentationPreferences(patch));
      }
      event.returnValue = { ok: true, value: store.presentation() };
    } catch { event.returnValue = { ok: false, error: '本机设置保存失败，请重试' }; }
  });
}
