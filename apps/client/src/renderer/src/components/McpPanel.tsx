import { Button, Input } from 'antd';
import { ChevronRight, Plug, RefreshCw, Search, Server } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { McpReport } from '@shared/types';
import { bridge, useStudio } from '../shell/controller';
import { cleanError } from '../util';
import './mcp.css';

function authLabel(raw:string) {
  switch (raw) {
    case 'notLoggedIn': return '未登录';
    case 'bearerToken': return '令牌认证';
    case 'oAuth': case 'oauth': return 'OAuth';
    case 'unsupported': return '未提供认证信息';
    default: return '状态未知';
  }
}

/** No background discovery. Even a status request may start configured stdio servers. */
export function McpPanel() {
  const s = useStudio();
  const [report,setReport] = useState<McpReport>();
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(false);
  const [query,setQuery] = useState('');
  const [open,setOpen] = useState<string>();
  const available = !!(s.online && s.capabilities?.mcpStatus && bridge.api.mcp);
  const revision = useRef(0);
  useEffect(() => {
    if (!available) { setReport(undefined); setLoading(false); setQuery(''); setOpen(undefined); setError(''); }
    return () => { ++revision.current; };
  }, [available]);
  const load = async () => {
    if (!available || loading) return;
    const ticket = ++revision.current;
    setError('');
    setLoading(true);
    try {
      const next = await bridge.api.mcp!();
      if (ticket === revision.current) setReport(next);
    } catch (e) {
      if (ticket === revision.current) { setReport(undefined); setError(cleanError(e)); }
    } finally {
      if (ticket === revision.current) setLoading(false);
    }
  };
  const filter = query.trim().toLowerCase();
  const servers = report?.servers.filter(server => !filter ||
    [server.name,...server.tools].some(name => name.toLowerCase().includes(filter)));
  return <section className="st-mcp">
    <div className="st-setting-row">
      <div>
        <div className="st-setting-name">VPS 上的 MCP 服务器</div>
        <div className="st-hint">仅显示此连接可查看的名称和工具。查询会连接服务器，可能启动已配置的 MCP 进程，不会调用工具。</div>
      </div>
      <Button type={report?'default':'primary'} icon={report?<RefreshCw size={14}/>:<Plug size={15}/>}
        disabled={!available} loading={loading} onClick={() => void load()}>{report?'刷新状态':'查询服务器'}</Button>
    </div>
    {!available && <div className="st-hint">{s.online ? '此网关未提供 MCP 查询，或当前连接没有查看权限。' : '请先连接 VPS。'}</div>}
    {error && <div role="alert" className="st-mcp-error">{error}</div>}
    {report && <>
      {!!report.servers.length && <Input prefix={<Search size={15}/>} placeholder="查找服务器或工具" aria-label="查找 MCP 服务器或工具"
        value={query} onChange={e => setQuery(e.target.value)} allowClear/>}
      {servers?.length ? <div className="st-mcp-results">{servers.map(server => {
        const expanded = filter ? true : open === server.name;
        const matching = !filter || server.name.toLowerCase().includes(filter) ? server.tools :
          server.tools.filter(tool => tool.toLowerCase().includes(filter));
        return <div className="st-mcp-row" key={server.name}>
          <button type="button" aria-expanded={expanded} onClick={() => {
            if (filter) setQuery('');
            setOpen(expanded?undefined:server.name);
          }}>
            <Server size={16}/><b className="st-cut" title={server.name}>{server.name}</b>
            <small>{authLabel(server.authStatus)}</small><span>{server.toolCount} 个工具</span><ChevronRight size={14}/>
          </button>
          {expanded && <div className="st-mcp-tools">
            {matching.map(tool => <code key={tool}>{tool}</code>)}
            {!server.toolCount && <span className="st-hint">未发现可用的工具</span>}
            {server.toolCount>server.tools.length && <span className="st-hint">仅显示部分工具</span>}
          </div>}
        </div>;
      })}</div> : <div className="st-mcp-empty">
        <Plug size={24}/>{filter?'未找到匹配项':'没有可显示的 MCP 服务器'}
      </div>}
      {report.truncated && <p className="st-hint">返回的服务器或工具较多，列表仅包含部分结果。</p>}
    </>}
  </section>;
}
