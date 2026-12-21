// PARITY_SPEC: docs/feature-parity/desktop-preferences-and-upload-directory.md (跨端对齐必读：产品红线、已下线项与实测避坑清单)
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DesktopPreferences } from './settings.js';

export type DesktopThemePreference = 'light' | 'dark' | 'system';
export interface PresentationPreferences {
  locale?: 'zh-CN' | 'en';
  displayTimeZone?: string;
  theme?: DesktopThemePreference;
}
export const LEGACY_PRESENTATION_PREFERENCE_KEYS = Object.freeze(['locale', 'displayTimeZone'] as const);
export const PRESENTATION_PREFERENCE_KEYS = Object.freeze(['locale', 'displayTimeZone', 'theme'] as const);
export const PRESENTATION_PREFERENCES_CHANNEL = 'arkme-desktop:presentation-preferences';
export const PRESENTATION_PREFERENCES_CHANGED_CHANNEL = 'arkme-desktop:presentation-preferences-changed';

export function pluginSupportsDesktopThemePreference(pluginPath: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(path.join(pluginPath, 'package.json'), 'utf8')) as {
      arkme?: { desktopThemePreference?: { version?: unknown } };
    };
    return raw?.arkme?.desktopThemePreference?.version === 1;
  } catch {
    return false;
  }
}

export function projectPresentationPreferences(
  value: PresentationPreferences,
  themeEnabled: boolean,
): PresentationPreferences {
  if (themeEnabled) return { ...value };
  return {
    ...(value.locale === undefined ? {} : { locale: value.locale }),
    ...(value.displayTimeZone === undefined ? {} : { displayTimeZone: value.displayTimeZone }),
  };
}

export function resolveNativeThemeSource(theme: DesktopThemePreference | undefined): DesktopThemePreference {
  return theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system';
}

export function applyNativeThemeSource(
  target: { themeSource: DesktopThemePreference },
  theme: DesktopThemePreference | undefined,
): DesktopThemePreference {
  const nextSource = resolveNativeThemeSource(theme);
  if (target.themeSource !== nextSource) {
    target.themeSource = nextSource;
  }
  return nextSource;
}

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
  if ('theme' in raw) {
    if (raw.theme !== 'light' && raw.theme !== 'dark' && raw.theme !== 'system') throw new Error('Invalid theme');
    result.theme = raw.theme;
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

export interface PresentationPreferencesIpcOptions {
  themeEnabled?: () => boolean;
  onUpdated?: (preferences: PresentationPreferences) => void;
}

export function registerPresentationPreferencesIpc<E extends { returnValue?: unknown }>(
  ipc: { on(channel: string, handler: (event: E, patch?: unknown) => void): unknown },
  store: DesktopPreferenceStore,
  authorized: (event: E, write: boolean) => boolean,
  options?: PresentationPreferencesIpcOptions,
): void {
  ipc.on(PRESENTATION_PREFERENCES_CHANNEL, (event, patch) => {
    if (!authorized(event, patch !== undefined)) { event.returnValue = { ok: false, error: '本机设置访问被拒绝' }; return; }
    try {
      const themeEnabled = options?.themeEnabled ? options.themeEnabled() : true;
      const supportedKeys = themeEnabled ? PRESENTATION_PREFERENCE_KEYS : LEGACY_PRESENTATION_PREFERENCE_KEYS;
      let written = false;
      if (patch !== undefined) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)
          || Object.keys(patch).some(key => !(supportedKeys as readonly string[]).includes(key))) throw new Error('Invalid patch');
        store.update(normalizePresentationPreferences(patch));
        written = true;
      }
      const projected = projectPresentationPreferences(store.presentation(), themeEnabled);
      if (written) {
        try { options?.onUpdated?.(projected); } catch { /* Durable storage already succeeded; side-effect errors must not report save failure. */ }
      }
      event.returnValue = { ok: true, value: projected, supportedKeys: [...supportedKeys] };
    } catch { event.returnValue = { ok: false, error: '本机设置保存失败，请重试' }; }
  });
}
