import { flowSource } from './flowSource';
// Both chat renderers use the same local layout engine. Never mount SVG as page markup.
export function diagrams(root: HTMLElement) {
  for (const code of Array.from(root.querySelectorAll('pre > code.language-mermaid,pre > code.language-flowchart'))) {
    const source = flowSource(code.textContent ?? '', code.classList.contains('language-flowchart') ? 'flowchart' : 'mermaid');
    const block = code.closest('.code-block-wrapper') ?? code.parentElement;
    if (!source || !block || block.closest('details[data-flow]')) continue;
    void import('beautiful-mermaid').then(({renderMermaidSVG})=>{
      if (!block.isConnected || block.closest('details[data-flow]')) return;
      const svg = renderMermaidSVG(source, {font:'sans-serif',padding:20,accent:'#087e83',fg:'#203648',bg:'#f7fafb'})
        .replace(/@import[^;]*?url\([^)]+\);/g,'');
      if (/<(?:script|foreignObject|image|a|use)\b|@import|url\(\s*[^#]/i.test(svg)) return;
      const img = new Image();
      img.alt = '流程图';
      img.style.cssText='display:block;max-width:100%;height:auto;margin:auto;cursor:zoom-in;border-radius:8px';
      img.onclick=()=>{const zoom=img.style.maxWidth==='100%';img.style.maxWidth=zoom?'none':'100%';img.style.cursor=zoom?'zoom-out':'zoom-in'};
      img.onload=()=>{
        if (!block.isConnected || block.closest('details[data-flow]')) return;
        const box=document.createElement('div');
        box.style.cssText='overflow:auto;max-width:100%;margin:10px 0';
        const details=document.createElement('details');
        details.dataset.flow='true';
        const summary=document.createElement('summary');
        summary.textContent='流程图源码';
        summary.style.cssText='cursor:pointer;font-size:12px;opacity:.8;padding:6px 0';
        block.before(box,details);
        box.append(img);
        details.append(summary,block);
      };
      img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
    }).catch(()=>{ /* Malformed diagrams keep the original source block. */ });
  }
}
