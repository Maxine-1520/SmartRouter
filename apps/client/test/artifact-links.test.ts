import markdownit from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { artifactLinks, referencePath } from '../src/renderer/src/rich/artifactLinks';
import { validKeyPolicy } from '../src/shared/key-policy';
import { HARD_ARTIFACT_BYTES } from '../src/shared/artifacts';

const md = markdownit({ html: false, linkify: false }).use(artifactLinks);
const render = (input: string, partial = false) => md.render(input, { partial });
const count = (html: string) => html.match(/class="sr-artifact"/g)?.length ?? 0;
const zip = 'sandbox:/srv/projects/0123456789abcdef/report-123abc/language-hl.zip';
const citation = ':codex-file-citation{path="/srv/projects/0123456789abcdef/poster-456def/output/pdf/Poster-drafts-80x120.pdf" purpose="output"}';

describe('下载文件引用', () => {
  it.each([
    [zip, zip.slice(8)], [citation, '/srv/projects/0123456789abcdef/poster-456def/output/pdf/Poster-drafts-80x120.pdf'],
    ['[下载压缩包](' + zip + ')', zip.slice(8)], ['[实验结果](./output/results.xlsx)', 'output/results.xlsx'],
    ['[下载实验结果](sr-file:output/results.xlsx)', 'output/results.xlsx'],
    ['[实验](<./output/中文 文档 (1).xlsx>)', 'output/中文 文档 (1).xlsx'],
    ['[下载](sandbox:/测试/文件%20有%20空格.zip)', '/测试/文件 有 空格.zip'],
    ['[图](./%E4%B8%AD%E6%96%87.png "说明")', '中文.png'],
    ['sandbox:/测试/文件 有 空格.zip', '/测试/文件 有 空格.zip'],
    ['**sandbox:/目录/报告.zip**', '/目录/报告.zip'],
    ['*sandbox:/目录/报告.zip*', '/目录/报告.zip'],
    ['sandbox:/abc/1.0 版文档.pdf', '/abc/1.0 版文档.pdf'],
    ['（sandbox:/目录/计划（终版）.pdf）', '/目录/计划（终版）.pdf'],
    ['下载 sandbox:/测试/报告 final.pdf.', '/测试/报告 final.pdf'],
    [':codex-file-citation{purpose="output" path="/srv/有 空格/100%.pdf"}', '/srv/有 空格/100%.pdf'],
  ])('renders a button from %s without navigation', (link, path) => {
    const html = render('前文 ' + link + '，后文');
    expect(html).toContain('data-file="' + path + '"');
    expect(count(html)).toBe(1);
    expect(html).toContain('前文 ');
    expect(html).toContain('，后文');
    expect(html).not.toContain('href=');
  });
  it('keeps ordinary URLs, source code, escaped markup and unfinished citations inert', () => {
    for (const text of [
      '`' + zip + '`', '```txt\n' + citation + '\n' + zip + '\n```', '[原文](https://example.org/sandbox:/test.zip)',
      'https://example.org/sandbox:/test.zip', '![alt](sandbox:/tmp/a.png)', citation.slice(0, -1), 'sandbox:/tmp/incomplete', '[下载](sandbox:/test.zip',
      'sandbox:/tmp/a/../x.pdf', 'sandbox://other/a.zip', 'sr-file:/etc/passwd', '普通说明 output/test.zip',
    ]) expect(count(render(text, true)), text).toBe(0);
    expect(render('[普通链接](https://example.org)')).toContain('href="https://example.org"');
    expect(render('`' + zip + '`')).toContain('<code>' + zip + '</code>');
  });
  it('supports duplicate references and completed streaming fragments, with escaped text', () => {
    expect(count(render(zip + ' 和 ' + zip + '\n' + citation, true))).toBe(3);
    expect(count(render('[文本](./说明.txt)', true))).toBe(1);
    const html = render('[<svg onload=alert(1)>](sr-file:doc.txt)');
    expect(html).not.toContain('<svg');
    expect(html).toContain('&lt;svg');
  });
  it('decodes once and rejects malformed, absolute and escaping relative links', () => {
    for (const path of ['sr-file:../x', './%2e%2e/x', '././x', './abc%00.png', './abc%5cfile', './x%3astream', './x%', 'file:///x', 'sandbox:/foo//etc', 'sr-file:/x']) {
      expect(referencePath(path), path).toBeUndefined();
    }
    expect(referencePath('./%252e%252e/x')).toBe('%2e%2e/x');
  });
  it('rejects inconsistent and non-boolean grants on both clients', () => {
    const p = { native: true, files: false, codexWorkspaceOnly: true, host: false };
    expect(validKeyPolicy(p)).toBe(true);
    for (const extra of [{ artifactDownload: true }, { files: true, artifactPreview: 1 }, { files: true, artifactCrossProject: true },
      { files: true, artifactDownload: true, artifactCrossProject: true, nativeOnly: true, restrictReads: true },
      { artifactMaxBytes: 0 }, { artifactMaxBytes: HARD_ARTIFACT_BYTES + 1 }]) expect(validKeyPolicy({ ...p, ...extra })).toBe(false);
    expect(validKeyPolicy({ ...p, files: true, artifactDownload: true, artifactCrossProject: true, artifactMaxBytes: HARD_ARTIFACT_BYTES })).toBe(true);
  });
});
