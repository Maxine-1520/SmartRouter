import { App, Button, Empty, Input, Modal, Segmented, Space, Switch, Tag, Typography } from 'antd';
import { ArrowLeft, FileUp, Plus, Puzzle, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ConnState, KeyPolicy, Skill } from '@shared/types';
import { readSkillDraft, skillLimit, skillReady, type SkillDraft } from '../shell/skillDraft';
import { cleanError } from '../util';

const blank = { name: '', description: '', instructions: '' };
const label = (scope: string) => scope === 'admin' ? '公共' : scope === 'user' ? '个人' : '项目';

export function ProjectSkills({ projectId, conn }: { projectId: string; conn: ConnState }) {
  const p = conn.policy;
  if (conn.status !== 'connected' || !p || p.restrictReads || !(p.personalSkills || p.publicSkills || p.projectSkills)) return null;
  return <SkillPanel key={JSON.stringify([conn.origin, conn.keyId, projectId, p])} projectId={projectId} policy={p}/>;
}

function SkillPanel({ projectId, policy }: { projectId: string; policy: KeyPolicy }) {
  const api = window.claudefans.api;
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Skill[]>([]);
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState<{ skill: Skill; content: string }>();
  const [draft, setDraft] = useState<SkillDraft>();
  const [scope, setScope] = useState<'user'|'repo'>(policy.personalSkills ? 'user' : 'repo');
  const [filter, setFilter] = useState('all');
  const chooser = useRef<HTMLInputElement>(null);
  const scoped = policy.personalSkills || policy.publicSkills;
  const canAdd = policy.projectSkills || policy.personalSkills;
  const targets = [...(policy.personalSkills ? ['user'] : []), ...(policy.projectSkills ? ['repo'] : [])];
  const scopes = [...(policy.publicSkills ? ['admin'] : []), ...targets];
  const visible = items.filter(s => filter === 'all' || s.scope === filter);
  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await task(); } catch (e) { message.error(cleanError(e)); }
    finally { setBusy(false); }
  };
  const refresh = async () => {
    setItems([]);
    setItems(await api.skills!(projectId));
  };
  useEffect(() => { if (open) void run(refresh); }, [open]);
  const back = () => { setSource(undefined); setDraft(undefined); };
  const close = () => { back(); setItems([]); setOpen(false); };
  if (!api.skills) return null;
  return <>
    <Button className="desk-action" title="Codex 技能" aria-label="技能" icon={<Puzzle size={15}/>} size="small" type="text"
      onClick={() => setOpen(true)}>{window.claudefans.platform === 'desktop' && <span className="desk-caption">技能</span>}</Button>
    <Modal open={open} onCancel={close} title="Codex 技能" className="project-skills" footer={null} width={680} destroyOnHidden>
      <Space orientation="vertical" style={{ width: '100%' }}>
        {draft || source ? <Button icon={<ArrowLeft size={14}/>} onClick={back} disabled={busy}>返回列表</Button> :
          <Space wrap>
            {scopes.length > 1 && <Segmented value={filter} onChange={setFilter}
              options={['all', ...scopes].map(value => ({value, label:value === 'all' ? '全部' : label(value)}))}/>}
            {canAdd && <>
              <Button type="primary" icon={<Plus size={15}/>} disabled={busy} onClick={() => setDraft(blank)}>新建技能</Button>
              <Button icon={<FileUp size={15}/>} disabled={busy} onClick={() => chooser.current?.click()}>导入 SKILL.md</Button>
              <input hidden ref={chooser} type="file" accept=".md" onChange={e => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void run(async () => {
                  if (file.size > skillLimit) throw new Error('文件超过 512 KiB');
                  setDraft(readSkillDraft(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())));
                });
              }}/>
            </>}
            <Button type="text" icon={<RefreshCw size={14}/>} loading={busy} onClick={() => void run(refresh)}>刷新</Button>
          </Space>}
        {draft ? <>
          {targets.length > 1 && <Segmented value={scope} options={targets.map(value => ({ value, label: '保存为' + label(value) + '技能' }))}
            onChange={v => setScope(v as typeof scope)}/>}
          <Typography.Text type="secondary">
            {scope === 'user' ? '保存到个人目录，同一用户获得授权的 Key 可跨项目使用。' : '只保存在当前 VPS 项目的 .agents/skills 中。'}
            只导入名称、描述和正文，请在保存前检查指令。
          </Typography.Text>
          <Input placeholder="技能名称，例如 review-tests" maxLength={64} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}/>
          <Input placeholder="简短描述" maxLength={1024} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })}/>
          <Input.TextArea rows={9} placeholder="技能正文" maxLength={128000} value={draft.instructions} onChange={e => setDraft({ ...draft, instructions: e.target.value })}/>
          <Button type="primary" loading={busy} disabled={!skillReady(draft)} onClick={() => void run(async () => {
            await api.createSkill!(projectId, { ...draft, ...(scoped && { scope }) });
            back();
            setFilter('all');
            await refresh();
          })}>保存为{label(scope)}技能</Button>
        </> : source ? <>
          <strong>{label(source.skill.scope)}技能 · {source.skill.name}</strong>
          <Input.TextArea value={source.content} readOnly rows={14}/>
          {canAdd && <Button onClick={() => void run(async () => setDraft(readSkillDraft(source.content)))}>另存为新技能</Button>}
        </> : <>
          <Typography.Text type="secondary">{scoped
            ? '公共技能只读，个人技能可跨项目使用。插入草稿时会注明来源。'
            : '项目技能只用于当前 VPS 项目。'}</Typography.Text>
          {!busy && !visible.length && <Empty description="暂无可用技能"/>}
          {visible.map(item => {
            const group = items.filter(s => s.name === item.name && s.enabled);
            const ambiguous = item.enabled && group.filter(s => s.scope === item.scope).length > 1;
            const conflict = item.conflict || group.length > 1;
            const qualifier = scoped && item.scope ? '@' + item.scope : '';
            return <div key={item.id} className="skill-item">
              <div className="skill-info">
                <Tag color={item.scope === 'user' ? 'blue' : item.scope === 'admin' ? 'green' : undefined}>{label(item.scope)}</Tag>
                <strong>{item.name}</strong>
                {conflict && <Tag color="orange">{ambiguous ? '同一来源重名，请先处理冲突' : '同名技能'}</Tag>}
                <p>{item.description}</p>
              </div>
              <Space wrap size={6}>
                {item.canToggle && item.scope !== 'admin' ?
                  <Switch aria-label={'启用 ' + label(item.scope) + '技能 ' + item.name} checked={item.enabled} disabled={busy}
                    onChange={enabled => void run(async () => {
                      await api.toggleSkill!(projectId, item.id, enabled);
                      await refresh();
                    })}/> : <Tag>{item.enabled ? '只读' : '已停用'}</Tag>}
                <Button type="text" disabled={busy} onClick={() => void run(async () => setSource(await api.skill!(projectId, item.id)))}>源码</Button>
                <Button disabled={busy || !item.enabled || ambiguous || (!!conflict && !qualifier)} onClick={() => {
                  window.dispatchEvent(new CustomEvent('codex:compose', { detail: { text: '$' + item.name + qualifier + ' ' } }));
                  close();
                }}>插入草稿</Button>
              </Space>
            </div>;
          })}
        </>}
      </Space>
    </Modal>
  </>;
}
