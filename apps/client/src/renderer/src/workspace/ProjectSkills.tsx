import { App, Button, Empty, Input, Modal, Space, Switch, Typography } from 'antd';
import { ArrowLeft, FileUp, Plus, Puzzle, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Skill } from '@shared/types';
import { readSkillDraft, skillLimit, skillReady, type SkillDraft } from '../shell/skillDraft';
import { cleanError } from '../util';

const blank = { name: '', description: '', instructions: '' };

export function ProjectSkills({ projectId }: { projectId: string }) {
  const api = window.claudefans.api;
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Skill[]>([]);
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState('');
  const [draft, setDraft] = useState<SkillDraft>();
  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await task(); } catch (e) { message.error(cleanError(e)); }
    finally { setBusy(false); }
  };
  const refresh = async () => setItems(await api.skills!(projectId));
  useEffect(() => { if (open) void run(refresh); }, [open]);
  const back = () => { setSource(''); setDraft(undefined); };
  return <>
    <Button className="desk-action" title="项目技能" aria-label="技能" icon={<Puzzle size={15}/>} size="small" type="text"
      onClick={() => setOpen(true)}><span className="desk-caption">技能</span></Button>
    <Modal open={open} onCancel={() => setOpen(false)} title="项目技能" className="project-skills" footer={null} width={640}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <Typography.Text type="secondary">Codex · VPS 项目目录 <code>.agents/skills</code></Typography.Text>
        {draft || source ? <Button icon={<ArrowLeft size={14}/>} onClick={back} disabled={busy}>返回列表</Button> :
          <Space wrap>
            <Button type="primary" icon={<Plus size={15}/>} disabled={busy} onClick={() => setDraft(blank)}>新建技能</Button>
            <Button icon={<FileUp size={15}/>} disabled={busy} onClick={() => document.getElementById('skill-import')?.click()}>导入 SKILL.md</Button>
            <input hidden id="skill-import" type="file" accept=".md" onChange={e => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void run(async () => {
                if (file.size > skillLimit) throw new Error('文件超过 512 KiB');
                setDraft(readSkillDraft(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())));
              });
            }}/>
            <Button type="text" icon={<RefreshCw size={14}/>} loading={busy} onClick={() => void run(refresh)}>刷新</Button>
          </Space>}
        {draft ? <>
          <Typography.Text type="secondary">保存在服务器当前项目的 .agents/skills 中。只导入名称、描述和正文，请在保存前检查指令。</Typography.Text>
          <Input placeholder="技能名称，例如 review-tests" maxLength={64} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}/>
          <Input placeholder="简短描述" maxLength={1024} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })}/>
          <Input.TextArea rows={10} placeholder="技能正文" maxLength={128000} value={draft.instructions} onChange={e => setDraft({ ...draft, instructions: e.target.value })}/>
          <Button type="primary" loading={busy} disabled={!skillReady(draft)} onClick={() => void run(async () => {
            await api.createSkill!(projectId, draft);
            back();
            await refresh();
          })}>保存为项目技能</Button>
        </> : source ? <>
          <Input.TextArea value={source} readOnly rows={14}/>
          <Button onClick={() => void run(async () => setDraft(readSkillDraft(source)))}>另存为新技能</Button>
        </> : <>
          {!busy && !items.length && <Empty description="尚无项目技能"/>}
          {items.map(item => <div key={item.id} className="skill-item">
            <Puzzle size={17}/>
            <div><strong>{item.name}</strong><p>{item.description}</p></div>
            <Switch aria-label={'启用 ' + item.name} checked={item.enabled} disabled={busy || !item.canToggle} onChange={enabled => void run(async () => {
              const updated = await api.toggleSkill!(projectId, item.id, enabled);
              setItems(list => list.map(x => x.id === item.id ? updated : x));
            })}/>
            <Button type="text" disabled={busy} onClick={() => void run(async () => setSource((await api.skill!(projectId, item.id)).content))}>源码</Button>
            <Button disabled={busy || !item.enabled} onClick={() => {
              window.dispatchEvent(new CustomEvent('codex:compose', { detail: { text: '$' + item.name + ' ' } }));
              setOpen(false);
            }}>插入草稿</Button>
          </div>)}
        </>}
      </Space>
    </Modal>
  </>;
}
