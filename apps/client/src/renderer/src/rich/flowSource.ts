export function flowSource(raw: string, language: string) {
  const text = raw.trim();
  if (!text || text.length > 12000 || text.split(/\n|;|-->|==>|->/).length > 240 ||
      /(?:^|\n)\s*(?:click|style|classDef|linkStyle|%%\{)\b/i.test(text)) return;
  if (/^(graph|flowchart)\s+(TB|TD|BT|LR|RL)\b/i.test(text)) return text;
  if (language !== 'flowchart') return;
  if (/^(TB|TD|BT|LR|RL)\b/i.test(text)) return 'flowchart ' + text;
  if (!text.includes('=>')) return text.includes('-->') ? 'flowchart TD\n' + text : undefined;
  // Common flowchart.js declarations and yes/no paths.
  const rows = ['flowchart TD'];
  for (const line of text.split('\n').map(s=>s.trim()).filter(Boolean)) {
    const def = /^(\w+)\s*=>\s*(start|end|operation|condition|inputoutput|subroutine):\s*(.+)$/.exec(line);
    if (def) {
      const label = def[3]!.replace(/["<>{}\[\]]/g,' ');
      const shape = def[2] === 'condition' ? '{"'+label+'"}' : /^(start|end)$/.test(def[2]!) ? '(["'+label+'"])' : '["'+label+'"]';
      rows.push(def[1]+shape);
    } else {
      const nodes = line.split(/\s*->\s*/);
      if (nodes.length < 2) return;
      for (let i=1;i<nodes.length;i++) {
        const left = /^(\w+)(?:\(([^)]*)\))?$/.exec(nodes[i-1]!);
        const right = /^(\w+)(?:\([^)]*\))?$/.exec(nodes[i]!);
        if (!left || !right) return;
        rows.push(left[1]+' -->'+(left[2] ? '|'+left[2].split(',')[0]+'|' : '')+' '+right[1]);
      }
    }
  }
  return rows.join('\n');
}
