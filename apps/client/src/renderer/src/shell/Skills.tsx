import { App as AntApp, Button, Input, Modal, Select, Switch, Tooltip } from 'antd';
import { ArrowUpRight, BookOpen, Check, CircleAlert, FileCode2, FileUp, Copy, LoaderCircle, Plus, RefreshCw, Search, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Skill } from '@shared/types';
import { bridge, useStudio } from './controller';
import { Placeholder, ToolButton } from './ui';
import { cleanError } from '../util';

import { readSkillDraft, skillLimit, skillNameValid, skillReady, type SkillDraft } from './skillDraft';
const scope = (skill:Skill) => {
  const key = skill.scope.toLowerCase();
  return key === 'project' || key === 'repo' ? '项目' : key === 'user' ? '个人' : key === 'system' ? '系统' : key === 'admin' ? '管理员' : skill.scope;
};

function CreateSkill({ initial, close }: { initial?:SkillDraft; close():void }) {
  const s = useStudio();
  const { message } = AntApp.useApp();
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [instructions, setInstructions] = useState(initial?.instructions ?? '');
  const [saving, setSaving] = useState(false);
  const valid = skillNameValid(name);
  const duplicate = s.skills.some((skill) => scope(skill) === '项目' && skill.name === name);
  const ready = !duplicate && skillReady({ name, description, instructions }) && s.online && !s.project?.standalone;
  const submit = async () => {
    if (!s.project || !bridge.api.createSkill || saving || !ready) return;
    setSaving(true);
    try {
      await bridge.api.createSkill(s.project.projectId, { name, description:description.trim(), instructions:instructions.trim() });
      message.success('已将 $' + name + ' 添加到项目');
      close();
      await s.reloadSkills();
    } catch (e) { s.showError(e); } finally { setSaving(false); }
  };
  return <Modal open width={590} title={initial ? '检查技能内容' : '新建技能'} onCancel={() => !saving && close()} okText="创建" cancelText="取消" confirmLoading={saving}
    okButtonProps={{ disabled:!ready }} onOk={() => void submit()}>
    {initial && <p className="st-import-hint">只导入名称、描述和正文。附带脚本、其他配置及资源不会上传。请检查正文中引用的文件和操作是否可信。</p>}
    <div className="st-field"><label htmlFor="skill-name">名称</label>
      <Input id="skill-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="review-tests" status={name && (!valid || duplicate) ? 'error' : undefined}/>
      <span className="st-hint">{duplicate ? '项目中已存在该名称，请改名后创建。' : '使用小写字母、数字和连字符。输入 $' + (name || 'review-tests') + ' 即可调用。'}</span>
    </div>
    <div className="st-field"><label htmlFor="skill-description">描述</label>
      <Input id="skill-description" value={description} maxLength={1024} onChange={(e) => setDescription(e.target.value)} placeholder="说明这项技能适用于哪些任务"/>
    </div>
    <div className="st-field"><label htmlFor="skill-content">操作说明</label>
      <Input.TextArea id="skill-content" autoSize={{minRows:6,maxRows:11}} value={instructions} onChange={(e) => setInstructions(e.target.value)}
        maxLength={128000} placeholder="写下 Codex 应遵循的步骤和预期结果，支持 Markdown。"/>
      <span className="st-hint">保存到 VPS 上「{s.project?.displayName}」项目的技能目录。</span>
    </div>
  </Modal>;
}

