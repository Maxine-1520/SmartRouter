import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import type WebSocket from 'ws';
import type { Gateway } from './server.js';
import { UpstreamError } from './cloudcli.js';
import { atomicWrite, policyOf, providerDenied, type KeyRecord } from './state.js';
import { applyCloudContext, resolveRunContext } from './run-context.js';

type Frame = Record<string,unknown>;
type Follow = 'none'|'waiting'|'provider'|'sending'|'answered'|'unknown'|'cancelled';
type Status = 'running'|'completed'|'stopped'|'failed'|'unknown';
interface Task {
  id:string; sessionId:string; keyId:string; created:number; path:string; revision:number;
  source:'cloud'|'host'|'server'; provider:'claude'|'codex'|'native';
  started:number; ended?:number; description:string; status:Status; exitCode?:number;
  mode:'notify'|'success'|'analyze'|'provider'; follow:Follow; summary?:string;
}
const publicView = ({id,source,started,ended,description,status,exitCode,follow,summary,mode}:Task) =>
  ({id,source,started,ended,description,status,exitCode,follow,summary,mode});
const invalid = () => new UpstreamError(400,'后台任务或参数无效','INVALID_TASK');
const stopped = new Set(['killed','stopped','cancelled','canceled']);

/** CloudCLI 自己负责 Claude 续聊。只有显式登记的外部任务可由网关发起额外一轮。 */
export class Tasks {
  private records: Task[] = [];
  private readonly file: string;
  private socket?: WebSocket;
  private connecting = false;
  private watches = new Set<string>();
  private stopped = false;
  private chain = Promise.resolve();
  private dispatching = new Set<string>();
  constructor(private gateway: Gateway, stateDir: string) {
    this.file = join(stateDir,'tasks.json');
    if (existsSync(this.file)) {
      this.records = JSON.parse(readFileSync(this.file,'utf8'));
      for (const t of this.records) if (t.follow === 'sending') t.follow = 'unknown';
    }
  }
  private valid(t:Task, key?:KeyRecord) {
    const {state} = this.gateway;
    return key && !key.revokedAt && key.id === t.keyId && key.createdAt === t.created &&
      state.byDigest(key.digest) === key && key.projects.includes(t.path) && state.folderRevision(key.id,t.path) === t.revision &&
      (t.provider === 'native' ? policyOf(key).native : !policyOf(key).nativeOnly) &&
      !providerDenied(key,t.provider === 'native' ? 'codex' : t.provider);
  }
  view(key:KeyRecord,sessionId:string) {
    return this.records.filter(t=>t.sessionId===sessionId && this.valid(t,key)).slice(0,30).map(publicView);
  }
  private save(t:Task) {
    const others = this.records.filter(x => !(x.id===t.id && x.sessionId===t.sessionId && x.keyId===t.keyId && x.source===t.source));
    let settled = 0;
    const records = [t,...others].filter(x=>x.status==='running' || x.follow==='waiting' || x.follow==='sending' || ++settled<=500);
    atomicWrite(this.file, JSON.stringify(records));
    this.records = records;
    const key = this.gateway.state.ownerOfProject(t.path);
    if (key && this.valid(t,key)) this.gateway.hub.notifyWatchers(t.keyId,t.sessionId,
      {kind:'cf_tasks',sessionId:t.sessionId,tasks:this.view(key,t.sessionId)});
  }
  private base(key:KeyRecord,path:string,sessionId:string,id:string) {
    return {keyId:key.id,created:key.createdAt,path,sessionId,id,
      revision:this.gateway.state.folderRevision(key.id,path),started:Date.now()};
  }
  observe(f:Frame) {
    if (this.stopped || typeof f.sessionId !== 'string') return;
    const sid = f.sessionId;
    if (f.kind === 'complete' || f.kind === 'protocol_error' || f.kind === 'error' || f.kind === 'cf_context_rejected') {
      const t = this.records.find(x=>x.sessionId===sid && x.follow==='sending');
      if (t) {
        try { this.save({...t,follow:f.kind==='complete' && !f.error && !f.aborted && !f.exitCode ? 'answered' : 'unknown'}); }
        catch { console.warn('无法保存任务回复状态'); }
      }
      return;
    }
    if (f.kind !== 'task_status' && f.kind !== 'cf_background_complete') return;
    this.chain = this.chain.then(async () => {
      const path = await this.gateway.ownership.sessionPath(sid);
      const key = path && this.gateway.state.ownerOfProject(path);
      if (!path || !key || this.stopped || !await this.gateway.ownership.ownsSession(key,sid)) return;
      const same = (t:Task) => t.source==='cloud' && t.sessionId===sid && this.valid(t,key);
      if (f.kind==='cf_background_complete') {
        const ids = Array.isArray(f.taskIds) ? f.taskIds : [];
        for (const t of this.records.filter(same)) {
          if (ids.includes(t.id) && t.follow==='provider') this.save({...t,follow:f.failed ? 'unknown' : 'answered'});
        }
        return;
      }
      const id = f.taskId;
      if (typeof id !== 'string' || !id || id.length>200) return;
      const old = this.records.find(t=>same(t) && t.id===id);
      const status = String(f.status);
      const terminal: Status | undefined = stopped.has(status) ? 'stopped' :
        ['completed','complete'].includes(status) ? 'completed' : ['failed','error'].includes(status) ? 'failed' :
        f.event === 'notification' ? 'unknown' : undefined;
      if (old && (old.status!=='running' && old.status!=='unknown' || !terminal)) return;
      if (!terminal && f.event!=='started' && f.event!=='progress') return;
      const t:Task = {...this.base(key,path,sid,id),provider:'claude',source:'cloud',mode:'provider',
        started:old?.started ?? Date.now(), description:old?.description || String(f.description || f.taskType || '后台任务').slice(0,160),
        status:terminal ?? 'running',follow:terminal==='completed' || terminal==='failed' ? 'provider' : 'none',
        ended:terminal ? Date.now() : undefined,summary:typeof f.summary==='string' ? f.summary.slice(0,500) : undefined};
      if (this.valid(t,key)) this.save(t);
      if (!terminal) void this.watch();
    }).catch(()=>{ console.warn('无法记录后台任务事件'); });
  }

