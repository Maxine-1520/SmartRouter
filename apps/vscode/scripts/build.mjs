import { build } from 'esbuild';
import { mkdir, copyFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
const require = createRequire(import.meta.url);
await Promise.all(['dist', 'dist/fonts', 'release'].map((dir) => mkdir(dir, { recursive: true })));
const common = { bundle: true, minify: true, metafile: true, target: 'es2022', legalComments: 'eof' };
const host = await build({ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.cjs', platform: 'node', format: 'cjs', external: ['vscode', 'bufferutil', 'utf-8-validate'] });
const web = await build({ ...common, entryPoints: ['src/view.ts'], outfile: 'dist/view.js', platform: 'browser', format: 'iife' });
const katex = dirname(require.resolve('katex'));
for (const file of await readdir(join(katex, 'fonts'))) {
  if (file.endsWith('.woff2')) await copyFile(join(katex, 'fonts', file), join('dist/fonts', file));
}
const css = await readFile(join(katex, 'katex.min.css'), 'utf8');
await writeFile('dist/math.css', css.replace(/,url\(fonts\/[^)]*\.(woff|ttf)\) format\("[^"]+"\)/g, ''));
await copyFile('../../LICENSE', 'LICENSE.txt');

// 根据真正打进两个入口的模块收集许可文本。支持 pnpm 的扁平和隔离依赖布局。
const dependencies = new Set();
for (const bundle of [host, web]) {
  for (const file of Object.keys(bundle.metafile.inputs)) {
    const dir = resolve(file).replaceAll('\\', '/').match(/^(.+\/node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (dir) dependencies.add(dir[1]);
  }
}
const notices = [];
for (const dir of dependencies) {
  const meta = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const files = (await readdir(dir)).filter((f) => /^(?:LICEN[SC]E|NOTICE|COPYING)(?:\.|-|$)/i.test(f)).sort();
  if (!files.length) throw new Error('缺少依赖许可文件 ' + meta.name);
  const sections = await Promise.all(files.map((f) => readFile(join(dir, f), 'utf8')));
  notices.push(meta.name + ' ' + meta.version + '\n\n' + sections.join('\n').trim());
}
await writeFile('dist/THIRD-PARTY-NOTICES.txt', notices.sort().join('\n\n' + '='.repeat(72) + '\n\n') + '\n');
