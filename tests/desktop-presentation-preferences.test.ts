import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopPreferenceStore, registerPresentationPreferencesIpc } from '../src/desktop-presentation-preferences.js';
const roots: string[] = [];
function fixture() { const root = mkdtempSync(path.join(tmpdir(), 'arkme-prefs-')); roots.push(root); const file = path.join(root, 'desktop-preferences.json'); return { file, store: new DesktopPreferenceStore(() => file) }; }
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
it('persists presentation independently of renderer origins and preserves interleaved engine changes', () => {
  const { file, store } = fixture();
  store.update({ locale: 'en' }); store.update({ dshLazyStartup: true }); store.update({ displayTimeZone: 'Asia/Shanghai' });
  expect(new DesktopPreferenceStore(() => file).read()).toEqual({ locale: 'en', displayTimeZone: 'Asia/Shanghai', dshLazyStartup: true });
  store.update({ displayTimeZone: 'system', locale: 'zh-CN' });
  expect(new DesktopPreferenceStore(() => file).presentation()).toEqual({ locale: 'zh-CN', displayTimeZone: 'system' });
});
it('keeps startup available and preserves corrupt, oversized or invalid settings on save', () => {
  for (const contents of ['{bad', 'null', '[]', JSON.stringify({ locale: 'invalid' }), ' '.repeat(16385)]) {
    const { file, store } = fixture(); writeFileSync(file, contents);
    expect(store.read()).toEqual({ dshLazyStartup: false });
    expect(() => store.update({ locale: 'en' })).toThrow(); expect(readFileSync(file, 'utf8')).toBe(contents);
  }
});
it('does not acknowledge or mutate the cached selection if durable storage fails', () => {
  const { file, store } = fixture(); expect(store.presentation()).toEqual({}); mkdirSync(file);
  expect(() => store.update({ locale: 'en' })).toThrow(); expect(store.presentation()).toEqual({});
});
it('authorizes before reading and rejects unknown keys and invalid values without changing settings', () => {
  const { store } = fixture(); const handlers = new Map<string, (e: { returnValue?: unknown }, patch?: unknown) => void>();
  const read = vi.spyOn(store, 'presentation'); let allowed = false;
  registerPresentationPreferencesIpc({ on: (channel, handler) => { handlers.set(channel, handler); } }, store, () => allowed);
  const invoke = (patch?: unknown) => { const e: { returnValue?: unknown } = {}; [...handlers.values()][0]!(e, patch); return e.returnValue; };
  expect(invoke()).toMatchObject({ ok: false }); expect(read).not.toHaveBeenCalled(); allowed = true;
  for (const patch of [{ dshLazyStartup: true }, [], null, { locale: 'fr' }, { displayTimeZone: 'invalid' }, { displayTimeZone: 'x'.repeat(81) }]) expect(invoke(patch)).toMatchObject({ ok: false });
  expect(invoke({ locale: 'en' })).toEqual({ ok: true, value: { locale: 'en' } });
});
