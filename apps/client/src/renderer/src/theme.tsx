import { App as AntApp, ConfigProvider, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
type Resolved = 'light' | 'dark';

const STORAGE = 'claudefans.theme';

/** 同步 Electron 原生标题栏、弹层与工作区主题。 */
const PALETTE: Record<Resolved, { accent: string; bg: string; panel: string; elevated: string; border: string; text: string }> = {
  light: { accent: '#0969da', bg: '#ffffff', panel: '#ffffff', elevated: '#ffffff', border: '#e2e2e2', text: '#171717' },
  dark: { accent: '#78b5ff', bg: '#212121', panel: '#2b2b2b', elevated: '#2d2d2d', border: '#414141', text: '#f3f3f3' },
};

const ThemeCtx = createContext<{ mode: ThemeMode; resolved: Resolved; setMode(m: ThemeMode): void }>({ mode: 'system', resolved: 'light', setMode: () => undefined });

export const useTheme = () => useContext(ThemeCtx);

function readMode(): ThemeMode {
  try {
    const v = localStorage.getItem(STORAGE);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function ThemeRoot({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readMode);
  const media = useMemo(() => window.matchMedia('(prefers-color-scheme: dark)'), []);
  const [systemDark, setSystemDark] = useState(media.matches);
  useEffect(() => {
    const on = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    media.addEventListener('change', on);
    return () => media.removeEventListener('change', on);
  }, [media]);
  const resolved: Resolved = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
    // 标题栏右上角的系统按钮跟随主题
    const chrome = resolved === 'dark' ? ['#141414', '#d0d0d0', '#212121'] : ['#f7f7f7', '#535353', '#ffffff'];
    window.claudefansWindow?.setChrome(chrome[0]!, chrome[1]!, chrome[2]!);
  }, [resolved]);
  const setMode = (m: ThemeMode) => {
    setModeState(m);
    try {
      localStorage.setItem(STORAGE, m);
    } catch {
      /* 偏好保存失败不影响使用 */
    }
  };
  const p = PALETTE[resolved];
  return (
    <ThemeCtx.Provider value={{ mode, resolved, setMode }}>
      <ConfigProvider
        locale={zhCN}
        theme={{
          algorithm: resolved === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
          token: {
            colorPrimary: p.accent,
            colorBgBase: p.bg,
            colorBgContainer: p.panel,
            colorBgElevated: p.elevated,
            colorBorder: p.border,
            colorBorderSecondary: p.border,
            colorTextBase: p.text,
            borderRadius: 8,
            fontSize: 13,
            fontFamily: 'var(--font-ui)',
            motionDurationMid: '0.18s',
            // 关掉所有组件的打开/关闭动画（对话框、确认框、提示消息等）：个别电脑和鸿蒙手机上动画会卡在中途，
            // 对话框看得见却点不动（贴 Key、换 Key 时的确认框都遇到过）
            motion: false,
          },
          components: { Modal: { borderRadiusLG: 16 }, Button: { primaryShadow: 'none', defaultShadow: 'none' } },
        }}
      >
        <AntApp>{children}</AntApp>
      </ConfigProvider>
    </ThemeCtx.Provider>
  );
}
