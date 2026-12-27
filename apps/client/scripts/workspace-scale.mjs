/**
 * Optional Windows display-scaling regression for workspace-smoke.mjs.
 * Uses its disposable Git repo, real preload, renderer, and file IPC.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const documentPath = 'release/SmartRouter-demo/开始使用.html';
const codePath = 'src/hello.ts';
const marker = '检查工作区的中文路径与文件切换';
const doc = [
  '<!doctype html>', '<html lang="zh-CN">', '<head>', '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>开始使用 SmartRouter</title>', '<style>',
  'body{font-family:"Segoe UI Variable","Microsoft YaHei UI",system-ui,sans-serif;margin:0 auto;max-width:980px;line-height:1.6}',
  '</style>', '</head>', '<body>',
  ...Array.from({ length: 310 }, (_, n) => `<p>第 ${n + 1} 节 · 在项目文件夹中打开文档和源代码。</p>`),
  '</body>', '</html>', '',
].join('\n');

export function prepareScaleFixture(fixture, git) {
  // Three other paths are hello.ts (+2/-2), tests.md (+1) and the HTML file.
  const count = 193;
  const folder = join(fixture, 'guides');
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(fixture, 'release/SmartRouter-demo'), { recursive: true });
  writeFileSync(join(fixture, documentPath), doc);
  function populate(total, edition) {
    for (let i = 0; i < count; i++) {
      const length = Math.floor(total / count) + Number(i < total % count);
      const data = Array.from({ length }, (_, line) => `${edition} ${i + 1} · ${line + 1}\n`).join('');
      writeFileSync(join(folder, `chapter-${String(i + 1).padStart(3, '0')}.md`), data);
    }
  }
  populate(8372 - 2, '初稿');
  git('add', '--force', 'guides');
  git('commit', '-qm', 'sample project documents');
  populate(15269 - 3 - (doc.split('\n').length - 1), '修改稿');
  assert.equal(git('status', '--porcelain=v1', '--untracked-files=all').split(/\r?\n/).length, 196);
}

export async function checkScaledEditor({ page, fixture, scale, capture }) {
  const tree = page.getByRole('tree', { name: '项目文件' });
  const node = (name) => tree.locator(`.ws-node[title="${name}"]`);
  const current = (name) => page.locator(`.ws-file-tab.selected [role="tab"][title="${name}"]`);
  const measure = async (editing) => {
    await page.mouse.move(2, 2);
    await capture(`scale-${scale}-${editing ? 'edit' : 'read'}`);
    const panel = await page.evaluate((editing) => {
      const dimensions = (selector) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error(`Missing ${selector}`);
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x, y, width, height, overflow: el.scrollWidth - el.clientWidth };
      };
      return {
        width: innerWidth, height: innerHeight, scale: devicePixelRatio,
        tree: dimensions('[role=tree]'), pane: dimensions(editing ? '.ws-edit' : '.ws-source'),
        main: dimensions('.ws-chat'), head: dimensions('.ws-panel-head'), bar: dimensions('.ws-file-bar'),
        footer: dimensions('.ws-file-status'), tabs: dimensions('.ws-tabs'), input: dimensions('.cx-edit'),
        summary: dimensions('.ws-inline'), overflow: document.documentElement.scrollWidth - innerWidth,
      };
    }, editing);
    assert.ok(Math.abs(panel.scale - scale) < 0.01);
    assert.ok(Math.abs(panel.width - 1207) <= 1 && Math.abs(panel.height - 908) <= 1);
    assert.ok(panel.overflow <= 1, 'Unintended horizontal scrolling');
    for (const id of ['head', 'bar', 'footer', 'tabs', 'summary']) {
      assert.ok(panel[id].overflow <= 1, `${id} clipped at scale ${scale}`);
    }
    assert.ok(panel.tree.width >= 90 && panel.tree.x + panel.tree.width <= panel.pane.x + 1);
    assert.ok(panel.pane.width >= 260 && panel.main.width >= 340);
    assert.ok(panel.input.width > 100 && panel.input.y + panel.input.height <= panel.height);
    assert.ok(panel.summary.height < 50);
    console.log('Layout', JSON.stringify(panel));
  };

  await page.locator('.st-sidebar').getByText('检查标题格式', { exact: true }).first().click();
  const summary = page.locator('.ws-inline-head');
  await summary.filter({ hasText: '196 个文件' }).waitFor();
  const label = await summary.innerText();
  assert.match(label, /\+15269/);
  assert.match(label, /[−-]8372/);
  assert.equal(await summary.getAttribute('aria-expanded'), 'false');
  await summary.click();
  await page.waitForFunction(() => document.querySelector('.ws-inline').clientHeight > 64);
  await summary.click();
  await page.waitForFunction(() => document.querySelector('.ws-inline').clientHeight < 50);
  await page.keyboard.press('Control+b');
  await page.keyboard.press('Control+Shift+e');
  await page.waitForFunction(() => document.activeElement.matches('.ws-node'));
  await node('release').click();
  await node('release/SmartRouter-demo').click();
  await node(documentPath).click();
  await current(documentPath).waitFor();
  await page.locator('.ws-source').waitFor();
  await measure(false);

  await page.getByRole('button', { name: '编辑文件', exact: true }).click();
  const editor = page.locator('.ws-edit .cm-content');
  await editor.press('Control+Home');
  await editor.press('End');
  await editor.press('Enter');
  await page.keyboard.insertText(`<!-- ${marker} -->`);
  await current(documentPath).and(page.locator('[data-dirty="true"]')).waitFor();
  await node('src').click();
  await node(codePath).click();
  await current(codePath).waitFor();
  await page.locator('.ws-source').waitFor();
  await node(documentPath).click();
  await current(documentPath).waitFor();
  await editor.getByText(marker, { exact: false }).first().waitFor();
  await measure(true);
  assert.equal(await page.locator('.ws-file-tab').count(), 2);
  assert.equal(await node(documentPath).getAttribute('aria-selected'), 'true');
  assert.equal(readFileSync(join(fixture, documentPath), 'utf8'), doc);
  console.log(`PASS ${scale * 100}% Windows scale, 196 changed files, HTML reading, Chinese editing and tab switching`);
}