  /** 独立只读订阅。回放事件不经过 admission，避免释放另一轮名额。 */
  private async watch() {
    if (this.stopped || this.connecting) return;
    const ids = new Set(this.records.filter(t=>t.source==='cloud' && (t.status==='running' || t.follow==='provider')
      && this.valid(t,this.gateway.state.ownerOfProject(t.path))).map(t=>t.sessionId));
    if (!ids.size) {
      if (this.socket) this.socket.close();
      return;
    }
    try {
      if (!this.socket) {
        this.connecting = true;
        const ws = await this.gateway.cloud.openSocket();
        if (this.stopped) { ws.close(); return; }
        this.socket = ws;
        ws.on('message',raw=>{
          try {
            const f = JSON.parse(String(raw));
            if (f.kind==='task_status'||f.kind==='cf_background_complete') this.observe(f);
          } catch { /* 丢弃损坏帧 */ }
        });
        ws.on('close',()=>{this.socket=undefined;this.watches.clear();});
        ws.on('error',()=>ws.close());
      }
      const sessions = [...ids].filter(id=>!this.watches.has(id)).map(sessionId=>({sessionId,lastSeq:0}));
      if (sessions.length) this.socket.send(JSON.stringify({type:'chat.subscribe',sessions}));
      for (const {sessionId} of sessions) this.watches.add(sessionId);
    } catch { /* 下一次核对重连 */ }
    finally { this.connecting=false; }
  }
  reconcile(live:Set<string>) {
    for (const t of this.records) {
      if (t.source!=='cloud' || live.has(t.sessionId)) continue;
      this.watches.delete(t.sessionId);
      if (Date.now()-(t.ended ?? t.started)<60_000) continue;
      if (t.status==='running') this.save({...t,status:'unknown'});
      else if (t.follow==='provider') this.save({...t,follow:'unknown'});
    }
    void this.watch();
  }
  cancel(keyId:string,sessionId?:string) {
    for (const t of this.records) if (t.keyId===keyId && (!sessionId || sessionId===t.sessionId) &&
      t.source!=='cloud' && (t.follow==='waiting' || t.status==='running')) this.save({...t,follow:'cancelled',mode:'notify'});
  }
  close() { this.stopped=true; this.socket?.close(); }

  /** 受管命令由已有执行环境启动。网关仅接收登记与退出码，绝不接收命令行或日志作为指令。 */
  async report(key:KeyRecord, sessionId:string, body:Frame) {
    const g = this.gateway;
    const {id,source,mode,exitCode} = body;
    if (typeof id!=='string' || !/^[a-f0-9-]{36}$/.test(id) || (source!=='server' && source!=='host')) throw invalid();
    const path = await g.ownership.sessionPath(sessionId);
    const provider = g.native.has(sessionId) ? 'native' : await g.ownership.sessionProvider(sessionId);
    await g.ownership.assertSession(key,sessionId);
    if (!path || !['claude','codex','native'].includes(provider) || g.agy.has(sessionId)) throw invalid();
    const existing = this.records.find(t=>t.id===id && t.source===source && t.sessionId===sessionId && this.valid(t,key));
    if (body.event==='start') {
      if (existing) return publicView(existing);
      if (mode!=='notify' && mode!=='success' && mode!=='analyze') throw invalid();
      if (this.records.filter(t=>t.keyId===key.id && (t.status==='running' || t.follow==='waiting')).length>=32) throw invalid();
      const task: Task = {...this.base(key,path,sessionId,id),provider:provider as Task['provider'],source,mode,
        description:String(body.description || '受管命令').slice(0,120),status:'running',follow:'none'};
      if (!this.valid(task,key)) throw invalid();
      this.save(task);
      return publicView(task);
    }
    if (!existing || existing.path!==path || !this.valid(existing,key)) throw invalid();
    if (body.event==='cancel') {
      if (existing.follow==='sending' || existing.follow==='answered') throw invalid();
      const next:Task = {...existing,mode:'notify',follow:'cancelled'};
      this.save(next);
      return publicView(next);
    }
    if (body.event!=='end' || typeof exitCode!=='number' || !Number.isSafeInteger(exitCode)) throw invalid();
    if (existing.status!=='running') return publicView(existing);
    const stopped = body.stopped===true;
    const follow = !stopped && (existing.mode==='analyze' || (existing.mode==='success' && exitCode===0));
    const next: Task = {...existing,ended:Date.now(),exitCode,status:stopped?'stopped':exitCode===0?'completed':'failed',
      follow:follow ? 'waiting' : existing.follow};
    this.save(next);
    return publicView(next);
  }

