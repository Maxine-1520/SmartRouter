// 供 workbench-smoke --artifacts-only 加载。隐藏 Electron 窗口，仅使用当前临时目录和内存数据。
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

function samplePdf() {
  // 绿色标记渲染在样例正文中，用于区分“插件已加载”和“PDF 已经画出来”。
  const text = 'q 0.1 0.8 0.3 rg 100 20 75 25 re f Q BT /F1 18 Tf 28 80 Td (SmartRouter offline PDF) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Length ' + text.length + ' >>\nstream\n' + text + '\nendstream',
  ];
  let data = '%PDF-1.4\n', refs = '0000000000 65535 f \n';
  objects.forEach((s,i) => {
    refs += String(data.length).padStart(10,'0') + ' 00000 n \n';
    data += (i+1) + ' 0 obj\n' + s + '\nendobj\n';
  });
  const start = data.length;
  return Buffer.from(data + 'xref\n0 6\n' + refs + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n');
}

function fixture(win, replies, project, dir, register) {
  const { app, BrowserWindow, dialog, shell } = require('electron');
  const downloads = path.join(dir, 'downloads');
  fs.mkdirSync(downloads);
  app.setPath('downloads', downloads);
  const zip = Buffer.from([80,75,3,4,0,240,128,255]);
  const report = Buffer.from('中文报告\n<script>throw Error("must stay text")</script>');
  const pages = samplePdf();
  const state = replies['conn:state'];
  state.artifacts = true;
  Object.assign(state.policy, { host:false, files:true, artifactDownload:true, artifactPreview:true, artifactCrossProject:true });
  project.localFolder = null;
  const base = '/srv/projects/0123456789abcdef/report-123abc/';
  const message = [
    'sandbox:' + base + 'language-hl.zip',
    ':codex-file-citation{path="/srv/projects/0123456789abcdef/poster-456def/中文 海报.pdf" purpose="output"}',
    '[压缩副本](sandbox:' + base + 'language-hl.zip)',
    '[本地文本](./output/文本 内容.txt)',
    '[下载实验结果](sr-file:output/results.xlsx)',
    '[长文件](./slow.zip)',
    '[文件变化](./changed.zip)',
    '`sandbox:/must-not-render.zip`',
    '[常规链接](https://example.org)',
  ].join('\n\n');
  replies['api:history'].messages[0].content = message;
  const calls = globalThis.artifactCalls = { resolve: [], transfer: [], opened: [], revealed: [], prompts: [] };
  const files = new Map();
  const client = {
    state: () => state,
    async http(method, route, ref) {
      if (method !== 'POST' || route !== '/v1/projects/p/artifacts/resolve') throw Error('route');
      calls.resolve.push(ref);
      const name = ref.path.split('/').at(-1);
      const text = name.endsWith('.txt'), pdf = name.endsWith('.pdf');
      const data = text ? report : pdf ? pages : zip;
      const fileId = require('node:crypto').randomBytes(16).toString('hex');
      files.set(fileId, data);
      return { fileId, name, projectId:'p', sourceProject:pdf ? '海报项目' : 'Test', sourceProjectId:pdf ? 'q' : 'p',
        crossProject:pdf, size:data.length, kind:text ? 'text' : pdf ? 'pdf' : 'archive',
        mime:text ? 'text/plain' : pdf ? 'application/pdf' : 'application/zip',
        canOpen:text || pdf, download:true, preview:text || pdf, expiresAt:Date.now()+300000 };
    },
    async artifactBytes(info, preview, signal) {
      calls.transfer.push([info.name, preview]);
      if (info.name === 'changed.zip') throw Error('文件内容已变化，请重新获取');
      return (async function*() {
        const data = files.get(info.fileId);
        yield data.subarray(0,3);
        if (info.name === 'slow.zip' && !signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once:true }));
        yield data.subarray(3);
      })();
    },
  };
  const store = register(() => win, () => client);
  dialog.showSaveDialog = async () => ({ canceled:false, filePath:path.join(downloads,'另存 文本.txt') });
  dialog.showMessageBox = async (_window,opts) => { calls.prompts.push(opts.title); return {response:0}; };
  shell.openPath = async file => { calls.opened.push(path.basename(file)); return ''; };
  shell.showItemInFolder = file => { calls.revealed.push(path.basename(file)); };
  globalThis.changePermission = flag => {
    state.policy.artifactDownload = state.policy.artifactPreview = state.policy.artifactCrossProject = flag;
    store.refresh();
    win.webContents.send('conn:state',state);
  };
  app.on('browser-window-created', (_event, other) => { if (other !== win) other.show = () => other.webContents.setBackgroundThrottling(false); });
  globalThis.artifactPreview = async () => {
    const child = BrowserWindow.getAllWindows().find(w => w !== win);
    if (!child) return;
    const w = child.webContents, prefs = w.getLastWebPreferences();
    return { sandbox:prefs.sandbox, node:prefs.nodeIntegration, preload:prefs.preload, isolated:w.session!==win.webContents.session,
      url:w.getURL(), check:await w.executeJavaScript('({type:document.contentType, scripts:document.scripts.length, text:document.body?.innerText, bridge:typeof window.claudefans})') };
  };
}

