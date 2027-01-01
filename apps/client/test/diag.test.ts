import { EventEmitter } from 'node:events';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchWindow } from '../src/main/diag';

const mock = vi.hoisted(() => ({
  show: vi.fn<(win: BrowserWindow, opts: MessageBoxOptions) => Promise<{ response: number }>>(),
  log: vi.fn(),
}));
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  appendFileSync: mock.log,
  mkdirSync: vi.fn(),
  existsSync: () => false,
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), { getPath: () => 'profile', getAppMetrics: () => [] }),
    powerMonitor: Object.assign(new EventEmitter(), {
      getSystemIdleState: vi.fn(() => 'active'), getSystemIdleTime: () => 0, isOnBatteryPower: () => true,
    }),
    dialog: { showMessageBox: mock.show },
  };
});
import { app, powerMonitor } from 'electron';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function setup() {
  const ping = deferred<number>();
  const click = deferred<{response: number}>();
  mock.show.mockReturnValue(click.promise);
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { collectJavaScriptCallStack: vi.fn(async () => 'test stack') },
    isLoading: vi.fn(() => false),
    executeJavaScript: vi.fn(() => ping.promise),
    getOSProcessId: () => process.pid,
    reload: vi.fn(),
  });
  const win = Object.assign(new EventEmitter(), {
    isVisible: vi.fn(() => true), isMinimized: vi.fn(() => false), isFocused: vi.fn(() => true),
    isDestroyed: () => false, webContents: contents,
  });
  watchWindow(win as unknown as BrowserWindow, { gpu: false, disableGpuAndRelaunch: vi.fn() });
  win.emit('ready-to-show');
  return { win, contents, ping, click };
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const logs = () => mock.log.mock.calls.map(c => c[1]).join('');

describe('desktop responsiveness diagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(powerMonitor.getSystemIdleState).mockReturnValue('active');
  });
  afterEach(() => {
    vi.useRealTimers();
    app.removeAllListeners();
    powerMonitor.removeAllListeners();
    vi.clearAllMocks();
  });

  it('skips background, minimized, hidden and idle periods, then checks fresh foreground work', async () => {
    const { win, contents } = setup();
    win.isFocused.mockReturnValue(false);
    await tick(110_000);
    win.isFocused.mockReturnValue(true);
    win.isMinimized.mockReturnValue(true);
    await tick(25_000);
    win.isMinimized.mockReturnValue(false);
    win.isVisible.mockReturnValue(false);
    await tick(25_000);
    win.isVisible.mockReturnValue(true);
    vi.mocked(powerMonitor.getSystemIdleState).mockReturnValue('idle');
    await tick(310_000);
    expect(contents.executeJavaScript).not.toHaveBeenCalled();
    expect(mock.show).not.toHaveBeenCalled();
    vi.mocked(powerMonitor.getSystemIdleState).mockReturnValue('active');
    await tick(20_000);
    expect(mock.show).toHaveBeenCalledOnce();
  });

  it.each(['blur', 'hide', 'minimize', 'did-start-loading', 'on-battery', 'on-ac'])('discards a pending timeout on %s', async event => {
    const { win, contents, ping } = setup();
    await tick(15_000);
    if (event === 'did-start-loading') contents.emit(event);
    else if (event.startsWith('on-')) powerMonitor.emit(event);
    else win.emit(event);
    await tick(6000);
    ping.resolve(0);
    await tick(0);
    expect(mock.show).not.toHaveBeenCalled();
    expect(logs()).not.toContain('界面无响应');
  });

  it.each([['suspend', 'resume'], ['lock-screen', 'unlock-screen']])('ignores an old ping across %s and %s', async (pause, resume) => {
    const { contents, ping } = setup();
    await tick(10_000);
    const next = deferred<number>();
    contents.executeJavaScript.mockReturnValue(next.promise);
    powerMonitor.emit(pause);
    await tick(5_054_000);
    expect(contents.executeJavaScript).toHaveBeenCalledOnce();
    powerMonitor.emit(resume);
    await tick(15_000);
    ping.resolve(0);
    await tick(0);
    expect(mock.show).not.toHaveBeenCalled();
    expect(logs()).not.toContain('界面无响应');
    await tick(20_000);
    expect(mock.show).toHaveBeenCalledOnce();
    next.resolve(0);
    await tick(0);
    expect(mock.show.mock.calls[0]![1].signal?.aborted).toBe(true);
  });

  it('drops a stalled main-process clock interval even without a power event', async () => {
    const { ping } = setup();
    await tick(10_000);
    vi.setSystemTime(Date.now() + 5_054_000);
    await tick(10_000);
    ping.resolve(0);
    await tick(0);
    expect(mock.show).not.toHaveBeenCalled();
    expect(logs()).not.toContain('界面无响应');
  });

  it('does not show a late warning if the renderer recovers during stack capture', async () => {
    const { contents, ping } = setup();
    const stack = deferred<string>();
    contents.mainFrame.collectJavaScriptCallStack.mockReturnValue(stack.promise);
    await tick(20_000);
    ping.resolve(0);
    await tick(0);
    stack.resolve('late stack');
    await tick(0);
    expect(mock.show).not.toHaveBeenCalled();
    expect(logs()).toContain('恢复响应');
  });

  it('keeps a real warning through modal blur, aborts on recovery and ignores a stale reload click', async () => {
    const { win, contents, ping, click } = setup();
    await tick(20_000);
    expect(mock.show).toHaveBeenCalledOnce();
    const opts = mock.show.mock.calls[0]![1];
    expect(opts.defaultId).toBe(1);
    win.isFocused.mockReturnValue(false);
    win.emit('blur');
    await tick(5000);
    expect(opts.signal?.aborted).toBe(false);
    ping.resolve(0);
    await tick(0);
    expect(opts.signal?.aborted).toBe(true);
    click.resolve({ response: 0 });
    await tick(0);
    expect(contents.reload).not.toHaveBeenCalled();
  });

  it('honors an explicit reload during an ongoing foreground hang', async () => {
    const { contents, click } = setup();
    await tick(20_000);
    click.resolve({ response: 0 });
    await tick(0);
    expect(contents.reload).toHaveBeenCalledOnce();
  });

  it('cancels an open alert on suspend without including sleep in recovery time', async () => {
    const { ping } = setup();
    await tick(20_000);
    powerMonitor.emit('suspend');
    await tick(5_054_000);
    powerMonitor.emit('resume');
    ping.resolve(0);
    await tick(0);
    expect(mock.show.mock.calls[0]![1].signal?.aborted).toBe(true);
    expect(logs()).not.toContain('5054');
  });

  it('keeps Electron hang detection and process crashes independent of the heartbeat prompt', async () => {
    const { contents } = setup();
    contents.emit('unresponsive');
    await tick(0);
    expect(mock.show).toHaveBeenCalledOnce();
    contents.emit('responsive');
    expect(mock.show.mock.calls[0]![1].signal?.aborted).toBe(true);
    contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    expect(mock.show.mock.calls[1]?.[1].title).toBe('界面进程意外退出');
  });

  it('releases power listeners and pending work when the window closes', async () => {
    const { win, ping } = setup();
    await tick(10_000);
    win.emit('closed');
    await tick(20_000);
    ping.resolve(0);
    await tick(0);
    expect(powerMonitor.listenerCount('suspend')).toBe(0);
    expect(mock.show).not.toHaveBeenCalled();
  });
});
