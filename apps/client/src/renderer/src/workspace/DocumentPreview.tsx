import markdownit from 'markdown-it';
import { createElement, memo, type ReactNode } from 'react';

// Neither renderer receives the file as live HTML. The inert template is
// discarded after rebuilding a small, attribute-free set of reading elements.
// In particular, links have no href, images are text, and neither styles nor
// foreign namespaces (SVG/MathML) enter the active document.
const markdown = markdownit({ html: false, linkify: false });
const readable = new Set((
  'article section header footer main aside nav div p span h1 h2 h3 h4 h5 h6 em strong b i u s del ins mark ' +
  'small sub sup blockquote pre code kbd samp q cite abbr time ul ol li dl dt dd table caption thead tbody tfoot ' +
  'tr th td figure figcaption address details summary'
).split(' '));
const omit = new Set('script style link meta base title template iframe object embed noscript audio video canvas'.split(' '));

function content(path: string, text: string): ReactNode {
  if (text.length > 256_000) return <p>文档较大，请切换到源代码查看。</p>;
  try {
    const template = document.createElement('template');
    template.innerHTML = /\.html?$/i.test(path) ? text : markdown.render(text);
    let count = 0;
    const visit = (node: Node, depth: number): ReactNode => {
      if (++count > 15_000 || depth > 80) throw new RangeError('Document preview limit');
      if (node.nodeType === Node.TEXT_NODE) return node.textContent;
      if (node.nodeType !== Node.ELEMENT_NODE) return null;
      const element = node as Element;
      const name = element.localName;
      if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || omit.has(name)) return null;
      const key = count;
      if (name === 'hr' || name === 'br') return createElement(name, { key });
      if (name === 'img') return <span key={key} className="ws-document-image">[{element.getAttribute('alt') || '图片'}]</span>;
      const children = Array.from(node.childNodes, (child) => visit(child, depth + 1));
      if (name === 'a') return <span key={key} className="ws-document-link" title="静态预览仅显示链接文字">{children}</span>;
      if (!readable.has(name)) return children;
      return createElement(name, { key }, children);
    };
    return Array.from(template.content.childNodes, (child) => visit(child, 0));
  } catch {
    return <p>无法预览此文档，请切换到源代码查看。</p>;
  }
}

export const DocumentPreview = memo(function DocumentPreview({ path, text }: { path: string; text: string }) {
  return <article className="ws-document">{content(path, text)}</article>;
});