  tick() {
    if (this.stopped) return;
    void this.watch();
    for (const t of this.records) {
      if (t.source!=='cloud' && t.status==='running' && Date.now()-t.started>7*86400000) {
        this.save({...t,status:'unknown',follow:'cancelled'});
        continue;
      }
      if (t.follow!=='waiting' || this.dispatching.has(t.sessionId) || this.dispatching.size>=4) continue;
      this.dispatching.add(t.sessionId);
      void this.resume(t).catch(()=>{
        const current = this.records.find(x=>x.id===t.id && x.keyId===t.keyId && x.sessionId===t.sessionId && x.source===t.source);
        if (current===t || current?.follow==='sending') {
          if (current.follow==='sending') this.gateway.admission.release(t.sessionId);
          this.save({...current,follow:'unknown'});
        }
      }).catch(()=>console.warn('无法保存任务派发状态')).finally(()=>this.dispatching.delete(t.sessionId));
    }
  }

  private async resume(t:Task) {
    const g = this.gateway, {sessionId,keyId} = t;
    const key = g.state.ownerOfProject(t.path);
    if (!key || !this.valid(t,key)) { this.save({...t,follow:'cancelled'}); return; }
    if (g.busy(sessionId) || g.admission.isQueued(sessionId) || g.folders.isChanging(t.path) ||
      g.hub.ctx.isChanging?.(sessionId) || g.hub.ctx.isForking?.(sessionId)) return;
    const native = t.provider==='native';
    const provider = t.provider==='claude' ? 'claude' : 'codex';
    if (native) {
      const s = g.native.get(sessionId);
      if (!s || s.archived || s.keyId!==keyId || s.projectPath!==t.path) throw invalid();
    } else {
      const info = await g.ownership.refreshSession(sessionId);
      if (!info || info.path!==t.path || info.provider!==provider) throw invalid();
      const data = await g.cloud.data<{sessions:{sessionId:string}[]}>('GET','/api/providers/sessions/running');
      if (data.sessions.some(x=>x.sessionId===sessionId)) return;
    }
    const previous = g.hub.lastOptions.get(sessionId);
    const model = native ? g.native.get(sessionId)?.model : previous?.keyId === keyId && previous.options.folderRevision === t.revision
      && typeof previous.options.model === 'string' ? previous.options.model : undefined;
    let limit: number | undefined;
    if (native && model) {
      await g.hub.ctx.loadNativeModels?.(key);
      limit = g.knownModelLimit(model,key);
    } else if (!native) limit = await g.cloudModelLimit(key,provider,{model});
    const send = native ? undefined : await g.hub.gatewaySender();
    const text = '后台命令 ' + t.id + ' 已结束，退出码 ' + t.exitCode + '。请结合原任务说明结果。仅分析，不执行新命令。';
    let sent: Promise<void> | undefined;
    await g.admission.tryStartAsync({keyId,sessionId,provider,enqueuedAt:Date.now(),dispatch:()=>{
      if (this.stopped || !this.records.includes(t) || !this.valid(t,key) || g.folders.isChanging(t.path) || g.hub.ctx.isForking?.(sessionId) || g.hub.ctx.isChanging?.(sessionId)) { g.admission.release(sessionId); return; }
      const context = resolveRunContext(g.state,keyId,t.provider,{model},limit);
      g.stopGuard.cancel(sessionId);
      // 先持久化发送意图。重启或确认丢失都不能再自动派发。
      this.save({...t,follow:'sending'});
      if (native) {
        const {engine:_engine,model:_model,...settings} = context;
        if (!g.native.send(sessionId,key,text,{...settings,model,permissionMode:'acceptEdits'})) throw invalid();
      } else {
        g.hub.runDispatched(sessionId,keyId);
        const options = applyCloudContext(g.state,{model,permissionMode:provider==='claude'?'default':'acceptEdits'},context);
        sent = send!({type:'chat.send',sessionId,content:text,options},true);
      }
      g.hub.announceContext(keyId,sessionId,context);
    }});
    if (sent) await sent;
  }
}
