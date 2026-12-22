import { build } from 'esbuild';
import { mkdir, copyFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
const require = createRequire(import.meta.url);
await Promise.all(['dist', 'dist/fonts', 'release'].map((dir) => mkdir(dir, { recursive: true })));
const common = { bundle: true, minify: true, target: 'es2022', legalComments: 'eof' };
await build({ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.cjs', platform: 'node', format: 'cjs', external: ['vscode', 'bufferutil', 'utf-8-validate'] });
await build({ ...common, entryPoints: ['src/view.ts'], outfile: 'dist/view.js', platform: 'browser', format: 'iife' });
const katex = dirname(require.resolve('katex'));
for (const file of await readdir(join(katex, 'fonts'))) {
  if (file.endsWith('.woff2')) await copyFile(join(katex, 'fonts', file), join('dist/fonts', file));
}
const css = await readFile(join(katex, 'katex.min.css'), 'utf8');
await writeFile('dist/math.css', css.replace(/,url\(fonts\/[^)]*\.(woff|ttf)\) format\("[^"]+"\)/g, ''));
await copyFile('../../LICENSE', 'LICENSE.txt');
