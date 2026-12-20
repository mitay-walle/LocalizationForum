/** Use a custom cover or the Steam header image. */
export const coverOf = (g) => {
  if (g.cover_url) return g.cover_url;
  const steam = (g.links || []).find((l) => l.kind === 'steam');
  const m = steam?.url.match(/store\.steampowered\.com\/app\/(\d+)/);
  return m ? `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${m[1]}/header.jpg` : null;
};

const fingerprint = text => {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
};

export function selectionLink(button, mode) {
  const block = button.closest('[data-share-variant], .str-src');
  const root = block.querySelector('[data-source-text], .atext, .vtext');
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || !root) return button.dataset.copy;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer) || !range.toString().trim()) return button.dataset.copy;
  const prefix = document.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  const url = new URL(button.dataset.copy);
  const params = new URLSearchParams(url.hash.split('?')[1]);
  params.set('span', [start, start + range.toString().length, fingerprint(root.textContent)].join('-'));
  params.set('mode', mode);
  if (root.hasAttribute('data-source-text')) params.set('source', root.closest('[lang]').lang);
  url.hash = url.hash.split('?')[0] + '?' + params;
  return url.href;
}

export function selectionBounds(text, span) {
  const match = /^(\d+)-(\d+)-([a-z0-9]+)$/.exec(span);
  if (!match || fingerprint(text) !== match[3]) return null;
  const start = Number(match[1]), end = Number(match[2]);
  return start < end && end <= text.length ? { start, end } : null;
}

export function highlightSelection(root, span) {
  const bounds = root && selectionBounds(root.textContent, span);
  if (!bounds) return false;
  const { start, end } = bounds;
  const range = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let offset = 0;
  for (let node; (node = walker.nextNode());) {
    const next = offset + node.length;
    if (offset <= start && start < next) range.setStart(node, start - offset);
    if (end <= next) {
      range.setEnd(node, end - offset);
      break;
    }
    offset = next;
  }
  const rect = range.getBoundingClientRect();
  window.scrollBy(0, rect.top + Math.min(rect.height, 60) / 2 - innerHeight / 2);
  if (CSS.highlights) {
    const highlight = new Highlight(range);
    CSS.highlights.set('shared-text', highlight);
    setTimeout(() => {
      if (CSS.highlights.get('shared-text') === highlight) CSS.highlights.delete('shared-text');
    }, 3000);
  } else {
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    setTimeout(() => {
      if (selection.rangeCount && selection.getRangeAt(0) === range) selection.removeAllRanges();
    }, 3000);
  }
  return true;
}
