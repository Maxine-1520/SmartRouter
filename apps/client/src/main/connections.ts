import type { ConnState, Frame, HostControlState } from '../shared/types';
import { GatewayClient } from './gateway';
import type { HostBridge } from './hostbridge';
import type { Ticket } from './ticket';

interface Entry {
  client: GatewayClient;
  host: HostControlState;
  hello?: unknown;
}

/** 每把 Key 独立持有 WebSocket、发件箱、SSH 流和握手状态，前台只决定展示与 IPC 路由。 */
export class Connections {
  private entries = new Map<string, Entry>();
  private installing = false;
  constructor(
    private bridge: Pick<HostBridge, 'grants' | 'status' | 'install'>,
    private changed: (c: GatewayClient) => void,
    private frame: (c: GatewayClient, f: Frame) => void,
    private report: (message: string) => void,
    private create = (ticket: Ticket) => new GatewayClient(ticket),
  ) {}

  get(id: string) { return this.entries.get(id)?.client; }
  clients() { return [...this.entries.values()].map(e => e.client); }
  state(id: string): ConnState | undefined {
    const e = this.entries.get(id);
    if (e) return { ...e.client.state(), host: e.host };
  }

  private revoke(e: Entry) {
    e.hello = undefined;
    e.host = { state: 'offline' };
    try { this.bridge.grants.remove(e.client.ticket.id); }
    catch (error) {
      e.host = { state: 'failed', message: '清理本机 SSH 授权失败' };
      this.report(e.host.message + '：' + (error as Error).message);
    }
  }

  disconnect(id: string) {
    const e = this.entries.get(id);
    if (!e) return;
    this.entries.delete(id);
    e.client.stop();
    this.revoke(e);
  }

  connect(ticket: Ticket) {
    const id = ticket.id;
    const existing = this.get(id);
    if (existing && existing.ticket.origin === ticket.origin && existing.state().status !== 'disconnected') return existing;
    this.disconnect(id);
    const c = this.create(ticket);
    const e: Entry = { client: c, host: { state: 'offline' } };
    this.entries.set(id, e);
    const current = () => this.entries.get(id) === e;
    c.on('state', (s: ConnState) => {
      if (!current()) return;
      if (s.status !== 'connected' || s.policy?.host === false) this.revoke(e);
      this.changed(c);
    });
    c.on('frame', (f: Frame) => { if (current()) this.frame(c, f); });
    c.on('host-hello', info => {
      if (!current()) return;
      this.revoke(e);
      e.hello = info;
      void this.prepare(e, info);
    });
    c.on('host-ready', ({ alias }) => {
      if (current() && c.acceptsHost(e.hello) && this.bridge.grants.has(id)) {
        e.host = { state: 'ready', alias };
        this.changed(c);
      }
    });
    c.start();
    return c;
  }

  private async prepare(e: Entry, info: unknown) {
    const c = e.client;
    const valid = () => this.get(c.ticket.id) === c && e.hello === info && c.acceptsHost(info);
    const update = (host: HostControlState) => { e.host = host; this.changed(c); };
    const h = info as { publicKey?: string; alias?: string } | undefined;
    if (!h?.publicKey) return update({ state: 'failed', message: '网关不支持本机远程控制，请在管理端更新网关' });
    if (this.installing) return update({ state: 'installing' });
    update({ state: 'preparing', alias: h.alias });
    try {
      const status = await this.bridge.status();
      if (!valid() || this.installing) return;
      if (status.state !== 'ready') return update({ state: 'needs-install', message: status.message, alias: h.alias });
      this.bridge.grants.add(c.ticket.id, h.publicKey);
      c.registerHost(status);
    } catch (error) {
      if (!valid()) return;
      this.revoke(e);
      update({ state: 'failed', message: '登记本机 SSH 失败：' + (error as Error).message });
    }
  }

  async install() {
    if (this.installing) return;
    this.installing = true;
    for (const e of this.entries.values()) if (e.hello) {
      e.host = { state: 'installing', message: '请在弹出的窗口中确认管理员授权…' };
      this.changed(e.client);
    }
    try { await this.bridge.install(); }
    finally {
      this.installing = false;
      for (const e of this.entries.values()) if (e.hello) void this.prepare(e, e.hello);
    }
  }
}
