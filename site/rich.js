// Native inline slots depend on the base font. The current game uses
// FNT000 for strings and FNT003 for dialogue. Other contexts can be
// previewed using their font prefix or reassigned in the glossary.
const zzFonts = [
  { styleName: 'FNT000', bold: true, color: '#ffbf54', outline: '#24170e', spacing: .035 },
  { styleName: 'FNT001', size: 1.3, bold: true, color: '#ff809e', outline: '#24170e', spacing: .06 },
  { styleName: 'FNT002', size: .9, color: '#a6e57a', outline: '#211911' },
  { styleName: 'FNT003', size: 1.15, bold: true, color: '#60d9ff', outline: '#102424' },
  { styleName: 'FNT004', size: 1.6, italic: true, color: '#c7a2ff', outline: '#161616', spacing: .05 },
];
const frames = { FSP000: 20, ITM000: 84, CLS000: 15, CLS001: 15, INF000: 20, LOG000: 2 };
const contexts = {
  'dialogue.': [1, 2, 'FSP000', 'ITM000', 0, 0, 'LOG000', 'CLS001', 4],
  'strings.': [1, 2, 'FSP000', 'ITM000', 'CLS000', 3, 'LOG000', 'CLS001', 4],
  'FNT001.': [2, 'INF000', 0],
  'FNT002.': [1, 'INF000', 'FSP000', 'ITM000', 'CLS000', 'CLS001'],
};
export const zzRules = [{ token: '~', break: true }];
for (const [prefix, slots] of Object.entries(contexts)) {
  slots.forEach((sheet, slot) => {
    if (typeof sheet === 'number') {
      zzRules.push({ prefix, open: '{' + slot + '*', close: '}', ...zzFonts[sheet] });
      return;
    }
    for (let i = 0; i < frames[sheet]; i++) {
      const digits = sheet === 'LOG000' || (sheet === 'INF000' && i >= 17) ? 3 : 2;
      zzRules.push({ prefix, token: '{' + slot + String(i).padStart(digits, '0') + '}', sprite: sheet + '-' + i + '.png' });
    }
  });
}
zzRules.sort((a,b) => Number(!!b.open) - Number(!!a.open));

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
      parts.push({ end: true, marker: top.close });
      stack.pop();
      start = pos += top.close.length;
      continue;
    }
    const rule = byFirst.get(text[pos])?.find(r => text.startsWith(r.open || r.token, pos));
    if (!rule || stack.length >= 32) { pos++; continue; }
    flush();
    if (rule.open) stack.push(rule);
    parts.push({ rule, marker: rule.open || rule.token });
    start = pos += (rule.open || rule.token).length;
  }
  flush();
  if (stack.length) return [{ text }];
  return parts;
}

export function sampleId(assets = {}, rule) {
  if (rule.sprite) return assets[rule.sprite];
  const name = rule.styleName || rule.font;
  return (name && assets[name + '.sample.png']) || (rule.font && assets[rule.font + '.png']);
}

export function lineMarker(rules, key) {
  return rules.filter(r => r.break && key.startsWith(r.prefix || ''))
    .sort((a,b) => (b.prefix || '').length - (a.prefix || '').length)[0]?.token || '\n';
}
