import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join } from 'node:path';
import { BrowserWindow, app, dialog, powerMonitor, screen, shell } from 'electron';

/**
 * 诊断记录：界面卡死、界面进程或显卡进程崩溃时写一行到 userData/diagnostics.log（超过 512 KB 轮换成 .old），
 * 卡住时尽量附上 JS 调用栈，部分环境不支持采集。
 */
const MAX_BYTES = 512 * 1024;

export function diagPath(): string {
  return join(app.getPath('userData'), 'diagnostics.log');
}

export function diagLog(line: string): void {
  try {
    const file = diagPath();
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, file + '.old');
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 写不了诊断记录不影响使用 */
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);

/** 启动时记一行环境信息；显卡信息要等 ready 之后才能读 */
export function diagStartup(gpu: boolean): void {
  diagLog(`启动 客户端 ${app.getVersion()} · Electron ${process.versions.electron} · Windows ${release()} · 显卡加速${gpu ? '开' : '关'}`);
  void app.whenReady().then(async () => {
    try {
      const d = screen.getPrimaryDisplay();
      diagLog(`屏幕 ${d.size.width}x${d.size.height} 缩放 ${d.scaleFactor}`);
      diagLog('显卡功能 ' + JSON.stringify(app.getGPUFeatureStatus()));
      const info = (await withTimeout(app.getGPUInfo('basic'), 5000)) as { gpuDevice?: Array<Record<string, unknown>> } | undefined;
      const devices = (info?.gpuDevice ?? []).map((g) => [g.vendorString || g.vendorId, g.deviceString || g.deviceId, g.driverVersion, g.active ? '使用中' : ''].filter(Boolean).join(' '));
      diagLog('显卡 ' + (devices.join(' | ') || '未知'));
    } catch (error) {
      diagLog('读取显卡信息失败：' + (error as Error).message);
    }
  });
}

/** 界面卡住时，界面进程正在执行的 JS 调用栈（取不到时说明原因） */
async function jsStack(win: BrowserWindow): Promise<string> {
  try {
    const stack = await withTimeout<string | void>(win.webContents.mainFrame.collectJavaScriptCallStack(), 3000);
    if (stack?.includes('has not opted in for JS call stacks')) return '（当前页面未启用 JS 调用栈采集）';
    return typeof stack === 'string' && stack.trim() ? stack.trim() : '（没有取到：当时没有在执行 JS，或者等不到界面进程）';
  } catch (error) {
    return '（取调用栈失败：' + (error as Error).message + '）';
  }
}

const TICK_MS = 5_000;
const TIMEOUT_MS = 15_000;
const GRACE_MS = 10_000;

/** 只把连续前台使用期间的超时视作卡顿。后台、待机或换页前发出的心跳不能证明新页面的状态。 */
function watchResponsiveness(win: BrowserWindow, since: () => string, warn: (signal: AbortSignal) => Promise<void>): void {
  const wc = win.webContents;
  let suspended = false;
  let locked = false;
  let lastTick = Date.now();
  let resumeAt = 0;
  let pending: { sent: number } | undefined;
  let warning: { started: number; controller: AbortController; showing: boolean } | undefined;

  const reset = () => {
    pending = undefined;
    const old = warning;
    warning = undefined;
    old?.controller.abort();
  };
  const pause = () => {
    reset();
    resumeAt = Date.now() + GRACE_MS;
  };
  const clockJumped = () => Date.now() < lastTick || Date.now() - lastTick > 2 * TICK_MS;
  const foreground = () => {
    if (suspended || locked || Date.now() < resumeAt || clockJumped() || win.isDestroyed() ||
        !win.isVisible() || win.isMinimized() || wc.isLoading()) return false;
    // Windows 合盖不一定进入睡眠。窗口仍可能有焦点，需同时检查最近是否有用户输入。
    const state = powerMonitor.getSystemIdleState(TIMEOUT_MS / 1000);
    if (state === 'locked') return false;
    // 原生对话框打开时，主窗口本身会失焦。继续等心跳，以便恢复后关闭提示。
    return warning?.showing || (win.isFocused() && state !== 'idle');
  };

  const recover = () => {
    if (warning && !clockJumped()) {
      diagLog(`界面恢复响应（告警后 ${Math.round((Date.now() - warning.started) / 1000)} 秒）`);
    }
    reset();
  };
  const hang = async (how: string) => {
    if (warning || !foreground()) return;
    const current = { started: Date.now(), controller: new AbortController(), showing: false };
    warning = current;
    diagLog(`界面无响应（${how}，${since()}，前台，${powerMonitor.isOnBatteryPower() ? '电池' : '接电'}，系统空闲 ${powerMonitor.getSystemIdleTime()} 秒）`);
    const stack = await jsStack(win);
    if (warning !== current) return;
    if (!foreground()) return reset();
    diagLog('界面 JS 调用栈：\n' + stack);
    current.showing = true;
    try {
      await warn(current.controller.signal);
    } finally {
      current.showing = false;
    }
  };

  // 一轮检测只有一个计时器。先核对前后台和主进程计时，再判断在途心跳是否过期。
  const timer = setInterval(() => {
    const gap = clockJumped();
    lastTick = Date.now();
    if (gap) return pause();
    if (!foreground()) return reset();
    if (pending) {
      if (!warning && lastTick - pending.sent >= TIMEOUT_MS) void hang('15 秒没有回应心跳');
      return;
    }
    const probe = { sent: lastTick };
    pending = probe;
    void wc.executeJavaScript('0', false).then(() => {
      if (pending !== probe) return;
      if (clockJumped()) return pause();
      if (warning) diagLog(`心跳在 ${Math.round((Date.now() - probe.sent) / 1000)} 秒后才回应`);
      recover();
    }, () => {
      if (pending === probe) pending = undefined;
    });
  }, TICK_MS);

  wc.on('unresponsive', () => void hang('系统判定无响应'));
  wc.on('responsive', recover);
  wc.on('did-start-loading', reset);
  wc.on('render-process-gone', reset);
  win.on('blur', () => { if (!warning?.showing) reset(); });
  win.on('hide', reset);
  win.on('minimize', reset);
  const onSuspend = () => { suspended = true; reset(); };
  const onResume = () => { suspended = false; pause(); };
  const onLock = () => { locked = true; reset(); };
  const onUnlock = () => { locked = false; pause(); };
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('resume', onResume);
  powerMonitor.on('lock-screen', onLock);
  powerMonitor.on('unlock-screen', onUnlock);
  powerMonitor.on('on-battery', pause);
  powerMonitor.on('on-ac', pause);
  win.once('closed', () => {
    clearInterval(timer);
    reset();
    powerMonitor.off('suspend', onSuspend);
    powerMonitor.off('resume', onResume);
    powerMonitor.off('lock-screen', onLock);
    powerMonitor.off('unlock-screen', onUnlock);
    powerMonitor.off('on-battery', pause);
    powerMonitor.off('on-ac', pause);
  });
}

