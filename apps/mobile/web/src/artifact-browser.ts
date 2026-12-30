import type { ArtifactPlatform, ArtifactTask } from './artifacts';

type Picker = (options: { suggestedName: string }) => Promise<{
  name: string;
  createWritable(): Promise<WritableStream<Uint8Array>>;
}>;

const picker = () => (globalThis as { showSaveFilePicker?: Picker }).showSaveFilePicker;
const handedOff = new Map<string, ReturnType<typeof setTimeout>>();
const release = (url: string) => {
  clearTimeout(handedOff.get(url));
  URL.revokeObjectURL(url);
  handedOff.delete(url);
};
const current = (signal: AbortSignal) => {
  if (signal.aborted) throw Error('已取消传输');
};

function save(blob: Blob, name: string) {
  // 浏览器自行管理重名和下载目录。强制二进制类型，绝不把 HTML 或脚本作为页面打开。
  const anchor = document.createElement('a');
  if (!('download' in anchor)) throw Error('当前浏览器不支持直接下载，请使用系统分享');
  const url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'));
  anchor.download = name;
  anchor.href = url;
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  try {
    anchor.click();
    // Safari 的下载操作可能延后到下一个事件循环。完成交接后再回收 URL。
    handedOff.set(url, setTimeout(() => release(url), 60_000));
  } catch {
    release(url);
    throw Error('浏览器未能启动下载');
  } finally { anchor.remove(); }
}

/** 文件读取耗时较长时 Safari 会丢失初次点击的激活状态，重新获得手势后再交给系统。 */
function activated<T>(label: string, name: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  current(signal);
  if (navigator.userActivation?.isActive) return action();
  return new Promise((resolve, reject) => {
    const modal = document.createElement('dialog');
    const title = document.createElement('p');
    title.textContent = '文件已就绪 · ' + name;
    const cancel = document.createElement('button');
    cancel.textContent = '取消';
    const confirm = document.createElement('button');
    confirm.textContent = label;
    modal.style.cssText = 'max-width:min(85vw,400px);border:0;border-radius:14px;padding:20px;overflow-wrap:anywhere';
    for (const b of [cancel, confirm]) b.style.cssText = 'padding:10px 18px;margin:8px 12px 0 0;font-size:16px';
    modal.append(title, cancel, confirm);
    document.body.appendChild(modal);
    const close = () => {
      signal.removeEventListener('abort', stop);
      modal.remove();
    };
    const stop = () => { close(); reject(Error('已取消')); };
    modal.oncancel = cancel.onclick = stop;
    signal.addEventListener('abort', stop, { once: true });
    confirm.onclick = () => {
      close();
      try { current(signal); resolve(action()); } catch (e) { reject(e); }
    };
    try { modal.showModal(); }
    catch { close(); reject(Error('此浏览器无法确认操作，请直接下载文件')); }
  });
}

async function share(blob: Blob, task: ArtifactTask) {
  const { info, signal } = task;
  const file = new File([blob], info.name, { type: info.mime });
  const data = { files: [file] };
  if (!navigator.canShare?.(data)) throw Error('系统不支持分享此文件，请下载后在文件管理器分享');
  try { await activated('打开系统分享', info.name, signal, () => navigator.share(data)); }
  catch (e) {
    if ((e as Error).name === 'AbortError' || signal.aborted) throw Error('已取消分享');
    throw Error('未能打开系统分享，请下载后在文件管理器分享');
  }
}

async function failure(response: Response) {
  const reader = response.body?.getReader();
  try {
    // 网关错误为短 JSON，异常来源的大响应不得整包读入。
    const value = (await reader?.read())?.value;
    if (value && value.length <= 8192) {
      const message: unknown = JSON.parse(new TextDecoder().decode(value)).error?.message;
      if (typeof message === 'string') return message.slice(0, 400);
    }
  } catch { /* 使用状态码提示 */ }
  finally { await reader?.cancel().catch(() => undefined); }
  return '文件读取失败（HTTP ' + response.status + '）';
}

/** 校验每个数据块；由浏览器的 Blob 存储负责暂存，JS 不持有完整字节数组。 */
async function read(task: ArtifactTask): Promise<Blob> {
  const { endpoint, info, signal, path, progress } = task;
  if (endpoint.origin !== location.origin || !endpoint.origin.startsWith('https://')) throw Error('请在当前 Key 所属的网关网页下载');
  const headers: Record<string, string> = { authorization: 'Bearer ' + endpoint.secret, 'x-smartrouter-client': 'mobile' };
  if (info.crossProject) headers['X-SR-Artifact-Project'] = info.sourceProjectId;
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    controller.abort();
    void reader?.cancel().catch(() => undefined);
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(stop, 60_000);
  };
  current(signal);
  signal.addEventListener('abort', stop, { once: true });
  arm();
  try {
    const res = await fetch(path, { headers, mode: 'same-origin', redirect: 'error', credentials: 'omit',
      cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal });
    if (res.redirected || (res.url && new URL(res.url).origin !== endpoint.origin)) throw Error('已拒绝文件重定向');
    if (res.status !== 200) throw Error(await failure(res));
    reader = res.body?.getReader();
    const encoding = res.headers.get('content-encoding')?.toLowerCase();
    if ((encoding && encoding !== 'identity') || res.headers.get('content-length') !== String(info.size)) {
      throw Error('网关返回的文件长度或编码不匹配，请重新获取');
    }
    if (!reader) {
      if (info.size === 0) return new Blob([]);
      throw Error('无法读取文件内容');
    }
    let received = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(sink) {
        const { value, done } = await reader!.read();
        current(controller.signal);
        if (done) {
          if (received !== info.size) throw Error('文件传输中断，已丢弃不完整的内容');
          sink.close();
          return;
        }
        received += value.length;
        if (received > info.size) throw Error('文件超出了声明的大小');
        arm();
        progress(received);
        sink.enqueue(value);
      },
      cancel: stop,
    });
    const blob = await new Response(stream).blob();
    current(controller.signal);
    if (blob.size !== info.size) throw Error('文件传输不完整');
    return blob;
  } catch (e) {
    const timeout = controller.signal.aborted && !signal.aborted;
    stop();
    if (timeout) throw Error('文件传输超时');
    if (e instanceof TypeError) throw Error('文件传输中断，请检查网络或重新获取文件');
    throw e;
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(timer);
  }
}

export const browserArtifacts: ArtifactPlatform = {
  get saveAs() { return !!picker(); },
  get share() { return typeof navigator !== 'undefined' && !!navigator.share && !!navigator.canShare; },
  reset() { for (const url of handedOff.keys()) release(url); },
  async receive(task) {
    const { info, signal, request } = task;
    const blob = await read(task);
    current(signal);
    switch (request.action) {
      case 'preview': return { preview: blob };
      case 'save': save(blob, info.name); break;
      case 'share': await share(blob, task); break;
      case 'saveAs': {
        // 仅在全部字节核验完成后才请求系统路径。浏览器以临时副本写入，close 时才提交。
        try {
          const target = await activated('选择保存位置', info.name, signal, () => picker()!({ suggestedName: info.name }));
          current(signal);
          const stream = await target.createWritable();
          await blob.stream().pipeTo(stream, { signal });
          return { name: target.name };
        } catch (e) {
          throw Error(signal.aborted || (e as Error).name === 'AbortError' ? '已取消保存' : '保存失败，请检查文件权限和可用空间');
        }
      }
    }
    return { name: info.name };
  },
};
