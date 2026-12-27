import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayClient } from '../src/main/gateway';
import type { Frame } from '../src/shared/types';

// No socket, tickets, real project, or live service. Drive the same inbound
// callback used by the WebSocket and inspect only the emitted renderer frames.
function fixture() {
  const client = new GatewayClient({ id:'A', origin:'https://127.0.0.1:1', secret:'fixture', name:'fixture' });
  const frames: Frame[] = [];
  client.on('frame', (f: Frame) => frames.push(f));
  const send = vi.spyOn(client, 'send');
  const receive = (frame: Frame) => (client as unknown as { onFrame(value:Frame): void }).onFrame({ sessionId:'thread', ...frame });
  const steer = (text: string) => {
    const id = client.interject('thread', text);
    receive({ kind:'cf_interject_queued', clientMessageId:id });
    return id;
  };
  const fallback = (...ids: string[]) => receive({
    kind:'cf_interject_fallback', clientMessageIds:ids, content:'from another device',
    options:{ model:'model-a', effort:'high', modelContextWindow:400000, modelAutoCompactTokenLimit:300000,
      permissionMode:'bypassPermissions', goal:{objective:'must not inherit'}, images:[{ path:'forbidden' }] },
  });
  return { client, send, frames, receive, steer, fallback };
}

describe('Windows interjection handoff', () => {
  afterEach(() => vi.useRealTimers());

  it('merges a batch exactly once, even after duplicate, overlapping or out-of-order receipts', () => {
    const { send, frames, steer, receive, fallback } = fixture();
    const a = steer('first'), b = steer('second'), c = steer('third'), d = steer('fourth');
    receive({ kind:'cf_interject_delivered', clientMessageIds:[a] });
    fallback(a,b,c,c);
    fallback(a,b,c);
    fallback(c,d);
    receive({ kind:'cf_interject_redirected', clientMessageIds:[a,b,c,d] });
    fallback(d);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]).toEqual(['thread', 'second\n\nthird', {
      model:'model-a', effort:'high', permissionMode:'acceptEdits', modelContextWindow:400000, modelAutoCompactTokenLimit:300000,
    }]);
    expect(send.mock.calls[1]?.[1]).toBe('fourth');
    expect(frames.filter((f) => f.kind === 'cf_interject_fallback')).toMatchObject([
      { clientMessageIds:[b,c], fallbackClientMessageId:send.mock.results[0]?.value },
      { clientMessageIds:[d], fallbackClientMessageId:send.mock.results[1]?.value },
    ]);
  });

  it('only hands off to the selected device and does not leak a known steer into a different thread', () => {
    const { send, steer, receive, fallback } = fixture();
    const a = steer('private');
    receive({ kind:'cf_interject_fallback', sessionId:'another', clientMessageIds:[a], content:'private' });
    receive({ kind:'cf_interject_redirected', clientMessageIds:[a] });
    fallback(a);
    expect(send).not.toHaveBeenCalled();
    fallback('other-device');
    fallback('other-device');
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1]).toBe('from another device');
  });

  it('waits for delayed receipts, protects stopped turns and never auto-retries an uncertain batch', async () => {
    vi.useFakeTimers();
    const { frames, send, steer, receive, fallback } = fixture();
    const a = steer('received eventually'), b = steer('unknown');
    receive({ kind:'complete' });
    await vi.advanceTimersByTimeAsync(59_999);
    receive({ kind:'cf_interject_delivered', clientMessageIds:[a] });
    await vi.advanceTimersByTimeAsync(2);
    expect(frames.filter((f) => f.kind === 'cf_interject_unconfirmed')).toMatchObject([{ clientMessageId:b }]);
    fallback(a,b);
    const c = steer('canceled');
    receive({ kind:'complete', aborted:true });
    fallback(c);
    expect(send).not.toHaveBeenCalled();
  });

  it('clears both acknowledged and offline steers when stopping all activity', async () => {
    const { client, frames, steer, fallback, send } = fixture();
    const first = steer('acknowledged');
    const second = client.interject('thread', 'offline');
    expect(client.state().outbox).toBe(1);
    await client.stopAll();
    expect(client.state().outbox).toBe(0);
    expect(frames.filter((f) => f.kind === 'cf_canceled').map((f) => f.clientMessageId)).toEqual([second,first]);
    fallback(first,second);
    expect(send).not.toHaveBeenCalled();
  });

  it('never truncates a fallback or submits over-limit text to a legacy connection', () => {
    const { client, steer, fallback, send } = fixture();
    const exact = '中'.repeat(20_000);
    expect(() => client.interject('thread', exact + 'x')).toThrow('排队');
    expect(client.state().outbox).toBe(0);
    fallback(steer(exact));
    expect(send.mock.calls[0]?.[1]).toEqual(exact);
  });

  it('recovers one native unconfirmed receipt without another local timeout or reconnect retry', async () => {
    vi.useFakeTimers();
    const { client, frames, steer, receive, fallback, send } = fixture();
    const a = steer('acknowledged'), b = client.interject('thread', 'awaiting acknowledgement');
    receive({ kind:'complete' });
    for (const id of [a,b,b]) receive({ kind:'cf_interject_unconfirmed', clientMessageId:id });
    expect(client.state().outbox).toBe(0);
    await vi.advanceTimersByTimeAsync(60_001);
    fallback(a,b);
    expect(send).not.toHaveBeenCalled();
    expect(frames.filter((f) => f.kind === 'cf_interject_unconfirmed').map((f) => f.clientMessageId)).toEqual([a,b]);
  });
});