export interface WatchOptions {
  /** 这次启动是否开着显卡加速 */
  gpu: boolean;
  /** 关闭显卡加速并重启客户端 */
  disableGpuAndRelaunch(): void;
}

/**
 * 监视主窗口：前台界面无响应、界面进程崩溃、显卡进程崩溃时记录并提示。
 * 开着显卡加速时，提示里给出"关闭显卡加速并重启"；已经关了就给"重新加载界面"。同一类提示 10 分钟内最多一次。
 */
export function watchWindow(win: BrowserWindow, opts: WatchOptions): void {
  const startedAt = Date.now();
  const lastPrompt = new Map<string, number>();
  const since = () => `启动后 ${Math.round((Date.now() - startedAt) / 1000)} 秒`;

  const prompt = async (title: string, detail: string, signal?: AbortSignal) => {
    if (win.isDestroyed() || signal?.aborted || Date.now() - (lastPrompt.get(title) ?? -Infinity) < 10 * 60_000) return;
    lastPrompt.set(title, Date.now());
    const buttons = opts.gpu ? ['关闭显卡加速并重启', '继续等待', '打开诊断记录'] : ['重新加载界面', '继续等待', '打开诊断记录'];
    const tail = opts.gpu
      ? '\n\n如果反复出现，可以尝试关闭显卡加速并重启。'
      : '\n\n显卡加速已关闭。如果反复出现，请把诊断记录发给管理员。';
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', title, message: title, detail: detail + tail, buttons, signal,
      defaultId: signal ? 1 : 0, cancelId: 1, noLink: true,
    });
    if (signal?.aborted || win.isDestroyed()) return;
    if (response === 0) {
      diagLog(opts.gpu ? '用户选择：关闭显卡加速并重启' : '用户选择：重新加载界面');
      if (opts.gpu) opts.disableGpuAndRelaunch();
      else if (!win.isDestroyed()) win.webContents.reload();
    } else if (response === 2) shell.showItemInFolder(diagPath());
  };

  watchResponsiveness(win, since, signal => prompt('界面没有响应',
    `界面暂时未响应。可继续等待，恢复后此提示会自动关闭。诊断记录已保存（${diagPath()}）。`, signal));
  win.webContents.on('render-process-gone', (_e, d) => {
    diagLog(`界面进程退出：${d.reason}（退出码 ${d.exitCode}，${since()}）`);
    if (d.reason !== 'clean-exit') void prompt('界面进程意外退出', `原因：${d.reason}（退出码 ${d.exitCode}）。诊断记录已保存（${diagPath()}）。`);
  });
  win.webContents.on('preload-error', (_e, path, error) => diagLog(`预加载脚本出错：${path} ${error.message}`));
  win.webContents.on('did-fail-load', (_e, code, desc) => diagLog(`界面加载失败：${code} ${desc}`));
  let errors = 0;
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' && errors++ < 50) diagLog(`界面报错：${e.message} (${e.sourceId}:${e.lineNumber})`);
  });

  // 窗口等界面画出第一帧才显示；20 秒还没画出来就先显示出来并记录（多半是显卡问题）
  let painted = false;
  win.once('ready-to-show', () => (painted = true));
  setTimeout(() => {
    if (painted || win.isDestroyed()) return;
    diagLog(`界面 20 秒没有画出来（${win.webContents.isLoading() ? '还在加载' : '已加载'}）`);
    win.show();
    void prompt('界面没有显示出来', `SmartRouter Client 的界面启动后一直没有画出来，诊断记录已保存（${diagPath()}）。`);
  }, 20_000);

  app.on('child-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return;
    diagLog(`子进程退出：${d.type}${d.name ? ' ' + d.name : ''} ${d.reason}（退出码 ${d.exitCode}，${since()}）`);
    if (d.type === 'GPU' && opts.gpu) void prompt('显卡进程崩溃', `界面的显卡加速出错（${d.reason}），画面可能不再刷新、点击没有反应。诊断记录已保存（${diagPath()}）。`);
  });
}
