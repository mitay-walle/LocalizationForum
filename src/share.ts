import { html } from 'hono/html';
import { coverOf, selectionBounds } from '../site/selection-link.js';
import { richParts } from '../site/rich.js';
import type { Game } from './sync.js';

export function previewText(game: Game, key: string, value: string, query: URLSearchParams) {
  const config = game.rich_text as { rules?: unknown[], assets?: Record<string, string> } | null;
  const mode = query.get('mode');
  // Match DOM text offsets. Images and line breaks occupy no text nodes.
  let text = '';
  const spaces = new Set<number>();
  for (const part of richParts(value.replace(/\r\n?/g, '\n'), key, config?.rules ?? [])) {
    if ('text' in part) {
      text += part.text;
      continue;
    }
    const { rule, marker } = part;
    if (mode === 'markup' || (mode === 'breaks' && !rule?.break)) text += marker;
    else if (rule?.sprite && !config?.assets?.[rule.sprite]) text += marker;
    else if (rule?.break || rule?.sprite) spaces.add(text.length);
  }
  const { start, end } = selectionBounds(text, query.get('span')) ?? { start: 0, end: text.length };
  let result = '';
  for (let i = start; i < end; i++) result += (spaces.has(i) ? ' ' : '') + text[i];
  return result.replace(/\s+/g, ' ').trim() || value;
}

export function sharePage(game: Game, file: string, text: string, target: string, url: string) {
  const title = file.split('/').pop() + ' · ' + game.title;
  const image = coverOf(game);
  return html`<!doctype html><html><head><meta charset="utf-8">
    <title>${title}</title>
    <meta property="og:type" content="website">
    <meta property="og:site_name" content="LocalizationForum">
    <meta property="og:url" content="${url}">
    <meta property="og:title" content="${title}">
    <meta property="og:description" content="${text}">
    <meta name="description" content="${text}">
    <meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
    ${image ? html`<meta property="og:image" content="${image}"><meta name="twitter:image" content="${image}">` : ''}
    </head><body><a id="open" href="${target}">${title}</a><p>${text}</p>
    <script>location.replace(document.getElementById('open').href)</script></body></html>`;
}
