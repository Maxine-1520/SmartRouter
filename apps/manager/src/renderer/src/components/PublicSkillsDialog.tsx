import { DeleteOutlined, EditOutlined, ImportOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Empty, Input, Modal, Space, Spin, Tag, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { ServerView } from '@shared/types';
import { parsePublicSkill, type PublicChange, type PublicSkill, type PublicSkills } from '@shared/users';
import { readSkillDraft, skillLimit } from '../../../../../client/src/renderer/src/shell/skillDraft';

const api = window.claudefans.gateway;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const empty: PublicSkill = { name: '', description: '', instructions: '' };

export function PublicSkillsDialog({ server, close }: {
  server: Pick<ServerView, 'id' | 'index' | 'host'>; close(): void;
}) {
  const { modal, message } = App.useApp();
  const [data, setData] = useState<PublicSkills>();
  const [name, select] = useState('');
  const [draft, edit] = useState<PublicSkill>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const selected = data?.skills.find(s => s.name === name);
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(selected ?? empty);
  let invalid = '';
  if (draft) try {
    parsePublicSkill(draft);
    if (!selected && data?.skills.some(s => s.name === draft.name)) invalid = '已有同名公共技能。请改名，或返回列表选择原技能后编辑。';
  } catch (e) { invalid = clean(e); }
  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setError('');
    setBusy(true);
    try { await task(); } catch (e) { setError(clean(e)); }
    finally { setBusy(false); }
  };
  const show = (next: PublicSkills, selectedName = '') => {
    setData(next);
    edit(undefined);
    select(next.skills.find(s => s.name === selectedName)?.name ?? next.skills[0]?.name ?? '');
  };
  const reload = () => run(async () => show(await api.publicSkills(server.id), name));
  useEffect(() => {
    const timer = setTimeout(() => void reload(), 0);
    return () => clearTimeout(timer);
  }, [server.id]);
  const discard = (action: () => void) => {
    if (busy) return;
    if (!dirty) return action();
    modal.confirm({ title: '放弃尚未发布的技能修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: action });
  };
  const choose = (next: string, value?: PublicSkill) => discard(() => {
    setError('');
    select(next);
    edit(value);
  });
  const importFile = (input: File) => run(async () => {
    if (!/\.md$/i.test(input.name) || input.size > skillLimit) throw Error('请选择不超过 512 KiB 的 SKILL.md 文件');
    const bytes = await input.arrayBuffer();
    let source: string;
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw Error('请使用 UTF-8 编码的 SKILL.md 文件'); }
    const skill = readSkillDraft(source);
    select('');
    edit(skill);
  });
  const publish = (change: PublicChange) => run(async () => {
    const next = await api.publishSkill(server.id, change);
    show(next, 'skill' in change ? change.skill.name : '');
    message.success('skill' in change ? '公共技能已发布' : '公共技能已移除');
  });
  const save = () => {
    if (!data || !draft || invalid || !dirty || busy) return;
    const skill = parsePublicSkill(draft);
    modal.confirm({ title: (selected ? '更新公共技能 ' : '发布公共技能 ') + skill.name + '？',
      content: '此服务器上获授权的用户都能使用该技能。请先检查正文，确认其中没有密钥、不可信命令或私人信息。',
      okText: '确认发布', cancelText: '返回检查', onOk: () => publish({ revision: data.revision, skill }) });
  };
  const remove = () => {
    if (!selected || !data || busy) return;
    modal.confirm({ title: '移除公共技能 ' + selected.name + '？', content: '这将对本服务器所有用户生效，个人和项目中的同名技能不会被删除。',
      okText: '确认移除', cancelText: '取消', okButtonProps: { danger: true },
      onOk: () => publish({ revision: data.revision, remove: selected.name }) });
  };

  return <Modal open centered width={900} title={'公共技能 · #' + server.index + ' ' + server.host}
    closable={!busy} mask={{ closable: false }} keyboard={!busy} onCancel={() => discard(close)}
    footer={<Space wrap>
      {draft && <Button onClick={() => choose(name || data?.skills[0]?.name || '')} disabled={busy}>取消编辑</Button>}
      <Button disabled={busy} onClick={() => discard(close)}>关闭</Button>
      {draft && <Button type="primary" loading={busy} disabled={!dirty || !!invalid} onClick={save}>发布技能</Button>}
    </Space>}>
    <div className="usr-body">
      <div className="usr-row">
        <div>仅管理员可修改，普通用户须经 Key 授权后使用。{data && <Tag>版本 {data.revision}</Tag>}</div>
        <Button size="small" icon={<ReloadOutlined />} loading={busy} onClick={() => discard(reload)}>重新读取</Button>
      </div>
      {error && <Alert type="error" showIcon title={error} description={draft ? '已保留草稿。遇到版本冲突时，请先复制修改，再重新读取。' : undefined} />}
      {!data ? busy && <Spin /> : <div className="usr-split" inert={busy}>
        <aside>
          <Button icon={<PlusOutlined />} onClick={() => choose('', empty)}>新增公共技能</Button>
          <Button icon={<ImportOutlined />} onClick={() => file.current?.click()} disabled={!!draft}>导入 SKILL.md</Button>
          <input hidden aria-label="导入公共技能文件" type="file" accept=".md" ref={file} onChange={e => {
            const input = e.target.files?.[0];
            e.target.value = '';
            if (input) void importFile(input);
          }} />
          <div className="usr-items">
            {data.skills.map(item => <button type="button" key={item.name} aria-pressed={item.name === name} onClick={() => choose(item.name)}>
              <strong title={item.name}>{item.name}</strong>
              <small title={item.description}>{item.description}</small>
            </button>)}
          </div>
        </aside>
        <div className="usr-form">
          {draft ? <>
            <div className="usr-row"><strong>{selected ? '编辑公共技能' : '新建公共技能'}</strong>{dirty && <Tag color="orange">尚未发布</Tag>}</div>
            <div className="usr-note">只导入名称、描述和正文。正文以纯文本显示，不读取外部链接、脚本或同目录文件。</div>
            <label>技能名称<Input aria-label="技能名称" value={draft.name} disabled={!!selected}
              placeholder="例如 review-tests" onChange={e => edit({ ...draft, name: e.target.value })} /></label>
            <label>技能描述<Input aria-label="技能描述" value={draft.description} placeholder="简要说明用途"
              onChange={e => edit({ ...draft, description: e.target.value })} /></label>
            <label>技能正文<Input.TextArea rows={8} aria-label="技能正文" value={draft.instructions}
              onChange={e => edit({ ...draft, instructions: e.target.value })} /></label>
            {invalid && dirty && <Typography.Text type="danger">{invalid}</Typography.Text>}
          </> : selected ? <>
            <div className="usr-row">
              <strong>{selected.name}</strong>
              <Space>
                <Button icon={<EditOutlined />} onClick={() => edit(selected)}>编辑技能</Button>
                <Button danger icon={<DeleteOutlined />} onClick={remove}>移除技能</Button>
              </Space>
            </div>
            <p>{selected.description}</p>
            <Input.TextArea aria-label="查看技能正文" readOnly rows={12} value={selected.instructions} />
          </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无公共技能，可新建或导入 SKILL.md" />}
        </div>
      </div>}
    </div>
  </Modal>;
}
