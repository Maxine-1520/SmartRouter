import { describe, expect, it } from 'vitest';
import { commentAddress, commentText, fitPreviewBounds, PreviewHistory, previewRequest, previewShortcut, previewURL } from '../src/shared/browserPreview';

describe('local browser address policy', () => {
  it.each([
    ['localhost:5173', 'http://localhost:5173/'],
    [' HTTPS://LOCALHOST:8000/a b/?page=2#preview ', 'https://localhost:8000/a%20b/?page=2#preview'],
    ['http://127.0.0.1:3000/path', 'http://127.0.0.1:3000/path'],
    ['[::1]:4200', 'http://[::1]:4200/'],
    ['https://[::1]', 'https://[::1]/'],
  ])('canonicalizes an explicitly submitted URL %s', (input, canonical) => {
    expect(previewURL(input)?.href).toBe(canonical);
  });

  it.each([
    'file:///index.html', 'javascript:alert(1)', 'data:text/plain,hello', 'ws://localhost:3000',
    'https://example.invalid', 'http://localhost.example.invalid/', 'http://localhost./',
    'http://localhost:80@example.invalid/', 'http://user:secret@localhost/', 'localhost:70000',
    'localhost:0', 'http://localhost:\\example', '127.1', '127.0.0.1.xyz', '0x7f000001',
    '2130706433', 'http://%6cocalhost/', 'http://localhost\n.example.invalid/', '//localhost:8080',
    'http://0.0.0.0:8080', 'http://[::ffff:7f00:1]/', 'http://192.168.1.1:8080',
  ])('rejects ambiguous, external and non-HTTP input %s', (address) => {
    expect(previewURL(address)).toBeUndefined();
  });

  it('does not accept untyped IPC values or unbounded input', () => {
    expect(previewURL(null)).toBeUndefined();
    expect(previewURL({ url: 'localhost' })).toBeUndefined();
    expect(previewURL('localhost/' + 'x'.repeat(8192))).toBeUndefined();
  });

  it('requires the exact origin for navigations, assets and live-reload sockets', () => {
    const origin = 'http://localhost:5173';
    expect(previewRequest(origin, origin + '/?q=1', 'mainFrame')).toBe(true);
    expect(previewRequest(origin, origin + '/assets/main.js', 'script')).toBe(true);
    expect(previewRequest(origin, 'ws://localhost:5173/', 'webSocket')).toBe(true);
    expect(previewRequest(origin, 'wss://localhost:5173/', 'webSocket')).toBe(false);
    expect(previewRequest(origin, 'ws://localhost:5174/', 'webSocket')).toBe(false);
    expect(previewRequest(origin, 'http://127.0.0.1:5173/', 'xhr')).toBe(false);
    expect(previewRequest(origin, 'http://localhost:5174/', 'mainFrame')).toBe(false);
    expect(previewRequest(origin, 'https://localhost:5173/', 'script')).toBe(false);
    expect(previewRequest(origin, 'https://example.invalid/app.js', 'script')).toBe(false);
    expect(previewRequest(origin, origin + '/frame', 'subFrame')).toBe(false);
    expect(previewRequest(origin, 'data:image/png;base64,AA==', 'image')).toBe(true);
    expect(previewRequest(origin, 'blob:' + origin + '/id', 'image')).toBe(true);
    expect(previewRequest(origin, 'blob:' + origin + '4/id', 'image')).toBe(false);
    expect(previewRequest(origin, 'data:text/html,sample', 'mainFrame')).toBe(false);
    expect(previewRequest(origin, 'file:///tmp/image.png', 'image')).toBe(false);
  });
});

describe('private preview comments', () => {
  const point = { x: 121, y: 72, width: 700, height: 560 };

  it('includes only a local path, viewport coordinates and explicit feedback', () => {
    const address = 'http://localhost:8080/settings?api_key=hidden#personal';
    expect(commentAddress(address)).toBe('http://localhost:8080/settings');
    expect(commentText({ address, point }, ' 增加标题间距 ')).toBe(
      '本地预览 http://localhost:8080/settings\n标注位置距左侧 121 px、距顶部 72 px（可见区域 700 × 560 px）\n增加标题间距',
    );
    expect(commentAddress('https://[::1]/docs?a=one#id')).toBe('https://[::1]/docs');
  });

  it('rejects credentials, URLs outside localhost, blank notes and invalid picks', () => {
    const address = 'http://127.0.0.1/';
    expect(commentAddress('http://user:secret@localhost/path')).toBeUndefined();
    expect(commentText({ address: 'https://example.invalid', point }, 'note')).toBeUndefined();
    expect(commentText({ address, point }, '  ')).toBeUndefined();
    for (const invalid of [{ x: NaN }, { x: -1 }, { x: 700 }, { y: 560 }, { width: 0 }, { height: -1 }]) {
      expect(commentText({ address, point: { ...point, ...invalid } }, 'note')).toBeUndefined();
    }
  });

  it('handles shifted period keys in either browser focus context', () => {
    for (const key of ['.', '>', 'Period']) expect(previewShortcut(key, true, false, true)).toBe('comment');
    expect(previewShortcut('.', true, false, false)).toBeUndefined();
    expect(previewShortcut('.', false, false, true)).toBeUndefined();
    expect(previewShortcut('.', true, true, true)).toBeUndefined();
  });
});

describe('native preview viewport and navigation', () => {
  it('keeps the view within the shell at non-default zoom, and rejects malformed bounds', () => {
    const box = { x: 300.3, y: 84, width: 499.7, height: 516 };
    expect(fitPreviewBounds(box, 1000, 750, 1.25)).toEqual({ x: 376, y: 105, width: 624, height: 645 });
    for (const change of [{ y: 0 }, { x: -5 }, { width: Infinity }, { y: NaN }, { width: 950 }, { height: 10 }]) {
      expect(fitPreviewBounds({ ...box, ...change }, 1000, 750, 1.25)).toBeNull();
    }
    expect(fitPreviewBounds(null, 1000, 750, 1.25)).toBeNull();
  });

  it('replaces the forward branch after a new explicit visit and caps history', () => {
    const history = new PreviewHistory();
    expect(history.move(-1)).toBeUndefined();
    for (let n = 0; n < 85; n++) history.push('http://localhost:1234/' + n);
    expect(history.move(-1)).toBe('http://localhost:1234/83');
    history.push(history.url);
    expect(history.forward).toBe(true);
    history.push('http://localhost:5678/');
    expect(history.forward).toBe(false);
    for (let n = 0; n < 99; n++) history.move(-1);
    expect(history.url).toBe('http://localhost:1234/5');
    expect(history.back).toBe(false);
  });

  it('uses the Windows browser shortcuts only with the intended modifiers', () => {
    expect(previewShortcut('L', true, false, false)).toBe('focus');
    expect(previewShortcut('L', true, true, false)).toBeUndefined();
    expect(previewShortcut('ArrowLeft', false, true, false)).toBe('back');
    expect(previewShortcut('ArrowRight', false, true, false)).toBe('forward');
    expect(previewShortcut('R', true, false, true)).toBe('reloadHard');
    expect(previewShortcut('C', true, false, true)).toBe('copy');
    expect(previewShortcut('W', true, false, false)).toBe('close');
  });
});
