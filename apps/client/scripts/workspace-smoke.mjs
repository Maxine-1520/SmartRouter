/**
 * node apps/client/scripts/workspace-smoke.mjs [--reuse-renderer] [--packaged-pty] [--pty-only]
 * --scale=2 (or 1.25, 1.5, 1.75) runs the large-repo display scenario only.
 * --packaged-pty requires an existing apps/client/release/win-unpacked build.
 * It validates the unpacked dependency inside the same real Electron fixture.
 * Offline integration test for the Windows renderer, sandboxed preload, Git and
 * ConPTY. All writes, including app data, go to a disposable test directory.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';
import { build as bundle } from 'esbuild';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import executablePath from 'electron';
import { checkScaledEditor, prepareScaleFixture } from './workspace-scale.mjs';

if (process.platform !== 'win32') throw new Error('Run the desktop workspace smoke test on Windows');
const scaleFlag = process.argv.find((arg) => arg.startsWith('--scale='));
const scale = scaleFlag ? Number(scaleFlag.slice(8)) : null;
if (scaleFlag && (![1, 1.25, 1.5, 1.75, 2].includes(scale) || process.argv.includes('--pty-only'))) {
  throw new Error('Use a supported --scale without --pty-only');
}
const client = fileURLToPath(new URL('../', import.meta.url));
const test = mkdtempSync(join(client, '.cf-workspace-run-'));
const fixture = join(test, 'fixture');
const profile = join(test, 'profile');
const report = join(client, '.cf-workspace-report');
const glyph = '检查这个修改的边界条件';
const git = (...args) => execFileSync('git', args, { cwd: fixture, windowsHide: true, encoding: 'utf8' }).trim();
let app;
let page;
const errors = [];
const capture = async (name) => {
  const file = join(report, name + '.png');
  await page.evaluate(async () => {
    await document.fonts.ready;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    const transitions = document.getAnimations().filter((animation) => {
      const end = animation.effect?.getComputedTiming().endTime;
      return animation.playState === 'running' && Number.isFinite(end) && end < 2500;
    });
    await Promise.allSettled(transitions.map((animation) => animation.finished));
    await frame();
    await frame();
  });
  const snapshot = await app.evaluate(async ({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].webContents;
    const image = await view.capturePage(undefined, { stayHidden: true, stayAwake: true });
    if (image.isEmpty()) throw new Error('No frame captured');
    return image.toPNG().toString('base64');
  });
  writeFileSync(file, Buffer.from(snapshot, 'base64'));
  console.log('Saved', file);
};

async function runWorkspaceTest() {
  for (const folder of [profile, report, join(fixture, 'src')]) mkdirSync(folder, { recursive: true });
  if (process.argv.includes('--packaged-pty')) {
    const dependency = join(client, 'release', 'win-unpacked', 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty');
    assert.ok(existsSync(join(dependency, 'package.json')), 'Missing packaged node-pty at ' + dependency);
    writeFileSync(join(test, '.check-packaged-pty'), '');
    console.log('Testing packaged PTY', dependency);
  }
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Workspace Test');
  git('config', 'user.email', 'workspace@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'core.autocrlf', 'false');
  const source = join(fixture, 'src', 'hello.ts');
  const baseline = [
    'export function title(name: string) {', '  return name;', '}', '',
    'export function isEmpty(value: string) {', '  return value.length === 0;', '}', '',
    'export type Mode = "light" | "dark";', '',
    'export function retries() {', '  return 1;', '}', '',
  ].join('\n');
  const secondOnly = baseline.replace('return 1;', 'return 3;');
  const working = secondOnly.replace('return name;', 'return name.trim() || "SmartRouter";');
  writeFileSync(source, baseline);
  git('add', 'src/hello.ts');
  git('commit', '-qm', 'test baseline');
  if (!process.argv.includes('--pty-only')) {
    git('config', 'protocol.allow', 'never');
    git('config', 'protocol.file.allow', 'always');
    git('branch', 'starting-point');
    writeFileSync(join(fixture, '.git', 'info', 'exclude'), '/origin.git/\n/docs/\n/samples/\n');
    git('init', '-q', '--bare', '-b', 'main', 'origin.git');
    git('remote', 'add', 'origin', './origin.git');
    writeFileSync(join(test, '.check-local-push'), '');
  }
  writeFileSync(source, working);
  writeFileSync(join(fixture, 'tests.md'), 'WorkspaceTestMarker\n');
  if (scale) prepareScaleFixture(fixture, git);
  console.log('Building isolated workspace host, preload and production renderer');
  await bundle({
    absWorkingDir: client, entryPoints: { host: 'scripts/workspace-host.ts', preload: 'src/preload/index.ts' },
    outExtension: { '.js': '.cjs' }, outdir: test, bundle: true, target: 'node22', format: 'cjs', platform: 'node',
    external: ['electron', 'ws'], tsconfig: 'tsconfig.node.json',
  });
  if (process.argv.includes('--reuse-renderer')) {
    cpSync(join(client, 'out', 'preload', 'index.js'), join(test, 'preload.cjs'));
    // Use this path when the application was just built, e.g. release checks.
    cpSync(join(client, 'out', 'renderer'), join(test, 'renderer'), { recursive: true });
  } else await build({
    root: resolve(client, 'src/renderer'), configFile: false, plugins: [react()], logLevel: 'error', base: './',
    resolve: { alias: { '@shared': resolve(client, 'src/shared') } },
    define: { __WINDOWS_EDITOR__: 'true', __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync(join(client, 'package.json'), 'utf8')).version) },
    build: { outDir: join(test, 'renderer'), emptyOutDir: true, minify: false, target: 'chrome142' },
  });
  console.log('Starting isolated Electron');
  const args = ['--user-data-dir=' + profile, join(test, 'host.cjs')];
  if (scale) args.unshift('--force-device-scale-factor=' + scale);
  app = await electron.launch({ executablePath, args, cwd: test, timeout: 120000 });
  page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(120000);
  page.on('pageerror', (error) => errors.push(String(error)));
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.emulateMedia({ colorScheme: 'light' });
  await button('切换 Git 分支').waitFor();
  if (scale) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1207, 908));
    await page.waitForFunction(() => Math.abs(innerWidth - 1207) <= 1 && Math.abs(innerHeight - 908) <= 1);
    await checkScaledEditor({ page, fixture, scale, capture });
    assert.deepEqual(errors, []);
    return;
  }
  // The remote Windows test desktop may constrain first launch to 1024×768.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1360, 840));
  await page.waitForFunction(() => innerWidth > 820);
  console.log('Interactive UI', await page.evaluate(() => [innerWidth, innerHeight]));
  if (!process.argv.includes('--pty-only')) {
    const mainInput = page.locator('.cx-chat[data-cx-side="false"] .cx-edit textarea');
    const focused = (side = false) => page.waitForFunction((side) => document.activeElement.matches('.cx-chat[data-cx-side="' + side + '"] .cx-edit textarea'), side);
    const projectPicker = page.locator('.st-project-picker');
    await mainInput.fill('主项目草稿');
    await projectPicker.first().click();
    await page.locator('.ant-dropdown-menu-item').filter({ hasText: 'remote-project' }).first().click();
    await projectPicker.filter({ hasText: 'remote-project' }).first().waitFor();
    await mainInput.fill('另一项目的独立草稿');
    await button('后退').click();
    await projectPicker.filter({ hasText: 'desktop-workspace' }).first().waitFor();
    await focused();
    assert.equal(await mainInput.inputValue(), '主项目草稿');
    await button('前进').click();
    await projectPicker.filter({ hasText: 'remote-project' }).first().waitFor();
    await focused();
    assert.equal(await mainInput.inputValue(), '另一项目的独立草稿');
    const initialThread = page.locator('.st-sidebar').getByText('检查标题格式', { exact: true }).first();
    await initialThread.click();
    await button('切换 Git 分支').waitFor();
    console.log('PASS initial project, Back and Forward restore the correct project draft');
    const summary = page.locator('.ws-inline');
    const disclosure = summary.locator('.ws-inline-head');
    await summary.waitFor();
    const collapsed = (await summary.boundingBox()).height;
    assert.ok(collapsed < 50);
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
    await disclosure.click();
    await page.waitForFunction((height) => document.querySelector('.ws-inline').clientHeight > height + 40, collapsed);
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
    await summary.locator('.ws-inline-file').filter({ hasText: 'hello.ts' }).click();
    await page.locator('.ws-change.targeted [title="src/hello.ts"]').waitFor();
    await disclosure.click();
    await page.waitForFunction((height) => document.querySelector('.ws-inline').clientHeight <= height, collapsed);
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
    await page.keyboard.press('Control+Alt+b');
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await button('审查本机更改').click();
    await page.locator('.ws-review').waitFor();
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
    console.log('PASS compact local changes, disclosure and direct file review');
    await page.keyboard.press('Control+Shift+g');
    const tracked = page.locator('.ws-change').filter({ has: page.locator('[title="src/hello.ts"]') });
    await tracked.locator('.ws-line.add').first().waitFor();
    assert.match(await tracked.innerText(), /name\.trim/);
    await capture('review');
    const line = tracked.locator('.ws-line.add').first();
    await line.hover();
    console.log('Interacting with inline review');
    await line.locator('button').click();
    await page.locator('.ws-feedback textarea').fill(glyph);
    await page.locator('.ws-feedback .ws-pill').click();
    await page.waitForFunction((value) => [...document.querySelectorAll('textarea')].some((e) => e.value.includes(value)), glyph);
    const staged = page.locator('.ws-change-group[data-layer="staged"]');
    const unstaged = page.locator('.ws-change-group[data-layer="working"]');
    await button('暂存第 2 块').click();
    await button('取消暂存第 1 块').waitFor();
    await button('暂存第 2 块').waitFor({ state: 'detached' });
    assert.equal(git('cat-file', 'blob', ':src/hello.ts'), secondOnly.trim());
    assert.equal(readFileSync(source, 'utf8'), working);
    assert.match(await staged.innerText(), /return 3;/);
    assert.doesNotMatch(await staged.innerText(), /name\.trim/);
    assert.match(await unstaged.innerText(), /name\.trim/);
    assert.doesNotMatch(await unstaged.innerText(), /return 3;/);
    await page.locator('.ant-message-notice').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await capture('hunks');
    await button('取消暂存第 1 块').click();
    await staged.waitFor({ state: 'detached' });
    await button('暂存第 2 块').waitFor();
    assert.equal(git('cat-file', 'blob', ':src/hello.ts'), baseline.trim());
    assert.equal(readFileSync(source, 'utf8'), working);
    console.log('PASS selective staging and reverse unstaging with untouched working bytes');
    await tracked.locator('[aria-label="暂存文件"]').click();
    await tracked.locator('[aria-label="取消暂存"]').waitFor();
    assert.equal(git('diff', '--cached', '--name-only'), 'src/hello.ts');
    // Resolve commands through the actual composer, with both Enter and click.
    // Cancel every dialog here. Only the separate toolbar test below commits.
    const reviewDraft = await mainInput.inputValue();
    assert.ok(reviewDraft.includes(glyph));
    const repoSnapshot = () => [
      git('for-each-ref', '--format=%(refname) %(objectname)'),
      git('worktree', 'list', '--porcelain'),
      git('status', '--porcelain', '--branch'),
    ];
    const originalState = repoSnapshot();
    const slash = async (command, click = false) => {
      await mainInput.fill('/' + command);
      const option = page.locator('.cx-choice-popup[data-state=open] [role=option]')
        .filter({ has: page.getByText('/' + command, { exact: true }) });
      await option.waitFor({ timeout: 15000 });
      if (click) await option.click();
      else await mainInput.press('Enter');
      assert.equal(await mainInput.inputValue(), '', '/' + command + ' should clear the composer');
    };
    await slash('files');
    await page.getByRole('tree', { name: '项目文件' }).locator('[title="src"]').waitFor();
    await slash('open', true);
    await page.locator('#ws-search-input').fill('hello.ts');
    await page.locator('.ws-results .selected [title="src/hello.ts"]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.ws-search').waitFor({ state: 'detached' });
    await slash('history');
    await page.locator('.ws-commit-item[title="test baseline"]').waitFor();
    for (const [command, title] of [['commit', '提交更改'], ['branch', '新建分支'], ['worktree', '新建工作树']]) {
      await slash(command, command === 'branch');
      const dialog = page.getByRole('dialog', { name: title, exact: true });
      await dialog.locator('.ws-git-dialog').waitFor();
      assert.ok(await dialog.locator('.ant-btn-primary').isDisabled());
      if (command === 'commit') await dialog.locator('.ws-staged-list [title="src/hello.ts"]').waitFor();
      else await dialog.getByPlaceholder('例如 feature/add-search').waitFor();
      await dialog.getByRole('button', { name: /取\s*消/ }).click();
      await page.locator('.ws-git-dialog').waitFor({ state: 'detached' });
    }
    assert.deepEqual(repoSnapshot(), originalState);
    await mainInput.fill(reviewDraft);
    await page.keyboard.press('Control+Shift+g');
    await page.locator('.ws-review').waitFor();
    console.log('PASS /files /open /history /commit /branch /worktree via chat without changing Git state');

    await button('提交更改').click();
    await page.locator('.ws-git-dialog textarea').fill('test changes');
    await page.locator('.ant-modal .ant-btn-primary').click();
    await page.waitForFunction(() => !document.querySelector('.ws-git-dialog'));
    assert.equal(git('log', '-1', '--pretty=%s'), 'test changes');
    assert.equal(git('ls-files'), 'src/hello.ts');
    console.log('PASS Git review, draft comment, selective staging and commit');

    await page.locator('.ws-panel-head .ws-tab').filter({ hasText: '历史' }).click();
    const recent = page.locator('.ws-commit-item[title="test changes"]');
    await recent.click();
    const historical = page.locator('.ws-comparison .ws-line.add').first();
    await historical.waitFor();
    assert.match(await historical.innerText(), /name\.trim/);
    await button('返回提交历史').click();
    await page.locator('.ws-base').click();
    await page.locator('.ant-select-item-option[title="starting-point"]').first().click();
    await historical.waitFor();
    assert.match(await historical.innerText(), /name\.trim/);
    await capture('history');
    await button('更多 Git 操作').click();
    await page.locator('.ant-dropdown-menu-item').filter({ hasText: '推送或创建拉取请求' }).first().click();
    await page.locator('.ws-destination').waitFor();
    assert.match(await page.locator('.ws-destination').innerText(), /origin\.git/);
    await page.locator('.ws-publish-buttons .ws-pill.strong').click();
    await page.waitForFunction(() => document.querySelector('.ws-git-dialog')?.textContent.includes('本机记录显示远端分支'));
    assert.ok(existsSync(join(test, '.local-push-confirmed')));
    assert.equal(git('-C', 'origin.git', 'rev-parse', 'main'), git('rev-parse', 'HEAD'));
    assert.equal(git('-C', 'origin.git', 'for-each-ref', '--format=%(refname)'), 'refs/heads/main');
    await page.keyboard.press('Escape');
    await page.locator('.ws-git-dialog').waitFor({ state: 'detached' });
    console.log('PASS commit history, branch comparison and approved local bare push');

    // Cases with enough entries and lines to require independent scrolling.
    const docs = join(fixture, 'docs', '入门');
    const samples = join(fixture, 'samples');
    mkdirSync(docs, { recursive: true });
    mkdirSync(samples);
    const longText = Array.from({ length: 180 }, (_, i) => 'export const value' + i + ' = ' + (i + 1) + ';').join('\n');
    for (let i = 1; i <= 58; i++) writeFileSync(join(samples, 'sample-' + i + '.ts'), i === 45 ? longText : 'export const value = ' + i + ';');
    const nested = ['samples', 'nested', 'z-bottom', '模块', '会话', 'renderer', '工程', '文件树', '子目录', '第十层', '十一', '十二', '十三', '十四'];
    const prefix = (count) => nested.slice(0, count).join('/');
    const deepPath = prefix(nested.length) + '/深层目录验证.ts';
    mkdirSync(join(fixture, ...nested), { recursive: true });
    for (let i = 0; i < 32; i++) mkdirSync(join(samples, 'nested', 'before-' + i));
    writeFileSync(join(fixture, deepPath), 'export const depth = 14;\n');
    const quotedPath = 'docs/入门/「中文」 示例 #1.md';
    const quotedSource = ['# 引用文件测试', 'Alpha alpha alphabet .*', 'target',
      ...Array(900).fill('普通正文'), 'target', ''].join('\n');
    writeFileSync(join(fixture, quotedPath), quotedSource);
    writeFileSync(join(docs, '说明.md'), [
      '# 阅读指南', '', '源码视图保留 **纯文本**，预览视图显示文档的排版。', '',
      '## 常用操作', '', '| 快捷键 | 操作 |', '| --- | --- |',
      '| `Ctrl+P` | 按文件名搜索 |', '| `Ctrl+L` | 跳转到指定行 |', '| `Ctrl+Shift+E` | 切换文件树 |', '',
      '## 示例', '', '```ts', 'export function title(name: string) {', '  return name.trim() || "SmartRouter";', '}', '```', '',
      '> 静态预览不会加载外部图片，也不会打开链接。', '',
      '![示例图片](https://example.invalid/fixture/image)', '', '[参考资料](https://example.invalid/fixture/href)', '',
    ].join('\n'));
    writeFileSync(join(docs, '开始使用.html'), [
      '<!doctype html><html><head><title>测试</title><meta http-equiv="refresh" content="0;url=https://example.invalid/fixture/refresh">',
      '<link rel="stylesheet" href="https://example.invalid/fixture/theme"><style>body{--from-fixture:yes}</style></head>',
      '<body><h1 onclick="document.body.dataset.fromFixture=1">快速开始</h1><em>局部预览</em>',
      '<script>document.body.dataset.fromFixture=1</script><iframe src="https://example.invalid/fixture/frame"></iframe>',
      '<script src="https://example.invalid/fixture/script"></script><img src="https://example.invalid/fixture/image">',
      '<svg onload="document.body.dataset.fromFixture=1"></svg><a href="https://example.invalid/fixture/link">参考链接</a>',
      ...Array.from({ length: 60 }, (_, i) => '<p>文档段落 ' + i + '</p>'),
      '</body></html>',
    ].join('\n'));
    const blocked = [];
    await page.route('https://example.invalid/fixture/**', (route) => {
      blocked.push(route.request().url());
      return route.abort();
    });
    const tree = page.getByRole('tree', { name: '项目文件' });
    const node = (path) => tree.locator('.ws-node[title="' + path + '"]');
    const tab = (path) => page.locator('.ws-file-tab [role="tab"][title="' + path + '"]');
    const selected = async (path, preview = false) => {
      await tree.locator('[aria-selected="true"][title="' + path + '"]').waitFor();
      await page.locator('.ws-file-tab.selected button[title="' + path + '"]').waitFor();
      const pane = page.locator(preview ? '.ws-reading' : '.ws-source');
      await pane.waitFor();
      assert.ok((await pane.getAttribute('aria-label')).endsWith(path));
      const left = await tree.boundingBox();
      const right = await pane.boundingBox();
      assert.ok(left.width >= 80 && left.x + left.width <= right.x + 1 && right.width >= 190, JSON.stringify({ left, right }));
      for (const selector of ['.ws-tabs', '.ws-file-bar', '.ws-folder-bar', '.ws-file-status', '.ws-panel-head']) {
        assert.ok(await page.locator(selector).evaluate((el) => el.scrollWidth <= el.clientWidth + 1), selector + ' clipped');
      }
    };
    const treeTop = () => tree.evaluate((el) => el.scrollTop);
    const codeTop = () => page.locator('.ws-source').evaluate((el) => el.scrollTop);
    await page.keyboard.press('Control+Shift+e');
    await page.waitForFunction(() => document.activeElement.matches('.ws-node'));
    // One Windows double click must not immediately undo a folder toggle,
    // create two tabs, or trigger an action under the newly narrowed tree.
    await node('docs').dblclick();
    await node('docs/入门').dblclick();
    await node(quotedPath).dblclick();
    await selected(quotedPath);
    assert.equal(await page.locator('.ws-file-tab').count(), 1);
    assert.equal(await page.locator('.ws-edit, .ws-feedback, .ws-goto, .ws-reading').count(), 0);
    assert.equal(await mainInput.inputValue(), reviewDraft);
    const fileFind = page.getByRole('textbox', { name: '在文件中查找' });
    const countMatches = async (text) => page.locator('.ws-find').getByText(text, { exact: true }).waitFor();
    await node(quotedPath).focus();
    await page.keyboard.press('Control+f');
    await fileFind.fill('alpha');
    await countMatches('1/3');
    await button('区分大小写').click();
    await countMatches('1/2');
    await button('全字匹配').click();
    await countMatches('1/1');
    await fileFind.fill('.*');
    await countMatches('1/1');
    await page.waitForFunction(() => [...(CSS.highlights.get('ws-current') || [])][0]?.toString() === '.*');
    await fileFind.fill('target');
    await countMatches('1/2');
    await fileFind.press('Enter');
    await page.locator('.ws-source .targeted').getByText('904', { exact: true }).waitFor();
    await fileFind.press('Shift+Enter');
    await page.locator('.ws-source .targeted').getByText('3', { exact: true }).waitFor();
    await fileFind.press('Escape');
    await fileFind.waitFor({ state: 'detached' });
    await node('docs/入门/说明.md').click();
    await selected('docs/入门/说明.md');
    await node(quotedPath).click();
    await selected(quotedPath);
    assert.equal(await page.locator('.ws-file-tab').count(), 2);
    await page.keyboard.press('Control+Shift+f');
    await page.locator('.ws-side.full').waitFor();
    await page.locator('.ws-file-status').click();
    await page.keyboard.press('Control+f');
    await fileFind.fill('引用文件测试');
    await countMatches('1/1');
    await fileFind.press('Escape');
    await button('引用文件').click();
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await focused();
    assert.equal(await mainInput.inputValue(), reviewDraft.trimEnd() + '\n\n@"' + quotedPath + '" ');
    assert.equal(readFileSync(join(fixture, quotedPath), 'utf8'), quotedSource);
    await mainInput.fill(reviewDraft);
    await page.keyboard.press('Control+Alt+b');
    await selected(quotedPath);
    await page.keyboard.press('Control+Alt+w');
    await page.waitForFunction(() => document.querySelectorAll('.ws-file-tab').length === 1);
    await page.keyboard.press('Control+w');
    await page.locator('.ws-file-tab').waitFor({ state: 'detached' });
    await button('全部折叠').click();
    await node('src').focus();
    console.log('PASS file and folder double clicks, single-click preview and quoted file mention from full screen');
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(() => document.activeElement.title), 'src');
    await page.keyboard.press('ArrowRight');
    await node('src/hello.ts').waitFor();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.title), 'src/hello.ts');
    await page.keyboard.press('Enter');
    await selected('src/hello.ts');
    await page.keyboard.press('Control+f');
    await fileFind.fill('export function');
    await page.waitForFunction(() => [...(CSS.highlights.get('ws-current') || [])][0]?.toString() === 'export function');
    await fileFind.press('Escape');
    await mainInput.press('Control+f');
    const chatFind = page.getByRole('textbox', { name: '在对话中查找' });
    await chatFind.waitFor();
    await chatFind.press('Escape');
    await chatFind.waitFor({ state: 'detached' });
    console.log('PASS literal file search across syntax tokens and offscreen lines, independent of chat find');
    await node('tests.md').click();
    await selected('tests.md');
    await tab('tests.md').focus();
    await page.keyboard.press('ArrowLeft');
    await selected('src/hello.ts');
    await node('src/hello.ts').focus();
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement.title), 'src');
    await page.keyboard.press('Control+PageDown');
    await selected('tests.md');
    await page.keyboard.press('Control+PageUp');
    await selected('src/hello.ts');
    await node('src').click();
    await node('src/hello.ts').waitFor({ state: 'detached' });
    await tab('src/hello.ts').click();
    await selected('src/hello.ts');
    await page.mouse.move(530, 440);
    assert.ok((await page.locator('.ws-chat').boundingBox()).width >= 330);
    await capture('file-tree');
    console.log('PASS side-by-side file navigation with mouse, tree keys and tab keys');
    const separator = page.getByRole('separator', { name: '调整文件树宽度' });
    const treeWidth = async () => (await tree.boundingBox()).width;
    const originalWidth = await treeWidth();
    await separator.focus();
    await page.keyboard.press('ArrowRight');
    assert.ok(await treeWidth() >= originalWidth + 15);
    const drag = await separator.boundingBox();
    await page.mouse.move(drag.x + drag.width / 2, drag.y + drag.height / 2);
    await page.mouse.down();
    await page.mouse.move(drag.x + drag.width / 2 + 16, drag.y + drag.height / 2, { steps: 4 });
    await page.mouse.up();
    const draggedWidth = await treeWidth();
    assert.ok(draggedWidth > originalWidth + 25);
    await page.keyboard.press('Control+Shift+e');
    await page.locator('.ws-explorer').waitFor({ state: 'hidden' });
    await page.locator('.ws-source').waitFor();
    await button('展开文件树').click();
    await selected('src/hello.ts');
    assert.equal(await treeWidth(), draggedWidth);
    await page.keyboard.press('Control+Shift+g');
    await page.locator('.ws-review').waitFor();
    await page.locator('.ws-panel-head .ws-tab').filter({ hasText: '文件' }).click();
    await selected('src/hello.ts');
    assert.equal(await treeWidth(), draggedWidth);
    await separator.dblclick();
    assert.equal(await treeWidth(), originalWidth);
    await button('收起文件树').click();
    await page.keyboard.press('Control+Shift+e');
    await selected('src/hello.ts');
    const outer = page.getByRole('separator', { name: '调整侧面板宽度' });
    const strip = await outer.boundingBox();
    await page.mouse.move(strip.x + strip.width / 2, strip.y + 35);
    await page.mouse.down();
    await page.mouse.move(strip.x + 500, strip.y + 35, { steps: 3 });
    await page.mouse.up();
    assert.equal(Math.round((await page.locator('.ws-side').boundingBox()).width), 306);
    await selected('src/hello.ts');
    await page.locator('.ws-source').press('Control+f');
    await fileFind.fill('return');
    await page.waitForFunction(() => CSS.highlights.has('ws-current'));
    assert.ok(await page.locator('.ws-find').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await fileFind.press('Escape');
    await button('更多文件操作').click();
    await page.locator('.ant-dropdown-menu-item').filter({ hasText: '复制相对路径' }).first().waitFor();
    await page.keyboard.press('Escape');
    await outer.dblclick();
    await selected('src/hello.ts');
    console.log('PASS splitter pointer and keyboard resizing, layout memory, minimum pane width, reset and tree-only toggle');

    await node('samples').click();
    await node('samples/sample-45.ts').click();
    await selected('samples/sample-45.ts');
    await page.locator('.ws-source').evaluate((el) => { el.scrollTop = 645; });
    const treeY = await treeTop();
    const codeY = await codeTop();
    assert.ok(treeY > 300 && codeY > 500);
    await node('samples/sample-46.ts').click();
    await selected('samples/sample-46.ts');
    assert.equal(await treeTop(), treeY);
    assert.equal(await codeTop(), 0);
    await tab('samples/sample-45.ts').click();
    await selected('samples/sample-45.ts');
    assert.equal(await treeTop(), treeY);
    assert.equal(await codeTop(), codeY);
    await page.keyboard.press('Control+Alt+b');
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await page.keyboard.press('Control+Alt+b');
    await selected('samples/sample-45.ts');
    assert.equal(await treeTop(), treeY);
    assert.equal(await codeTop(), codeY);
    await button('全部折叠').click();
    await node('samples/sample-45.ts').waitFor({ state: 'detached' });
    await button('在文件树中定位').click();
    await selected('samples/sample-45.ts');
    assert.ok(await treeTop() > 300);
    assert.equal(await page.evaluate(() => document.activeElement.title), 'samples/sample-45.ts');
    console.log('PASS independent tree and editor scroll memory, panel restore and reveal active file');

    // Opening the last visible folder must reveal its first child without
    // scrolling the rest of the list away or transferring keyboard focus.
    await node(prefix(2)).click();
    const bottomFolder = node(prefix(3));
    await bottomFolder.evaluate((row) => {
      const list = row.closest('.ws-tree');
      list.scrollTop += row.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 3;
    });
    const beforeOpen = await treeTop();
    await bottomFolder.click();
    await node(prefix(4)).waitFor();
    const firstChild = await bottomFolder.evaluate((folder) => {
      const list = folder.closest('.ws-tree');
      return {
        focused: document.activeElement === folder,
        space: list.getBoundingClientRect().bottom - folder.nextElementSibling.getBoundingClientRect().bottom,
        offset: list.scrollTop,
      };
    });
    assert.ok(firstChild.focused && firstChild.space >= -1 && firstChild.offset > beforeOpen && firstChild.offset <= beforeOpen + 40, JSON.stringify(firstChild));
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.title), prefix(4));
    await page.keyboard.press('Control+p');
    await page.locator('#ws-search-input').fill('深层目录验证.ts');
    await page.locator('.ws-results button').first().waitFor();
    await page.keyboard.press('Enter');
    await selected(deepPath);
    await separator.press('Home');
    const levels = await tree.evaluate((list, path) => {
      const nodes = Array.from(list.querySelectorAll('.ws-node'));
      return nodes.filter((row) => path.startsWith(row.title + '/') || row.title === path).map((row) => ({
        inset: parseFloat(getComputedStyle(row).paddingLeft), label: row.lastElementChild.clientWidth,
        textWidth: row.lastElementChild.scrollWidth, level: Number(row.getAttribute('aria-level')),
      }));
    }, deepPath);
    assert.equal(levels.length, nested.length + 1);
    // A short name may fit completely in less than 24 CSS pixels.
    assert.ok(levels.every(({ inset, label, textWidth, level }, i) => textWidth > 0 && label >= Math.min(24, textWidth) &&
      level === i + 1 && (!i || inset > levels[i - 1].inset + 1)), JSON.stringify(levels));
    await separator.press('Enter');
    await capture('file-depth');
    await page.keyboard.press('Control+w');
    await tab(deepPath).waitFor({ state: 'detached' });
    await node(prefix(2)).click();
    await node(prefix(3)).waitFor({ state: 'detached' });
    console.log('PASS automatic bottom-row child reveal, keyboard focus and 14 distinct directory levels in a narrowed tree');

    await page.keyboard.press('Control+p');
    await page.locator('#ws-search-input').fill('开始使用.html');
    await page.locator('.ws-results button').first().waitFor();
    await page.keyboard.press('Enter');
    await selected('docs/入门/开始使用.html');
    await page.locator('.ws-source').evaluate((el) => { el.scrollTop = 470; });
    const htmlY = await codeTop();
    assert.ok(htmlY > 300);
    await button('预览文档').click();
    await selected('docs/入门/开始使用.html', true);
    const article = page.locator('.ws-document');
    assert.equal(await article.locator('h1').innerText(), '快速开始');
    await article.locator('h1').click();
    assert.equal(await article.locator('a, img, iframe, svg, script, style, link, meta, [style], [onclick], [src], [href]').count(), 0);
    assert.ok(await page.evaluate(() => !document.body.dataset.fromFixture && !getComputedStyle(document.body).getPropertyValue('--from-fixture')));
    await page.locator('.ws-reading').evaluate((el) => { el.scrollTop = 394; });
    const readY = await page.locator('.ws-reading').evaluate((el) => el.scrollTop);
    assert.ok(readY > 300);
    await node('docs/入门/说明.md').click();
    await selected('docs/入门/说明.md');
    await button('预览文档').click();
    await selected('docs/入门/说明.md', true);
    assert.equal(await article.locator('strong').innerText(), '纯文本');
    assert.equal(await article.locator('tbody tr').count(), 3);
    await page.mouse.move(530, 440);
    await page.locator('.ant-tooltip:visible').first().waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
    await capture('file-document');
    assert.equal(await article.locator('a, img').count(), 0);
    await tab('docs/入门/开始使用.html').click();
    await selected('docs/入门/开始使用.html', true);
    assert.equal(await page.locator('.ws-reading').evaluate((el) => el.scrollTop), readY);
    await button('查看源代码').click();
    await selected('docs/入门/开始使用.html');
    assert.match(await page.locator('.ws-source').innerText(), /<!doctype html>/i);
    assert.equal(await codeTop(), htmlY);
    await button('预览文档').click();
    await page.keyboard.press('Control+p');
    await page.locator('#ws-search-input').fill('开始使用.html:46');
    await page.locator('.ws-results button').first().waitFor();
    await page.keyboard.press('Enter');
    await selected('docs/入门/开始使用.html');
    assert.equal(await page.locator('.ws-source .targeted .ws-line-no').innerText(), '46');
    assert.deepEqual(blocked, []);
    await button('全部折叠').click();
    await tab('src/hello.ts').click();
    await selected('src/hello.ts');
    await page.keyboard.press('Control+Alt+w');
    await page.waitForFunction(() => document.querySelectorAll('.ws-file-tab').length === 1);
    console.log('PASS nested quick-open, static HTML/Markdown preview, blocked scripts, links, media and styles');

    await page.keyboard.press('Control+p');
    await page.locator('#ws-search-input').fill('hello.ts:2');
    await page.locator('.ws-results button').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.ws-source .ws-line.targeted').waitFor();
    await page.locator('.ws-source .hljs-keyword').first().waitFor();
    assert.match(await page.locator('.ws-source .ws-line.targeted').innerText(), /name\.trim/);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await capture('file-dark');
    await page.keyboard.press('Control+p');
    await page.locator('#ws-search-input').fill('tests.md');
    await page.locator('.ws-results button').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.ws-file-tab.selected button[title="tests.md"]').waitFor();
    assert.equal(await page.locator('.ws-file-tab').count(), 2);
    await page.keyboard.press('Control+Alt+w');
    await page.waitForFunction(() => document.querySelectorAll('.ws-file-tab').length === 1);
    await page.keyboard.press('Control+Shift+t');
    await page.locator('.ws-file-tab.selected button[title="src/hello.ts"]').waitFor();
    await page.locator('.ws-file-tab button[aria-label="关闭 tests.md"]').click();
    await page.locator('.ws-source .targeted').waitFor();
    console.log('PASS close other file tabs and restore last file');
    await page.keyboard.press('Control+l');
    await page.locator('#ws-go-to-line').fill('1');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.ws-source .targeted .ws-line-no')?.textContent === '1');
    await page.keyboard.press('Control+w');
    await page.locator('.ws-node[title="src/hello.ts"]').waitFor();
    await page.keyboard.press('Control+Shift+t');
    await page.locator('.ws-source .ws-line.targeted').waitFor();
    await page.keyboard.press('Control+Shift+f');
    await page.locator('.ws-side.full').waitFor();
    await page.keyboard.press('Control+Shift+b');
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await page.keyboard.press('Control+Alt+b');
    await page.locator('.ws-side:not(.full) .ws-source').waitFor();
    await button('自动换行').click();
    await page.locator('.ws-side:not(.wrapped)').waitFor();
    await button('自动换行').click();
    await page.locator('.ws-side.wrapped').waitFor();
    console.log('PASS source highlighting, wrap, tab close/restore, line and layout hotkeys');
    // Use only user-facing editor operations. In particular, replacing the
    // search result through the keyboard builds the real per-tab undo stack.
    const fileBefore = readFileSync(source, 'utf8');
    const newText = fileBefore.replace('"SmartRouter"', '"Windows"');
    const secondary = join(fixture, 'tests.md');
    const secondBefore = readFileSync(secondary, 'utf8');
    const primary = 'src/hello.ts';
    const edit = page.locator('.ws-edit .cm-content[contenteditable="true"]');
    const edited = async (path, fragment, dirty = true) => {
      await tree.locator('[aria-selected="true"][title="' + path + '"]').waitFor();
      await page.waitForFunction(({ path, dirty }) => {
        const tab = document.querySelector('.ws-file-tab.selected [role="tab"]');
        return tab?.title === path && (tab.dataset.dirty === 'true') === dirty;
      }, { path, dirty });
      await edit.locator('.cm-line').filter({ hasText: fragment }).first().waitFor();
      assert.equal(await edit.getAttribute('aria-label'), '编辑文件内容');
      const left = await tree.boundingBox();
      const right = await page.locator('.ws-edit').boundingBox();
      assert.ok(left && right && left.width >= 80 && left.x + left.width <= right.x + 1 && right.width >= 190, JSON.stringify({ left, right }));
    };
    const chooseEdit = async (choice = '继续编辑') => {
      const confirm = page.locator('.ant-modal-confirm:visible');
      await confirm.getByRole('button', { name: choice, exact: true }).click();
      // A closing Ant modal can already have zero height while it still
      // owns keyboard input. Wait for that exact shortcut guard to clear.
      await page.locator('.ant-modal-wrap:not([style*="display: none"]) .ant-modal-confirm').waitFor({ state: 'detached' });
    };
    const dirtyTabs = page.locator('.ws-file-tab [role="tab"][data-dirty="true"]');
    const resize = async (width, height) => {
      await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), [width, height]);
      await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height]);
    };
    await button('编辑文件').click();
    await edited(primary, '"SmartRouter"', false);
    await edit.press('Control+l');
    const lineInput = page.locator('.ws-edit .cm-panel input[name=line]');
    await lineInput.fill('2');
    await lineInput.press('Enter');
    await lineInput.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => {
      const cursor = window.getSelection()?.focusNode;
      return (cursor instanceof Element ? cursor : cursor?.parentElement)?.closest('.cm-line')?.textContent.includes('name.trim');
    });
    await edit.press('Control+f');
    const searchInput = page.locator('.ws-edit .cm-panel input[name=search]');
    await searchInput.press('Control+a');
    await searchInput.pressSequentially('SmartRouter');
    await searchInput.press('Enter');
    await searchInput.press('Escape');
    await searchInput.waitFor({ state: 'hidden' });
    await edit.focus();
    await page.keyboard.insertText('Windows');
    await edited(primary, '"Windows"');
    // Simulate XButton1 while a different project's draft is on the Back stack.
    await edit.dispatchEvent('mouseup', { button: 3, bubbles: true, cancelable: true });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
    await edited(primary, '"Windows"');
    await edit.press('Control+Alt+w');
    await edit.press('Control+Shift+s');
    if (await page.locator('.st-sidebar-pane[data-open=false]').count()) await page.keyboard.press('Control+b');
    assert.equal(await page.locator('.ant-modal-confirm:visible').count(), 0);
    assert.equal(readFileSync(source, 'utf8'), fileBefore);
    await edited(primary, '"Windows"');
    console.log('PASS inline editor, go to line, search selection, mouse Back and no incidental save');

    await node('tests.md').click();
    await selected('tests.md');
    await button('编辑文件').click();
    await edit.press('Control+Home');
    await page.keyboard.insertText('第二份草稿 ');
    await edited('tests.md', '第二份草稿 WorkspaceTestMarker');
    assert.equal(await dirtyTabs.count(), 2);
    await tab(primary).click();
    await edited(primary, '"Windows"');
    await edit.press('Control+z');
    await edited(primary, '"SmartRouter"', false);
    assert.equal(await dirtyTabs.count(), 1);
    await edit.press('Control+y');
    await edited(primary, '"Windows"');
    await edit.press('Control+Shift+g');
    await page.locator('.ws-review').waitFor();
    await page.locator('.ws-panel-head .ws-tab').filter({ hasText: '文件' }).click();
    await edited(primary, '"Windows"');
    await page.keyboard.press('Control+Alt+b');
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await page.keyboard.press('Control+Alt+b');
    await edited(primary, '"Windows"');
    await node('tests.md').click();
    await edited('tests.md', '第二份草稿 WorkspaceTestMarker');
    await node(primary).click();
    await edited(primary, '"Windows"');
    assert.equal(await dirtyTabs.count(), 2);
    assert.equal(readFileSync(secondary, 'utf8'), secondBefore);
    await page.mouse.move(530, 440);
    await capture('file-editor');
    console.log('PASS independent unsaved buffers and undo across tree, tabs, Git and panel restore');

    // A project change unmounts the panel. A same-key reconnect must retain
    // both drafts, but neither may appear in the other project's workspace.
    const connected = await page.evaluate(() => window.claudefans.conn.state());
    assert.equal(connected.keyId, 'fixture-key');
    const connectionState = (status) => app.evaluate(({ BrowserWindow }, state) => {
      BrowserWindow.getAllWindows()[0].webContents.send('conn:state', state);
    }, { ...connected, status, attempts: status === 'connected' ? 0 : 1 });
    await connectionState('reconnecting');
    await page.locator('.st-window-connection').waitFor();
    await connectionState('connected');
    await page.locator('.st-window-connection').waitFor({ state: 'detached' });
    await edited(primary, '"Windows"');
    await page.keyboard.press('Control+Alt+b');
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await page.locator('.ws-unsaved-hidden').waitFor();
    await page.locator('.st-sidebar .st-project-row .st-row-target').filter({ hasText: 'remote-project' }).click();
    await projectPicker.filter({ hasText: 'remote-project' }).first().waitFor();
    assert.equal(await page.locator('.ws-edit, .ws-file-tab, .ws-unsaved-hidden').count(), 0);
    await page.keyboard.press('Control+q');
    const exitPrompt = page.locator('.ant-modal-confirm:visible');
    await exitPrompt.getByText(/2 个本机文件有未保存的修改/).waitFor();
    await exitPrompt.getByRole('button', { name: '继续使用', exact: true }).click();
    await page.locator('.ant-modal-wrap:not([style*="display: none"]) .ant-modal').waitFor({ state: 'detached' });
    // Simulate the tray's renderer request in the isolated host. Cancel
    // before any native relaunch, and verify that hidden drafts are counted.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('app:closeRequest', 'toggleGpu'));
    await exitPrompt.locator('.ant-modal-confirm-title').filter({ hasText: '切换硬件加速并重启？' }).waitFor();
    await exitPrompt.getByText(/2 个本机文件有未保存的修改/).waitFor();
    await exitPrompt.getByRole('button', { name: /^稍\s*后$/ }).click();
    await page.locator('.ant-modal-wrap:not([style*="display: none"]) .ant-modal').waitFor({ state: 'detached' });
    // The settings list can recover inaccessible local buffers without
    // switching bindings. Inspect the text without touching the OS clipboard.
    await page.keyboard.press('Control+,');
    await button('查看未保存的文件').click();
    const recovery = page.locator('.st-pending-files');
    const entries = recovery.locator('.st-pending-file');
    await entries.nth(1).waitFor();
    assert.equal(await entries.count(), 2);
    assert.equal(await recovery.getByRole('button', { name: '复制编辑内容' }).count(), 2);
    assert.equal(await recovery.getByRole('button', { name: '返回文件' }).count(), 0);
    const pendingDoc = (name) => entries.filter({ has: page.getByText(name, { exact: true }) });
    assert.equal(await recovery.locator('pre').count(), 0);
    const pendingSource = pendingDoc(primary);
    await pendingSource.locator('summary').click();
    assert.equal(await pendingSource.locator('pre').textContent(), newText);
    const pendingMarkdown = pendingDoc('tests.md');
    await pendingMarkdown.locator('summary').click();
    assert.equal(await pendingMarkdown.locator('pre').textContent(), '第二份草稿 ' + secondBefore);
    await pendingSource.locator('pre').waitFor({ state: 'detached' });
    assert.equal(await recovery.locator('pre').count(), 1);
    await capture('file-recovery');
    await pendingMarkdown.getByRole('button', { name: '放弃编辑', exact: true }).click();
    await chooseEdit();
    assert.equal(await entries.count(), 2);
    assert.equal(await pendingMarkdown.locator('pre').textContent(), '第二份草稿 ' + secondBefore);
    await recovery.getByRole('button', { name: '关闭列表', exact: true }).click();
    await recovery.waitFor({ state: 'hidden' });
    await button('关闭设置').click();
    await page.locator('.st-settings').waitFor({ state: 'hidden' });
    console.log('PASS settings recovery shows both hidden drafts without exposing a write target, cancel discard');
    await initialThread.click();
    await button('切换 Git 分支').waitFor();
    await page.locator('.ws-unsaved-hidden').waitFor();
    await page.keyboard.press('Control+Shift+e');
    await tab('tests.md').click();
    await edited('tests.md', '第二份草稿 WorkspaceTestMarker');
    await tab(primary).click();
    await edited(primary, '"Windows"');
    assert.equal(await dirtyTabs.count(), 2);
    assert.equal(readFileSync(source, 'utf8'), fileBefore);
    assert.equal(readFileSync(secondary, 'utf8'), secondBefore);
    console.log('PASS same-key reconnect, project isolation, hidden draft exit/restart warnings and two-file recovery');

    await resize(820, 590);
    await edited(primary, '"Windows"');
    await node(primary).focus();
    await page.keyboard.press('Control+Shift+e');
    await tree.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement.matches('.ws-edit .cm-content'));
    await page.keyboard.press('Control+Shift+e');
    await edited(primary, '"Windows"');
    await capture('file-editor-compact');
    await edit.press('Control+f');
    await searchInput.waitFor();
    assert.ok(await page.locator('.ws-edit .cm-search').evaluate(panel => {
      const input = panel.querySelector('input[name=search]');
      return input?.clientWidth >= 70 && panel.scrollWidth <= panel.clientWidth + 1;
    }));
    await searchInput.press('Escape');
    await searchInput.waitFor({ state: 'hidden' });
    await edited(primary, '"Windows"');
    await edit.press('Escape');
    await chooseEdit();
    await edit.press('Control+w');
    await chooseEdit();
    await tab('tests.md').click({ button: 'middle' });
    await chooseEdit();
    await edit.press('Control+Alt+w');
    await chooseEdit();
    await edited(primary, '"Windows"');
    assert.equal(await dirtyTabs.count(), 2);
    assert.equal(readFileSync(source, 'utf8'), fileBefore);
    assert.equal(readFileSync(secondary, 'utf8'), secondBefore);
    console.log('PASS narrow inline editor and cancel discard via Escape, Ctrl+W, middle click and close others');

    // Save directly from the dirty file tab, without clicking the editor.
    await tab('tests.md').click();
    await edited('tests.md', '第二份草稿 WorkspaceTestMarker');
    await tab(primary).click();
    await page.waitForFunction(() => document.activeElement.matches('.ws-file-tab.selected [role="tab"][data-dirty="true"]'));
    await page.keyboard.press('Control+s');
    await edited(primary, '"Windows"', false);
    assert.equal(readFileSync(source, 'utf8'), newText);
    assert.equal(readFileSync(secondary, 'utf8'), secondBefore);
    assert.equal(await dirtyTabs.count(), 1);
    await edit.press('Control+Alt+w');
    await chooseEdit('放弃编辑');
    await tab('tests.md').waitFor({ state: 'detached' });
    assert.equal(readFileSync(secondary, 'utf8'), secondBefore);
    await edited(primary, '"Windows"', false);
    await edit.press('Escape');
    await edit.waitFor({ state: 'detached' });
    await resize(1360, 840);
    await page.locator('.ws-source').getByText('"Windows"', { exact: true }).first().waitFor();
    await button('编辑文件').click();
    await edit.press('Control+Home');
    await page.keyboard.insertText('// 未保存的编辑 ');
    await edited(primary, '未保存的编辑');
    writeFileSync(source, newText + '// external edit\n');
    await edit.press('Control+s');
    await page.locator('.ws-edit-error').waitFor();
    assert.match(await page.locator('.ws-edit-error').innerText(), /其他程序修改/);
    await page.locator('.ws-edit-error').getByRole('button', { name: '复制编辑内容' }).waitFor();
    await edited(primary, '未保存的编辑');
    assert.equal(readFileSync(source, 'utf8'), newText + '// external edit\n');
    await edit.press('Escape');
    await chooseEdit('放弃编辑');
    await edit.waitFor({ state: 'detached' });
    await selected(primary);
    assert.equal(readFileSync(source, 'utf8'), newText + '// external edit\n');
    console.log('PASS save active file only, discard secondary draft and preserve both sides of external conflict');
    // An explicit switch should reveal the chat only when it is obscured.
    // A newly created conversation receiving its ID is not explicit navigation.
    const createdThread = page.locator('.st-sidebar').getByText('验证草稿交接', { exact: true }).first();
    const sideInput = page.locator('.cx-chat[data-cx-side="true"] .cx-edit textarea');
    await page.keyboard.press('Control+Shift+f');
    await page.locator('.ws-side.full').waitFor();
    await button('打开侧边对话').click();
    await focused(true);
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await sideInput.fill('保留侧边草稿');
    await sideInput.press('Control+w');
    await focused();
    assert.equal(await mainInput.inputValue(), reviewDraft);
    await page.keyboard.press('Control+Alt+b');
    await selected('src/hello.ts');
    await page.keyboard.press('Control+Alt+s');
    await focused(true);
    assert.equal(await sideInput.inputValue(), '保留侧边草稿');
    await sideInput.press('Control+w');
    await page.locator('.st-side-chat').waitFor({ state: 'detached' });
    await focused();
    await selected('src/hello.ts');
    await page.keyboard.press('Control+Alt+s');
    await focused(true);
    await button('引用文件').click();
    await page.locator('.st-side-chat').waitFor({ state: 'detached' });
    await focused();
    assert.equal(await mainInput.inputValue(), reviewDraft.trimEnd() + '\n\n@src/hello.ts ');
    await mainInput.fill(reviewDraft);
    await page.keyboard.press('Control+Alt+s');
    await focused(true);
    assert.equal(await sideInput.inputValue(), '保留侧边草稿');
    await initialThread.click();
    await page.locator('.st-side-chat').waitFor({ state: 'detached' });
    await focused();
    await selected('src/hello.ts');
    await page.keyboard.press('Control+Shift+f');
    await page.locator('.ws-side.full').waitFor();
    await button('自定义 · 技能').click();
    await page.locator('.st-skill .st-inline').first().click();
    await mainInput.waitFor();
    await focused();
    assert.equal(await mainInput.inputValue(), reviewDraft.trimEnd() + '\n\n$fixture-test ');
    await mainInput.fill(reviewDraft);
    await page.keyboard.press('Control+Alt+b');
    await selected('src/hello.ts');
    console.log('PASS side chat, Ctrl+W, skills, focus and separate drafts with maximized files and overlay');
    await page.keyboard.press('Control+n');
    await mainInput.waitFor();
    await page.locator('.st-main-title').waitFor({ state: 'detached' });
    await focused();
    await selected('src/hello.ts');
    await mainInput.fill('验证草稿交接');
    await mainInput.press('Enter');
    await page.locator('.st-access-choice').first().click();
    await page.locator('.st-access').waitFor({ state: 'detached' });
    await page.keyboard.press('Control+Shift+f');
    await page.locator('.ws-side.full').waitFor();
    assert.ok(await app.evaluate(() => {
      if (!globalThis.finishDraft) return false;
      globalThis.finishDraft();
      return true;
    }));
    await page.locator('.st-main-title').filter({ hasText: '验证草稿交接' }).waitFor();
    await createdThread.waitFor();
    assert.equal(await app.evaluate(() => globalThis.draftPosted), true);
    await page.locator('.ws-side .ws-panel-head [aria-label="刷新"]').click();
    await page.locator('.ws-side .ws-panel-head [aria-label="刷新"]:enabled').waitFor();
    assert.ok(await page.locator('.ws-side.full').isVisible());
    await initialThread.click();
    await page.locator('.ws-chat').waitFor();
    await focused();
    assert.equal(await page.locator('.ws-side').count(), 0);
    await page.keyboard.press('Control+Alt+b');
    await selected('src/hello.ts');
    await page.keyboard.press('Control+Shift+f');
    await page.locator('.ws-side.full').waitFor();
    await button('项目库').click();
    await page.locator('.ws-row').waitFor({ state: 'detached' });
    await createdThread.click();
    await page.locator('.ws-chat').waitFor();
    await focused();
    assert.equal(await page.locator('.ws-side').count(), 0);
    await page.keyboard.press('Control+Alt+b');
    await selected('src/hello.ts');
    await initialThread.click();
    await page.locator('.st-main-title').filter({ hasText: '检查标题格式' }).waitFor();
    await focused();
    await selected('src/hello.ts');
    console.log('PASS switch chat while full, retain ordinary split and draft handoff, activation from library');
    await resize(820, 590);
    await page.locator('.ant-message-notice').first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await selected('src/hello.ts');
    // capture waits for finite sidebar and panel transitions before measuring.
    await page.mouse.move(245, 440);
    await capture('compact');
    const workspace = await page.locator('.ws-row').boundingBox();
    const narrowPanel = await page.locator('.ws-side').boundingBox();
    assert.ok(Math.abs(narrowPanel.width - workspace.width) < 1 && Math.abs(narrowPanel.x - workspace.x) < 1, JSON.stringify({ workspace, narrowPanel }));
    assert.ok(await page.locator('.ws-chat').isHidden());
    await node('tests.md').click();
    await selected('tests.md');
    await node('src/hello.ts').click();
    await selected('src/hello.ts');
    await button('更多文件操作').click();
    await page.locator('.ant-dropdown-menu-item').filter({ hasText: '引用文件' }).first().click();
    await page.locator('.ws-side').waitFor({ state: 'detached' });
    await focused();
    assert.equal(await mainInput.inputValue(), reviewDraft.trimEnd() + '\n\n@src/hello.ts ');
    await mainInput.fill(reviewDraft);
    await page.keyboard.press('Control+Alt+b');
    await selected('src/hello.ts');
    await createdThread.click();
    await page.locator('.ws-chat').waitFor();
    await focused();
    assert.equal(await page.locator('.ws-side').count(), 0);
    await page.keyboard.press('Control+Alt+b');
    await selected('src/hello.ts');
    await page.locator('.ws-panel-head [aria-label="关闭右侧面板"]').click();
    await page.locator('.ws-chat').waitFor();
    await resize(1360, 840);
    console.log('PASS file tree, quick open, line navigation and small viewport');

    // Exercise the real native access store. The fake gateway accepts only
    // two exact local-only probe strings and records the requested mode.
    const access = page.locator('.cx-chat[data-cx-side=false] .cx-access');
    const probe = async (prompt) => {
      await mainInput.fill(prompt);
      await mainInput.press('Enter');
      await page.waitForFunction(() => {
        const input = document.querySelector('.cx-chat[data-cx-side=false] .cx-edit textarea');
        return document.querySelector('.st-access') || (input && !input.readOnly && !input.value);
      }, undefined, { timeout: 15000 });
      assert.equal(await page.locator('.st-access').count(), 0);
    };
    await initialThread.click();
    await focused();
    await probe('验证权限一');
    assert.deepEqual(await app.evaluate(() => globalThis.accessPosts), ['fixture-thread:acceptEdits']);
    await access.click();
    await page.locator('.cx-choice-popup[data-state=open]').getByText('完全访问', { exact: true }).click();
    await button('允许完全访问').click();
    await button('权限模式，完全访问').waitFor();
    await createdThread.click();
    await focused();
    await button('权限模式，完全访问').waitFor();
    await probe('验证权限二');
    assert.deepEqual(await app.evaluate(() => globalThis.accessPosts), ['fixture-thread:acceptEdits', 'fixture-created:bypassPermissions']);
    await access.click();
    await page.locator('.cx-choice-popup[data-state=open]').getByText('重置项目权限', { exact: true }).click();
    await button('权限模式，工作区写入').waitFor();
    await initialThread.click();
    await focused();
    await mainInput.fill('测试重置后取消');
    await mainInput.press('Enter');
    await page.locator('.st-access-choice').first().waitFor({ timeout: 15000 });
    await page.keyboard.press('Escape');
    await page.locator('.st-access').waitFor({ state: 'detached' });
    assert.equal(await mainInput.inputValue(), '测试重置后取消');
    await mainInput.fill(reviewDraft);
    await createdThread.click();
    await focused();
    assert.deepEqual(await app.evaluate(() => globalThis.checkReplacement()), ['bypassPermissions', null]);
    console.log('PASS native project access reuse, confirmed full access, reset, cancellation and same-path replacement');

  }
  await page.keyboard.press('Control+j');
  await page.locator('.ws-term-host .xterm-rows').waitFor();
  console.log('Electron terminal opened');
  assert.equal(await page.locator('.ws-screen .ws-hint').count(), 0);
  await page.waitForFunction(() => /PS[\s\u00a0]+[A-Za-z]:/.test(document.querySelector('.xterm-rows')?.textContent || ''));
  assert.equal(await page.locator('.ws-screen .ws-hint').count(), 0, 'Electron fell back to line mode');
  const send = async (command) => {
    await page.locator('.ws-screen:not([hidden]) .xterm-helper-textarea').focus();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  };
  console.log('PowerShell ready');
  await send('$count=41');
  if (!process.argv.includes('--pty-only')) {
    await button('最大化终端').click();
    await page.locator('.ws-row').waitFor({ state: 'hidden' });
    await page.locator('.st-sidebar').getByText('检查标题格式', { exact: true }).first().click();
    await page.locator('.ws-chat').waitFor();
    await page.locator('.ws-bottom:not(.full)').waitFor();
    console.log('PASS explicit chat activation restores a maximized terminal without detaching it');
  }
  await page.keyboard.press('Control+j');
  await page.locator('.ws-bottom').waitFor({ state: 'hidden' });
  await page.keyboard.press('Control+j');
  await page.locator('.ws-bottom').waitFor();
  await send('Write-Output ((Get-Content tests.md)+($count+1))');
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('WorkspaceTestMarker42'));
  await capture('terminal');
  await button('终止当前终端').click();
  await page.locator('.ws-bottom').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  if (!process.argv.includes('--pty-only')) rmSync(join(report, 'failure.png'), { force: true });
  console.log('PASS Electron ConPTY, shell state, hide, restore, close');
}

try {
  await runWorkspaceTest();
} catch (error) {
  if (page && !page.isClosed()) {
    console.error('Visible UI', (await page.locator('body').innerText({ timeout: 5000 }).catch(() => '')).slice(0, 1800));
    await capture(scale ? 'failure-scale-' + scale : 'failure').catch(() => {});
  }
  console.error('Renderer errors', errors);
  throw error;
} finally {
  await app?.close().catch(() => {});
  rmSync(test, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