export function Skills() {
  const s = useStudio();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Skill | null>(null);
  const [create, setCreate] = useState<{initial?:SkillDraft}>();
  const [filter, setFilter] = useState('全部');
  const [detail, setDetail] = useState('');
  const [error, setError] = useState('');
  const [changing, setChanging] = useState<string[]>([]);
  const seq = useRef(0);
  const { message } = AntApp.useApp();
  const supported = !!(s.capabilities?.skills && bridge.api.skills);
  const projectId = s.project?.projectId === '@standalone' ? undefined : s.project?.projectId;
  useEffect(() => { setCreate(undefined); setSelected(null); setFilter('全部'); return () => { seq.current++; }; }, [projectId]);
  const file = useRef<HTMLInputElement>(null);
  const canCreate = !!(projectId && s.project && !s.project.standalone && bridge.api.createSkill);
  const importDocument = async (doc:File) => {
    const n = ++seq.current;
    try {
      if (doc.size > skillLimit) throw new Error('技能文件不能超过 512 KB。');
      if (!/\.md$/i.test(doc.name)) throw new Error('请选择 Markdown 格式的 SKILL.md。');
      const contents = new TextDecoder('utf-8', {fatal:true}).decode(await doc.arrayBuffer());
      if (seq.current === n) setCreate({initial:readSkillDraft(contents)});
    } catch (e) {
      if (seq.current === n) message.error(e instanceof TypeError ? '请选择 UTF-8 编码的技能文件。' : cleanError(e));
    }
  };
  const duplicateSkill = (source:Skill) => {
    try {
      const draft = readSkillDraft(detail);
      const stem = draft.name.slice(0,59).replace(/-+$/,'');
      setCreate({initial:{...draft, name:stem + '-copy'}});
      setSelected(null);
    } catch {
      const instructions = detail.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/,'').trim();
      const name = source.name.slice(0,59).replace(/-+$/,'') + '-copy';
      const draft = { name, description:source.description, instructions };
      if (!skillReady(draft)) { message.error('当前技能内容无法直接复制，请检查源文件。'); return; }
      setCreate({initial:draft}); setSelected(null);
    }
  };
  const inspect = async (skill:Skill) => {
    if (!bridge.api.skill) return;
    setDetail(''); setError(''); setSelected(skill);
    const n = ++seq.current;
    try {
      const result = await bridge.api.skill(skill.id,projectId);
      if (n === seq.current) { setSelected(result.skill); setDetail(result.content || '未提供更多说明'); }
    } catch (e) { if (n === seq.current) setError(cleanError(e)); }
  };
  const toggle = async (skill:Skill) => {
    if (!skill.canToggle || !bridge.api.toggleSkill || changing.includes(skill.id)) return;
    setChanging((v) => [...v,skill.id]);
    try {
      const result = await bridge.api.toggleSkill(skill.id,!skill.enabled,projectId);
      setSelected((prev) => prev?.id === skill.id ? result : prev);
      await s.reloadSkills();
      message.success(result.enabled ? '已启用' : '已停用');
    } catch (e) { s.showError(e); }
    finally { setChanging((old) => old.filter((id) => id !== skill.id)); }
  };
  const useSkill = (skill:Skill) => {
    if (!skill.enabled || !s.project) return;
    s.compose('$' + skill.name + ' ');
  };
  if (!supported) return <Placeholder icon={<BookOpen size={31}/>} title="服务器未提供技能目录"
    description="读取和管理 VPS 上的 Codex 技能需要 SmartRouter 网关 0.40.0 或更高版本。">
    <Button onClick={() => s.setSetting('connection')}>查看连接</Button>
  </Placeholder>;

  const match = s.skills.filter((v) => (filter === '全部' || (filter === '已启用' ? v.enabled : scope(v) === filter))
    && [v.name,v.displayName,v.description,v.shortDescription].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <div className="st-page-heading st-skill-heading"><div><h1>技能</h1>
      <div className="st-skill-project">
        {s.folders.length > 0 ? <Select variant="borderless" aria-label="技能所属项目"
          value={s.project?.standalone ? undefined : projectId} placeholder="选择项目"
          options={s.folders.map((p) => ({ label:p.displayName, value:p.projectId }))}
          onChange={(id:string) => { if (id !== projectId) s.go({ page:'skills', projectId:id }); }}/>
          : <span>VPS</span>}
        <span>在对话中输入 $ 调用技能</span>
      </div></div>
      <div className="st-actions">
        <ToolButton tip="刷新技能" disabled={s.skillsLoading} onClick={() => void s.reloadSkills()}><RefreshCw size={16} className={s.skillsLoading ? 'st-spin' : ''}/></ToolButton>
        {canCreate && <>
          <input ref={file} type="file" hidden accept=".md,text/markdown" aria-label="选择技能文件"
            onChange={(e) => {
              const selected = e.currentTarget.files?.[0];
              e.currentTarget.value = '';
              if (selected) void importDocument(selected);
            }}/>
          <ToolButton tip="导入 SKILL.md" onClick={() => file.current?.click()}><FileUp size={17}/></ToolButton>
          <Button type="primary" icon={<Plus size={16}/>} onClick={() => setCreate({})}>新建技能</Button></>}
      </div>
    </div>
    <div className="st-filters">
      <div className="st-filter-group">{['全部','已启用', ...new Set(s.skills.map(scope).filter(Boolean))].map((key) =>
        <button key={key} aria-pressed={key === filter} onClick={() => setFilter(key)}>{key}</button>)}</div>
      <Input allowClear prefix={<Search size={15}/>} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索技能" aria-label="搜索技能"/>
    </div>
    {s.skillsError && <Placeholder icon={<CircleAlert size={26}/>} title="无法加载技能" description={s.skillsError}><Button onClick={() => void s.reloadSkills()}>重试</Button></Placeholder>}
    {!s.skillsError && !match.length && (s.skillsLoading ?
      <Placeholder icon={<LoaderCircle className="st-spin" size={25}/>} title="正在读取技能"/> :
      <Placeholder icon={<Sparkles size={26}/>} title={s.skills.length ? '没有匹配的技能' : '还没有技能'} description={s.skills.length ? '试试其他关键词。' : '创建技能，让 Codex 在同类任务中沿用你的操作步骤。'}/>)}
    <div className="st-skills">
      {match.map((v) => <article key={v.id} className="st-skill">
        <button className="st-skill-text" onClick={() => void inspect(v)} title="查看技能说明">
          <span className="st-skill-icon"><FileCode2 size={22}/></span>
          <span className="st-skill-body"><b>{v.displayName || v.name}</b><small>{v.shortDescription || v.description}</small></span>
        </button>
        <div className="st-skill-foot">
          <span>{scope(v)}</span>
          {v.canToggle && bridge.api.toggleSkill ? <Switch size="small" aria-label={'启用 ' + v.name} checked={v.enabled} loading={changing.includes(v.id)} onChange={() => void toggle(v)}/> :
            <span className="st-skill-state">{v.enabled && <Check size={12}/>}{v.enabled ? '已启用' : '已停用'}</span>}
          <div className="st-flex"/>
          <Tooltip title={!s.project ? '请先选择项目' : !v.enabled ? '请先启用技能' : '添加到输入框'}>
            <button className="st-inline" disabled={!v.enabled || !s.project} onClick={() => useSkill(v)}>使用<ArrowUpRight size={14}/></button>
          </Tooltip>
        </div>
      </article>)}
    </div>
    {create && <CreateSkill initial={create.initial} close={() => { setFilter('全部'); setQuery(''); setCreate(undefined); }}/> }
    {selected && <Modal open width={650} title={selected.displayName || selected.name} cancelText="关闭" okText="在对话中使用"
      okButtonProps={{ disabled:!selected.enabled || !s.project }} onOk={() => useSkill(selected)} onCancel={() => { seq.current++; setSelected(null); }}>
      <p className="st-hint">{selected.description}</p>
      {!!detail && !error && <div className="st-copy-skill">
        <span>{scope(selected)} · SKILL.md</span>
        <button onClick={() => void navigator.clipboard.writeText(detail).then(() => message.success('已复制技能源码'), s.showError)}><Copy size={14}/>复制源码</button>
        {canCreate && <button onClick={() => duplicateSkill(selected)}><Plus size={14}/>另存为项目技能</button>}
      </div>}
      {error ? <div role="alert" className="st-hint">{error}</div> : <pre className="st-skill-source">{detail || '读取中…'}</pre>}
    </Modal>}
  </>;
}
