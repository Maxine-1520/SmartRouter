import { CheckCircleFilled, ClockCircleOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Checkbox, Drawer, Form, Input, List, Modal, Select, Space, Spin, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { JobView, ServerInfoView, ServerView } from '@shared/types';
import { codexUpdateAvailable, deploymentAvailable, deploymentSelection, stepDone, stepReady } from '@shared/deployment';
import { JobLog } from './JobLog';

const api = window.claudefans;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 安装远程 Codex 所需的服务，模型更新在维护模块。 */
const STEPS = [
  { id: 'account', title: '更新系统并设置工作用户', desc: '先完成系统更新，再创建开发账户和配置机器名称。' },
  { id: 'localization', title: '本土化设置', desc: '选择服务器所在地的时区与系统语言。' },
  { id: 'desktop', title: '安装虚拟桌面', desc: '安装 XFCE 与 xrdp，只能经 SSH 隧道访问。' },
  { id: 'chrome', title: '安装 Chrome', desc: '使用 Google 官方软件源安装浏览器。' },
  { id: 'input', title: '安装中文输入法', desc: '安装拼音输入法与中文字体。' },
  { id: 'cloud', title: '安装 CloudCLI', desc: '安装 CloudCLI 和配套的目标、上下文组件。服务会重启，现有工作账户与对话保留。' },
  {
    id: 'codex',
    title: '安装 Codex',
    desc: '安装或更新 Codex 和 SDK，保留已有模型清单。首次安装后请用工作账户运行 codex login，再到维护模块更新 GPT 模型。',
  },
] as const;

const LOCALES = [
  { value: 'jp', label: '日本', timezone: 'Asia/Tokyo', locale: 'ja_JP.UTF-8' },
  { value: 'us_la', label: '美国 · 洛杉矶', timezone: 'America/Los_Angeles', locale: 'en_US.UTF-8' },
  { value: 'us_ny', label: '美国 · 纽约', timezone: 'America/New_York', locale: 'en_US.UTF-8' },
  { value: 'sg', label: '新加坡', timezone: 'Asia/Singapore', locale: 'en_SG.UTF-8' },
  { value: 'gb', label: '英国', timezone: 'Europe/London', locale: 'en_GB.UTF-8' },
  { value: 'de', label: '德国', timezone: 'Europe/Berlin', locale: 'de_DE.UTF-8' },
  { value: 'kr', label: '韩国', timezone: 'Asia/Seoul', locale: 'ko_KR.UTF-8' },
];

const order = STEPS.map((s) => s.id);
const blankAccount = { username: '', password: '', hostname: '' };

export function DeployDrawer({ server, open, onClose }: { server: ServerView; open: boolean; onClose(): void }) {
  const { message, modal } = AntApp.useApp();
  const [info, setInfo] = useState<ServerInfoView>();
  const [error, setError] = useState<string>();
  const [job, setJob] = useState<JobView>();
  const [selected, setSelected] = useState<string[]>([]);
  const [account, setAccount] = useState(blankAccount);
  const [draft, setDraft] = useState(blankAccount);
  const [region, setRegion] = useState<string>();
  const [accountOpen, setAccountOpen] = useState(false);

  const load = () => {
    setError(undefined);
    api.ops.inspect(server.id).then(setInfo, (e) => setError(clean(e)));
  };
  useEffect(() => {
    if (!open) { setAccount(blankAccount); setDraft(blankAccount); setAccountOpen(false); setSelected([]); return; }
    setInfo(undefined);
    load();
    void api.ops.job(server.id).then(setJob);
    return api.ops.onJob((id, j) => {
      if (id !== server.id) return;
      setJob(j);
      if (!j.running) load(); // 任务结束后刷新各步骤状态
    });
  }, [open, server.id]);

  const running = job?.running ?? false;
  const optionsFor = (step: string): Record<string, unknown> | null => {
    if (step === 'account') return { ...account, replaceUsername: account.username && account.username !== info?.username ? info?.username : undefined };
    if (step === 'localization') {
      const l = LOCALES.find((x) => x.value === region);
      return l ? { timezone: l.timezone, locale: l.locale } : null;
    }
    return {};
  };

  const reinstallCloud = async () => {
    if (!info || running || !stepReady(info, 'cloud')) return;
    if (!await modal.confirm({
      title: '完整重装 CloudCLI？', okText: '确认重装', cancelText: '取消', okButtonProps: { danger: true },
      content: '会重新检查系统依赖、执行初始化、重建标准服务单元并重启 CloudCLI。正在运行的任务会中断，自定义启动参数和资源限制可能被覆盖。请先备份自定义配置。只需更新目标和上下文时，请使用“更新组件”。',
    })) return;
    try { await api.ops.deploy(server.id, 'cloud', { fullInstall: true }); }
    catch (e) { message.error(clean(e)); }
  };

  const start = async (steps: string[]) => {
    if (!info || !steps.length || deploymentSelection(info, order, steps).length !== steps.length) {
      return void message.warning('请先选择工作用户和所需组件，或刷新部署状态');
    }
    const needsLocale = steps.includes('localization') && !region;
    if (needsLocale) return void message.warning('请先选择服务器所在地（本土化设置）');
    if (steps.includes('account') && account.password && account.password.length < 12) return void message.warning('工作密码至少 12 位');
    const changingUser = steps.includes('account') && info.username && account.username && info.username !== account.username;
    if (changingUser && !(await modal.confirm({
      title:'切换 VPS 工作用户？', okText:'创建并切换', cancelText:'取消', okButtonProps:{danger:true},
      content:'从 ' + info.username + ' 切换为 ' + account.username + ' 会停止原有 CloudCLI。新用户有独立的服务和工作目录，原项目和会话不会自动迁移。只想更新现有环境时请保留原用户名。',
    }))) return;
    if (!changingUser && info.cloudReady && (steps.includes('cloud') || steps.includes('codex')) &&
        !(await modal.confirm({ title:'继续更新服务器组件？', okText:'继续', cancelText:'取消',
          content:'更新服务程序或 Codex 可能会重启 CloudCLI，正在运行的任务会中断。请在任务结束后操作。' }))) return;
    try {
      if (steps.length === 1) await api.ops.deploy(server.id, steps[0]!, optionsFor(steps[0]!)!);
      else await api.ops.deployAll(server.id, steps.map((step) => ({ step, options: optionsFor(step)! })));
    } catch (e) {
      message.error(clean(e));
    }
  };

  const plan = info ? deploymentSelection(info, order, selected) : [];
  return (
    <Drawer open={open} onClose={onClose} title={`#${server.index} ${server.host} · 部署模块`} width={760} destroyOnHidden>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      {!info && !error && <Spin />}
      {info && (
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <Typography.Text type="secondary">
            {info.osName} · {info.architecture} · {info.cpuCount} 核 · 内存 {(info.memoryBytes / 2 ** 30).toFixed(1)} GB · 可用磁盘 {(info.diskFreeBytes / 2 ** 30).toFixed(0)} GB
            {info.username && ` · 工作用户 ${info.username}`}
          </Typography.Text>
          <List
            bordered
            dataSource={[...STEPS]}
            renderItem={(s) => {
              const ok = stepDone(info, s.id);
              const available = deploymentAvailable(info, s.id);
              const updating = s.id === 'cloud' && info.cloudNeedsUpdate && info.cloudReady;
              const adapter = s.id === 'cloud' && info.cloudReady && !updating && info.codexAdapterCurrent === false;
              const codexUpdate = s.id === 'codex' && info.statuses.codex && codexUpdateAvailable(info);
              const unverified = s.id === 'codex' && ok && info.codexTargetVersion &&
                (info.codexVersion !== info.codexTargetVersion || info.codexSdkVersion !== info.codexTargetVersion);
              return (
                <List.Item
                  actions={[
                    s.id === 'account' && <Button key="c" size="small" onClick={() => { setDraft(account); setAccountOpen(true); }}>自定义</Button>,
                    s.id === 'localization' && <Select key="r" size="small" style={{ width: 140 }} placeholder="选择所在地" value={region} onChange={setRegion} options={LOCALES} />,
                    s.id === 'cloud' && (info.cloudReady || info.cloudVersion) &&
                      <Button key="full" type="text" size="small" disabled={running || !stepReady(info, s.id)} onClick={() => void reinstallCloud()}>完整重装</Button>,
                    <Button
                      key="i"
                      size="small"
                      type={ok ? 'default' : 'primary'}
                      disabled={running || !stepReady(info, s.id)}
                      onClick={() => void start([s.id])}
                    >
                      {updating ? '更新' : adapter ? '更新组件' : codexUpdate ? '更新 Codex' : ok ? s.id === 'cloud' ? '检查组件' : '重新安装' : '安装'}
                    </Button>,
                  ].filter(Boolean)}
                >
                  <List.Item.Meta
                    avatar={<Checkbox disabled={running || !stepReady(info, s.id, plan)} checked={plan.includes(s.id)}
                      onChange={(e) => setSelected(deploymentSelection(info, order, e.target.checked ? [...plan,s.id] : plan.filter((x) => x !== s.id))) } />}
                    title={<Space>{ok ? <CheckCircleFilled style={{ color: '#52c41a' }} /> : <ClockCircleOutlined style={{ color: '#bbb' }} />}{s.title}
                      {!available && <Tag>当前架构不支持</Tag>}
                      {s.id === 'cloud' && info.cloudVersion && <Tag color={updating ? 'gold' : undefined}>{info.cloudVersion}{updating && info.cloudTargetVersion ? ' → ' + info.cloudTargetVersion : ''}</Tag>}
                      {adapter && <Tag color="gold">目标与上下文组件可更新</Tag>}
                      {codexUpdate && <Tag color="gold">更新至 {info.codexTargetVersion}</Tag>}
                      {unverified && <Tag>保留自管版本</Tag>}
                      {ok && !unverified && <Tag color="green">已完成</Tag>}</Space>}
                    description={s.id === 'codex' && !info.cloudReady ? '请先安装或同时选中 CloudCLI。' + s.desc : s.desc}
                  />
                </List.Item>
              );
            }}
          />
          <Space>
            <Button type="primary" disabled={running || plan.length === 0} onClick={() => void start(plan)}>
              一键部署所选（{plan.length}）
            </Button>
            <Button onClick={() => setSelected(deploymentSelection(info, order))} disabled={running}>选中未完成的</Button>
            <Button onClick={load}>刷新状态</Button>
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            安装在服务器上作为后台任务运行：SSH 断开、关闭这个窗口或管理端都不会中断；重新打开时会自动接着显示进度。
          </Typography.Text>
          <JobLog job={job} />
        </Space>
      )}
      <Modal open={accountOpen} title="工作用户设置" onCancel={() => setAccountOpen(false)} onOk={() => { setAccount(draft); setAccountOpen(false); }} okText="保存">
        <Form layout="vertical">
          <Form.Item label="工作用户名" extra="留空沿用现有工作用户。新建时默认 workspace，限 2–31 位小写字母、数字、下划线或短横线。">
            <Input placeholder={info?.username || "workspace"} value={draft.username} onChange={(e) => setDraft((a) => ({ ...a, username: e.target.value.trim() }))} />
          </Form.Item>
          <Form.Item label="工作密码" extra="至少 12 位。留空保留现有密码，新建账户时自动生成。">
            <Input.Password value={draft.password} onChange={(e) => setDraft((a) => ({ ...a, password: e.target.value }))} autoComplete="off" />
          </Form.Item>
          <Form.Item label="机器名称" extra="留空则自动生成">
            <Input value={draft.hostname} onChange={(e) => setDraft((a) => ({ ...a, hostname: e.target.value.trim() }))} />
          </Form.Item>
        </Form>
      </Modal>
    </Drawer>
  );
}