async function run(page, app, assertCapture) {
  const button = name => name.startsWith('查看文件 · ')
    ? page.getByRole('button',{name,exact:true})
    : page.locator('.artifact-dialog button').filter({hasText:new RegExp('^'+[...name].join('\\s*')+'$')});
  const link = name => button('查看文件 · '+name);
  const dialog = page.locator('.artifact-dialog');
  const close = async () => { await page.keyboard.press('Escape'); await dialog.waitFor({state:'hidden'}); };
  const calls = () => app.evaluate(()=>globalThis.artifactCalls);
  const child = async () => {
    for(let i=0;i<50;i++) {
      const c = await app.evaluate(async()=>globalThis.artifactPreview().catch(()=>undefined));
      if(c && c.url && c.url !== 'about:blank') return c;
      await page.waitForTimeout(100);
    }
    throw Error('未打开隔离预览');
  };
  await page.locator('.session-row').filter({hasText:'Offline chat'}).first().click();
  await link('language-hl.zip').waitFor();
  assert.equal(await page.locator('.sr-artifact').count(),7);
  assert.equal((await calls()).resolve.length,0);
  assert.equal(await page.locator('.msg-md a[href="https://example.org"]').count(),1);
  await link('language-hl.zip').click();
  await button('下载').click();
  await button('打开所在目录').click();
  assert.equal(await button('在本机打开').count(),0);
  await button('下载').click();
  await dialog.getByText('language-hl (1).zip',{exact:true}).waitFor();
  await close();
  await link('中文 海报.pdf').click();
  await dialog.getByText('海报项目',{exact:true}).waitFor();
  assert.ok(await button('预览').isDisabled());
  assert.equal((await calls()).transfer.length,2);
  if(assertCapture) await assertCapture('dialog');
  await dialog.getByRole('checkbox').check();
  await button('预览').click();
  const pdf = await child();
  assert.ok(pdf.sandbox && !pdf.node && !pdf.preload && pdf.isolated && pdf.url.startsWith('https://preview.invalid/'),JSON.stringify(pdf));
  assert.equal(pdf.check.type,'application/pdf');
  assert.equal(pdf.check.bridge,'undefined');
  const drawn = await app.evaluate(async ({BrowserWindow}) => {
    const child = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('https://preview.invalid/'));
    if (!child) return false;
    for (let i=0;i<40;i++) {
      const pixels = (await child.capturePage(undefined,{stayHidden:true,stayAwake:true})).toBitmap();
      let count = 0;
      for (let j=0;j<pixels.length;j+=4) {
        if (pixels[j]<110 && pixels[j+1]>175 && pixels[j+2]<110 && ++count>250) return true;
      }
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    return false;
  });
  assert.equal(drawn,true,'PDF 正文绿色标记未绘制');
  if(assertCapture) await assertCapture('pdf');
  await close();
  await link('本地文本').click();
  await button('预览').click();
  const plain = await child();
  assert.equal(plain.check.type,'text/plain');
  assert.equal(plain.check.scripts,0);
  assert.ok(plain.check.text.includes('<script>'));
  await button('另存为').click();
  await button('在本机打开').click();
  await page.waitForTimeout(100);
  assert.deepEqual((await calls()).opened,['另存 文本.txt']);
  assert.deepEqual((await calls()).prompts,['在本机打开']);
  assert.deepEqual((await calls()).revealed,['language-hl.zip']);
  await close();
  await link('长文件').click();
  await button('下载').click();
  await button('取消传输').click();
  await dialog.getByText(/传输已取消/).waitFor();
  await close();
  await link('文件变化').click();
  await button('下载').click();
  await dialog.getByText(/文件内容已变化/).waitFor();
  await button('重新获取').click();
  await dialog.getByText('Test',{exact:true}).waitFor();
  await close();
  await page.locator('.session-row').filter({hasText:'Claude sample'}).first().click();
  await link('压缩副本').click();
  await button('下载').click();
  await button('打开所在目录').waitFor();
  assert.equal((await calls()).resolve.at(-1).sessionId,'claude-test');
  await app.evaluate(()=>globalThis.changePermission(false));
  await dialog.getByText(/管理员未授权/).waitFor();
  assert.equal(await button('下载').count(),0);
  await close();
  const saved = await app.evaluate(({app}) => app.getPath('downloads'));
  assert.deepEqual(fs.readdirSync(saved).sort(),['language-hl (1).zip','language-hl (2).zip','language-hl.zip','另存 文本.txt'].sort());
  assert.equal(fs.readFileSync(path.join(saved,'language-hl.zip')).toString('hex'),'504b030400f080ff');
  console.log('PASS five artifact syntaxes, cross-project confirmation, isolated PDF + text, save, collision, cancel, retry, local open, no SSH, revoke');
}
module.exports = { fixture, run };
