import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/main/settings';
import { chordFilter, shortcutMatches } from '../src/shared/searchShortcut';
import { matchesShortcut } from '../src/shared/shortcuts';

describe('settings', () => {
  it('matches the exact pressed chord, aliases and ranges without triggering actions', () => {
    const event = { ctrlKey:true, altKey:false, shiftKey:true, metaKey:false, key:'P', code:'KeyP' };
    const chord = chordFilter(event);
    expect(chord).toBe('Ctrl+Shift+P');
    expect(shortcutMatches(chord,'Ctrl+K  /  Ctrl+Shift+P')).toBe(true);
    expect(shortcutMatches('Ctrl+P','Ctrl+PageDown')).toBe(false);
    expect(shortcutMatches('Alt+Shift+↓','Alt+Shift+↑↓')).toBe(true);
    expect(shortcutMatches('Ctrl+Alt+2','Ctrl+Alt+1–6')).toBe(true);
    expect(shortcutMatches('Ctrl+Alt+7','Ctrl+Alt+1–6')).toBe(false);
    expect(chordFilter({...event,key:'>',code:'Period'})).toBe('Ctrl+Shift+.');
    expect(chordFilter({...event,key:'Shift',code:'ShiftLeft'})).toBe('');
  });
  it('keeps valid values and clamps or drops invalid ones', () => {
    expect(normalizeSettings({ fontSize: 40, codeFontSize: 'x', shortcuts: { send: 'Ctrl+Enter', newline: 'rm -rf' }, notifyOnDone: false, extra: 1 })).toEqual({
      followUp: 'steer',
      fontSize: 20,
      codeFontSize: DEFAULT_SETTINGS.codeFontSize,
      shortcuts: { send: 'Ctrl+Enter', newline: DEFAULT_SETTINGS.shortcuts.newline },
      notifyOnDone: false,
      hardwareAcceleration: true,
      persistentMode: false,
      searchShortcut: '',
    });
    expect(normalizeSettings({ hardwareAcceleration: false }).hardwareAcceleration).toBe(false);
    expect(normalizeSettings({ hardwareAcceleration: 'no' }).hardwareAcceleration).toBe(true);
    expect(normalizeSettings({ followUp: 'queue' }).followUp).toBe('queue');
    expect(normalizeSettings({ followUp: 'other' }).followUp).toBe('steer');
    expect(normalizeSettings({ persistentMode:true }).persistentMode).toBe(true);
    expect(normalizeSettings({ persistentMode:'true' }).persistentMode).toBe(false);
    expect(normalizeSettings({ searchShortcut:'Ctrl+Shift+F' }).searchShortcut).toBe('');
    expect(normalizeSettings({ searchShortcut:'Ctrl+Shift+H' }).searchShortcut).toBe('Ctrl+Shift+H');
    expect(normalizeSettings({ searchShortcut:'Ctrl+Alt+O' }).searchShortcut).toBe('');
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it('matches shortcuts with exact modifiers', () => {
    const key = (k: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => ({ key: k, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt });
    expect(matchesShortcut(key('Enter'), 'Enter')).toBe(true);
    expect(matchesShortcut(key('Enter', { shift: true }), 'Enter')).toBe(false);
    expect(matchesShortcut(key('Enter', { ctrl: true }), 'Ctrl+Enter')).toBe(true);
    expect(matchesShortcut(key('Enter', { ctrl: true, shift: true }), 'Ctrl+Enter')).toBe(false);
  });
});
