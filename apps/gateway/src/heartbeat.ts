import WebSocket from 'ws';

/** 每个客户端连接独立探活。私有 Unix 连接的自动 pong 不能代表公网设备仍然在线。 */
export function monitorClient(client: WebSocket) {
  let alive = true;
  const timer = setInterval(() => {
    if (client.readyState !== WebSocket.OPEN) return clearInterval(timer);
    if (!alive) return client.terminate();
    alive = false;
    client.ping();
  }, 15_000);
  timer.unref();
  client.on('pong', () => { alive = true; });
  client.once('close', () => clearInterval(timer));
  return timer;
}
