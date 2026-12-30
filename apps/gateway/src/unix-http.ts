import { request } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** 仅供本用户私有 CloudCLI 的 HTTP 和 SSE。没有 DNS、重定向或 TCP 回退。 */
export async function unixFetch(socketPath: string, input: string, init: RequestInit = {}): Promise<Response> {
  const web = new Request(input, init);
  const url = new URL(input);
  const headers = Object.fromEntries(web.headers);
  return new Promise<Response>((resolve, reject) => {
    const req = request({ socketPath, method: web.method, path: url.pathname + url.search, headers,
      signal: web.signal, agent: false }, response => {
      const status = response.statusCode || 502;
      const headers = new Headers();
      for (const [k, v] of Object.entries(response.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      if (status < 200 || status > 599) {
        response.destroy();
        reject(Error('上游未返回有效的 HTTP 状态'));
        return;
      }
      const empty = status === 204 || status === 205 || status === 304 || web.method === 'HEAD';
      if (empty) response.resume();
      resolve(new Response(empty ? null : Readable.toWeb(response) as unknown as ConstructorParameters<typeof Response>[0],
        { status, headers }));
    });
    req.once('error', reject);
    if (!web.body) req.end();
    else void pipeline(web.body as unknown as AsyncIterable<Uint8Array>, req).catch(reject);
  });
}
