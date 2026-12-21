import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  applyNativeThemeSource,
  DesktopPreferenceStore,
  pluginSupportsDesktopThemePreference,
  registerPresentationPreferencesIpc,
  resolveNativeThemeSource,
} from '../src/desktop-presentation-preferences.js';
const roots: string[] = [];
function fixture() { const root = mkdtempSync(path.join(tmpdir(), 'arkme-prefs-')); roots.push(root); const file = path.join(root, 'desktop-preferences.json'); return { root, file, store: new DesktopPreferenceStore(() => file) }; }
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
it('persists presentation independently of renderer origins and preserves interleaved engine changes', () => {
  const { file, store } = fixture();
  store.update({ locale: 'en' }); store.update({ dshLazyStartup: true }); store.update({ displayTimeZone: 'Asia/Shanghai' }); store.update({ theme: 'dark' });
  expect(new DesktopPreferenceStore(() => file).read()).toEqual({ locale: 'en', displayTimeZone: 'Asia/Shanghai', theme: 'dark', dshLazyStartup: true });
  store.update({ displayTimeZone: 'system', locale: 'zh-CN', theme: 'light' });
  expect(new DesktopPreferenceStore(() => file).presentation()).toEqual({ locale: 'zh-CN', displayTimeZone: 'system', theme: 'light' });
  store.update({ theme: 'system' });
  expect(new DesktopPreferenceStore(() => file).presentation()).toEqual({ locale: 'zh-CN', displayTimeZone: 'system', theme: 'system' });
});
it('keeps startup available and preserves corrupt, oversized or invalid settings on save', () => {
  for (const contents of ['{bad', 'null', '[]', JSON.stringify({ locale: 'invalid' }), JSON.stringify({ theme: 'sepia' }), ' '.repeat(16385)]) {
    const { file, store } = fixture(); writeFileSync(file, contents);
    expect(store.read()).toEqual({ dshLazyStartup: false });
    expect(() => store.update({ locale: 'en' })).toThrow();
    expect(() => store.update({ theme: 'dark' })).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(contents);
  }
});
it('does not acknowledge or mutate the cached selection if durable storage fails', () => {
  const { file, store } = fixture(); expect(store.presentation()).toEqual({}); mkdirSync(file);
  expect(() => store.update({ locale: 'en' })).toThrow();
  expect(() => store.update({ theme: 'dark' })).toThrow();
  expect(store.presentation()).toEqual({});
});
it('authorizes before reading, rejects unknown keys and invalid values, and notifies native theme sync only on committed writes', () => {
  const { store } = fixture(); const handlers = new Map<string, (e: { returnValue?: unknown }, patch?: unknown) => void>();
  const read = vi.spyOn(store, 'presentation'); const onUpdated = vi.fn(); let allowed = false; let themeEnabled = true;
  registerPresentationPreferencesIpc(
    { on: (channel, handler) => { handlers.set(channel, handler); } },
    store,
    () => allowed,
    { themeEnabled: () => themeEnabled, onUpdated },
  );
  const invoke = (patch?: unknown) => { const e: { returnValue?: unknown } = {}; [...handlers.values()][0]!(e, patch); return e.returnValue; };
  expect(invoke()).toMatchObject({ ok: false }); expect(read).not.toHaveBeenCalled(); expect(onUpdated).not.toHaveBeenCalled(); allowed = true;
  expect(invoke()).toEqual({ ok: true, value: {}, supportedKeys: ['locale', 'displayTimeZone', 'theme'] }); expect(onUpdated).not.toHaveBeenCalled();
  for (const patch of [{ dshLazyStartup: true }, [], null, { locale: 'fr' }, { displayTimeZone: 'invalid' }, { displayTimeZone: 'x'.repeat(81) }, { theme: 'sepia' }, { theme: undefined }]) {
    expect(invoke(patch)).toMatchObject({ ok: false });
  }
  expect(onUpdated).not.toHaveBeenCalled();
  expect(invoke({ locale: 'en' })).toEqual({ ok: true, value: { locale: 'en' }, supportedKeys: ['locale', 'displayTimeZone', 'theme'] });
  expect(onUpdated).toHaveBeenCalledWith({ locale: 'en' });
  expect(invoke({ theme: 'dark' })).toEqual({ ok: true, value: { locale: 'en', theme: 'dark' }, supportedKeys: ['locale', 'displayTimeZone', 'theme'] });
  expect(onUpdated).toHaveBeenLastCalledWith({ locale: 'en', theme: 'dark' });
  onUpdated.mockImplementationOnce(() => { throw new Error('native theme update failed'); });
  expect(invoke({ theme: 'light' })).toEqual({ ok: true, value: { locale: 'en', theme: 'light' }, supportedKeys: ['locale', 'displayTimeZone', 'theme'] });

  // When runtime rolls back to an older plugin or non-upright DSH, hide theme from IPC
  // without wiping the persisted disk preference, so re-upgrading restores it cleanly.
  themeEnabled = false;
  expect(invoke()).toEqual({ ok: true, value: { locale: 'en' }, supportedKeys: ['locale', 'displayTimeZone'] });
  expect(invoke({ theme: 'dark' })).toMatchObject({ ok: false });
  expect(invoke({ locale: 'zh-CN' })).toEqual({ ok: true, value: { locale: 'zh-CN' }, supportedKeys: ['locale', 'displayTimeZone'] });
  expect(onUpdated).toHaveBeenLastCalledWith({ locale: 'zh-CN' });
  themeEnabled = true;
  expect(invoke()).toEqual({ ok: true, value: { locale: 'zh-CN', theme: 'light' }, supportedKeys: ['locale', 'displayTimeZone', 'theme'] });
});
it('detects plugin desktopThemePreference capability from package.json', () => {
  const { root } = fixture();
  expect(pluginSupportsDesktopThemePreference(root)).toBe(false);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@senguoyun/dsh-arkme', arkme: { desktopAccountScope: { version: 1 } } }));
  expect(pluginSupportsDesktopThemePreference(root)).toBe(false);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@senguoyun/dsh-arkme', arkme: { desktopThemePreference: { version: 1 } } }));
  expect(pluginSupportsDesktopThemePreference(root)).toBe(true);
});
it('resolves and applies nativeTheme.themeSource safely', () => {
  expect(resolveNativeThemeSource(undefined)).toBe('system');
  expect(resolveNativeThemeSource('dark')).toBe('dark');
  expect(resolveNativeThemeSource('light')).toBe('light');
  const native = { themeSource: 'system' as 'light' | 'dark' | 'system' };
  expect(applyNativeThemeSource(native, 'dark')).toBe('dark');
  expect(native.themeSource).toBe('dark');
  expect(applyNativeThemeSource(native, undefined)).toBe('system');
  expect(native.themeSource).toBe('system');
});
