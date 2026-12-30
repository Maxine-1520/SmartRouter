import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import WebSocket from 'ws';
import { monitorClient } from './heartbeat.js';
import type { KeyRecord } from './state.js';
import { authId } from './state.js';
import { unavailable } from './execution-profile.js';

const requestFields = ['content-type', 'content-length', 'accept-encoding', 'range', 'x-smartrouter-client', 'x-sr-artifact-project'];
const replyFields = ['content-length','content-encoding','content-disposition','accept-ranges','vary'];
const identity = (key: KeyRecord, epoch: string) => ({
  'x-sr-id': key.id, 'x-sr-auth': authId(key), 'x-sr-connection': epoch,
});

type Track = (stop: () => void) => () => void;

/** 重新构造请求，用户服务拿不到 HTTP Bearer、浏览器子协议、Cookie 或客户端提交的身份头。 */
export function proxyHttp(socketPath: string, epoch: string, key: KeyRecord, req: IncomingMessage, res: ServerResponse, track: Track) {
  const url = new URL(req.url ?? '/', 'https://gateway');
  const headers: Record<string,string> = identity(key, epoch);
  for (const field of requestFields) {
    const value = req.headers[field];
    if (typeof value === 'string') headers[field] = value;
  }
  return new Promise<void>((resolve, reject) => {
    const remote = request({ socketPath, method: req.method, path: url.pathname + url.search, headers, agent: false });
    const stop = () => { remote.destroy(); if (!res.writableEnded) res.destroy(); };
    const done = track(stop);
    const fail = () => {
      done();
      if (res.headersSent) res.destroy();
      reject(unavailable());
    };
    res.once('close', () => { done(); remote.destroy(); resolve(); });
    remote.once('error', fail);
    remote.setTimeout(120_000, () => remote.destroy(unavailable()));
    remote.once('response', reply => {
      if (res.destroyed || !reply.statusCode || reply.statusCode < 200 || reply.statusCode >= 600) {
        reply.destroy();
        return fail();
      }
      // 同一公网源也提供网页版。禁止用户进程下发脚本、Cookie 和跳转。
      const fields: Record<string,string> = {
        'cache-control': 'private, no-store, no-transform', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      };
      const type = reply.headers['content-type'] ?? '';
      fields['content-type'] = /^application\/json\b/i.test(type) ? 'application/json; charset=utf-8' : 'application/octet-stream';
      for (const field of replyFields) {
        const v = reply.headers[field];
        if (typeof v === 'string') fields[field] = v;
      }
      res.writeHead(reply.statusCode, fields);
      pipeline(reply, res, err => {
        done();
        if (err) fail();
        else resolve();
      });
    });
    req.once('aborted', stop);
    req.pipe(remote);
  });
}

export function proxySocket(socketPath: string, epoch: string, key: KeyRecord, client: WebSocket, mobile: boolean, track: Track) {
  if (client.readyState !== WebSocket.OPEN) return;
  monitorClient(client);
  const remote = new WebSocket('ws+unix://' + socketPath + ':/v1/ws' + (mobile ? '?client=mobile' : ''), {
    perMessageDeflate: false, handshakeTimeout: 12_000, headers: identity(key,epoch), maxPayload: 16 * 1024 * 1024,
  });
  const stop = () => { client.terminate(); remote.terminate(); };
  const done = track(stop);
  const bridge = (source: WebSocket, dest: WebSocket) => {
    source.on('error', stop);
    source.on('close', (code, reason) => {
      done();
      if (dest.readyState === WebSocket.OPEN && ((code >= 3000 && code < 5000) || code === 1000 || code === 1001)) {
        dest.close(code, reason);
      } else if (dest.readyState < WebSocket.CLOSING) dest.terminate();
    });
    source.on('message', (data, binary) => {
      if (dest.readyState !== WebSocket.OPEN) return stop();
      dest.send(data, { binary }, err => {
        if (err) stop();
        else if (dest.bufferedAmount < 512 * 1024 && source.isPaused) source.resume();
      });
      if (dest.bufferedAmount > 2 * 1024 * 1024) source.pause();
    });
  };
  bridge(client, remote);
  bridge(remote, client);
  remote.once('open', () => client.resume());
}
