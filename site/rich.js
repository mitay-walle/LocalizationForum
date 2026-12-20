export const zzRules = [
  { prefix: 'dialogue.', open: '{4*', close: '}', font: 'PortalSerif.ttf', bold: true, color: '#f2d2aa', outline: '#24170e', spacing: 0.035 },
  { prefix: 'strings.', open: '{5*', close: '}', font: 'PortalSans.ttf', size: 1.15, bold: true, color: '#fff7e6', outline: '#211911' },
  { token: '{6000}', sprite: 'LOG000-0.png' },
  { token: '{6001}', sprite: 'LOG000-1.png' },
  { token: '~', break: true },
];

const fonts = new Map();
export function installFonts(config, url) {
  for (const [file, id] of Object.entries(config?.assets ?? {})) {
    if (!/\.(woff2|ttf|otf)$/.test(file) || fonts.has(id)) continue;
    const face = new FontFace('game-' + id, 'url(' + url + id + ')');
    document.fonts.add(face);
    fonts.set(id, face);
  }
}

// Literal markers only. Unknown tags and unmatched delimiters remain visible.
export function richParts(text, key, rules) {
  const active = rules.filter(r => (r.open ? r.close : r.token) && key.startsWith(r.prefix || '')).sort((a,b) =>
    (b.prefix || '').length - (a.prefix || '').length || (b.open || b.token).length - (a.open || a.token).length);
  const byFirst = new Map();
  for (const rule of active) {
    const first = (rule.open || rule.token)[0];
    if (!byFirst.has(first)) byFirst.set(first, []);
    byFirst.get(first).push(rule);
  }
  const parts = [], stack = [];
  let start = 0, pos = 0;
  const flush = () => { if (pos > start) parts.push({ text: text.slice(start, pos) }); };
  while (pos < text.length) {
    const top = stack.at(-1);
    if (top && text.startsWith(top.close, pos)) {
      flush();
      parts.push({ end: true });
      stack.pop();
      start = pos += top.close.length;
      continue;
    }
    const rule = byFirst.get(text[pos])?.find(r => text.startsWith(r.open || r.token, pos));
    if (!rule || stack.length >= 32) { pos++; continue; }
    flush();
    if (rule.open) stack.push(rule);
    parts.push({ rule });
    start = pos += (rule.open || rule.token).length;
  }
  flush();
  if (stack.length) return [{ text }];
  return parts;
}
