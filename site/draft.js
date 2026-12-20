import { t } from './i18n.js';
import { lineMarker, richParts } from './rich.js';

export function draftTools(tags) {
  const tool = (label, attrs, path) => `<button type="button" class="tool-icon" ${attrs} title="${t(label)}" aria-label="${t(label)}">
    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg></button>`;
  return `<div class="draft-bar">
    <div role="group" aria-label="${t('str.mode')}">
      <button type="button" data-edit="markup" aria-pressed="false">${t('str.markup')}</button>
      <button type="button" data-edit="preview" aria-pressed="true">${t('gl.sample')}</button>
      <button type="button" data-edit="breaks" aria-pressed="false">${t('gl.onlyBreaks')}</button>
    </div>
    <div class="draft-actions">
      ${tags.some(r => r.open) ? tool('str.clearStyle', 'data-clear-style', 'M4 5V3h16v2M12 3 8 19M5 19h6M15 14l6 6m0-6-6 6') +
        tool('gl.fonts', 'data-tags="font" aria-expanded="false"', 'M3 20 11 4h2l8 16M6 14h12') : ''}
      ${tags.some(r => r.sprite) ? tool('gl.sprites', 'data-tags="sprite" aria-expanded="false"', 'M3 3h18v18H3zM3 17l5-5 4 4 4-6 5 7M10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0') : ''}
      ${tool('gl.newline', 'data-line', 'M20 5v10H4m6-6-6 6 6 6')}
    </div>
  </div>
  <div class="tag-list" hidden></div>
  <div class="rich-draft" contenteditable="true" role="textbox" aria-multiline="true"
    aria-label="${t('str.placeholder')}" data-placeholder="${t('str.placeholder')}"></div>`;
}

// Record boundaries in the serialized text, including both sides of each
// invisible delimiter. No HTML from the editing surface goes to the API.
export function draftMap(root, rules) {
  let value = '';
  const points = [];
  function walk(node) {
    if (node.nodeType === 3) {
      const offset = node.parentNode?.hasAttribute('data-anchor') && node.data.startsWith('\u200b') ? 1 : 0;
      points.push({ node, offset, pos: value.length, length: node.data.length - offset });
      value += node.data.slice(offset);
      return;
    }
    const rule = rules[node.dataset?.richTip];
    if (rule?.token) { value += rule.token; return; }
    if (rule?.open) value += rule.open;
    for (let i = 0; i <= node.childNodes.length; i++) {
      if (i || node.dataset?.anchor === undefined) points.push({ node, offset: i, pos: value.length, length: 0 });
      if (node.childNodes[i]) walk(node.childNodes[i]);
    }
    if (rule?.close) value += rule.close;
  }
  walk(root);
  function offsetOf(node, offset) {
    const p = points.find(p => p.node === node && (p.length || p.offset === offset));
    return p ? p.pos + (p.length ? Math.max(0,offset - p.offset) : 0) : value.length;
  }
  function pointAt(offset) {
    const p = points.find(p => offset >= p.pos && offset <= p.pos + p.length)
      || points.find(p => offset < p.pos) || points.at(-1);
    return [p.node, p.offset + Math.max(0, Math.min(p.length, offset - p.pos))];
  }
  return { value, offsetOf, pointAt };
}

// Split paired styles at the selection boundaries. Sprites and line markers
// are content and must survive even when the whole field is selected.
export function clearStyle(value, start, end, key, rules) {
  const stack = [], spans = [], content = [];
  let pos = 0;
  for (const part of richParts(value, key, rules)) {
    const next = pos + (part.marker ?? part.text).length;
    if (part.rule?.open) {
      const span = { from: pos, inner: next, rule: part.rule };
      stack.push(span);
      spans.push(span);
    } else if (part.end) {
      Object.assign(stack.pop(), { outer: pos, to: next });
    }
    if (!part.rule?.open && !part.end) content.push([pos, next]);
    if (part.marker && pos < start && start < next) {
      if (start === end) start = end = next;
      else start = pos;
    }
    if (part.marker && pos < end && end < next) end = next;
    pos = next;
  }
  const touched = spans.filter(s => s.from < end && start < s.to);
  if (!touched.length) return { value, start, end };
  let before = value.slice(0, start), after = value.slice(end);
  const plain = content.filter(([from,to]) => from < end && to > start)
    .map(([from,to]) => value.slice(Math.max(start,from), Math.min(end,to))).join('');
  for (const s of touched.reverse()) {
    if (s.from < start) {
      if (before.length === s.inner) before = before.slice(0, s.from);
      else before += s.rule.close;
    }
    if (s.to > end) {
      if (after.length === value.length - s.outer) after = value.slice(s.to);
      else after = s.rule.open + after;
    }
  }
  return { value: before + plain + after, start: before.length, end: before.length + plain.length };
}

// Paint literal tags without rewriting the editable DOM or moving the caret.
const draftHighlights = new WeakMap();
export function highlightDraft(root, key, rules) {
  if (!globalThis.CSS?.highlights) return;
  for (const [name, range] of draftHighlights.get(root) || []) CSS.highlights.get(name)?.delete(range);
  draftHighlights.delete(root);
  if (root.hidden || root.dataset.mode !== 'breaks') return;

  const map = draftMap(root, rules);
  const ranges = [];
  let pos = 0;
  for (const { marker, text, rule } of richParts(map.value, key, rules)) {
    const end = pos + (marker ?? text).length;
    if (marker && !rule?.break) {
      const name = rule?.sprite ? 'draft-sprite' : 'draft-style';
      const range = document.createRange();
      range.setStart(...map.pointAt(pos));
      range.setEnd(...map.pointAt(end));
      if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight());
      CSS.highlights.get(name).add(range);
      ranges.push([name, range]);
    }
    pos = end;
  }
  draftHighlights.set(root, ranges);
}

export function clearDraftHighlights() {
  globalThis.CSS?.highlights?.delete('draft-sprite');
  globalThis.CSS?.highlights?.delete('draft-style');
}

// Use the game's literal delimiters. A name after the delimiter can also
// locate a font or sprite when the translator doesn't know its numeric ID.
export function tagMatches(before, rules, key, manual = false) {
  const active = rules.filter(r => key.startsWith(r.prefix || ''));
  const triggers = new Set(active.map(r => (r.open || r.token)[0]));
  let start = -1;
  for (const char of triggers) {
    if (!/[\p{L}\p{N}\s]/u.test(char)) start = Math.max(start, before.lastIndexOf(char));
  }
  if (start >= 0) {
    const prefix = before.slice(start);
    const name = prefix.slice(1).toLowerCase();
    const matches = active.filter(r => {
      const tag = r.open || r.token;
      if (tag[0] !== prefix[0] || tag.length === 1 || r.token === prefix) return false;
      return tag.startsWith(prefix) || (/^[a-z][\w.-]*$/i.test(name) &&
        [r.styleName, r.font, r.sprite].some(v => v?.toLowerCase().includes(name)));
    });
    if (matches.length) return { start, matches };
  }
  return { start: before.length, matches: manual ? active : [] };
}

function caretRect(field) {
  const rect = field.getBoundingClientRect();
  if (field.isContentEditable) {
    const sel = getSelection();
    const caret = sel.rangeCount && sel.getRangeAt(0).getBoundingClientRect();
    return caret?.height ? caret : rect;
  }
  // Textareas expose a selection offset but no caret rectangle.
  const mirror = document.createElement('div'), cursor = document.createElement('span');
  const css = getComputedStyle(field);
  mirror.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;box-sizing:border-box;';
  for (const k of ['font','lineHeight','padding','whiteSpace','overflowWrap','letterSpacing','direction','tabSize']) mirror.style[k] = css[k];
  mirror.style.left = rect.left - field.scrollLeft + 'px';
  mirror.style.top = rect.top - field.scrollTop + 'px';
  mirror.style.width = field.clientWidth + 'px';
  cursor.textContent = '\u200b';
  mirror.append(field.value.slice(0,field.selectionStart), cursor, field.value.slice(field.selectionStart));
  document.body.append(mirror);
  const caret = cursor.getBoundingClientRect();
  mirror.remove();
  return caret;
}

export function setupDrafts(view, context) {
  const ranges = new WeakMap();
  function remember(root) {
    const sel = getSelection();
    if (!sel.rangeCount || !root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return;
    const range = sel.getRangeAt(0);
    const map = draftMap(root, context(root).rules);
    ranges.set(root, [map.offsetOf(range.startContainer, range.startOffset), map.offsetOf(range.endContainer, range.endOffset)]);
  }
  document.addEventListener('selectionchange', () => {
    const active = document.activeElement;
    if (active?.matches('.rich-draft')) remember(active);
  });
  view.addEventListener('focusout', e => {
    if (e.target.matches('.rich-draft')) remember(e.target);
    const box = e.target.closest('.propose');
    if (box && !box.contains(e.relatedTarget)) close(box);
  });
  function close(box) {
    const list = box.querySelector('.tag-list');
    if (!list || list.hidden) return;
    list.hidden = true;
    list.replaceChildren();
    box.querySelector('[data-tags][aria-expanded=true]')?.setAttribute('aria-expanded', 'false');
  }
  function select(root, start, end) {
    const map = draftMap(root, context(root).rules);
    root.focus();
    getSelection().setBaseAndExtent(...map.pointAt(start), ...map.pointAt(end));
    ranges.set(root, [start, end]);
  }
  function change(ta, fromEditor = false) {
    const event = new Event('input', { bubbles: true });
    event.fromEditor = fromEditor;
    ta.dispatchEvent(event);
  }
  function insert(box, rule, completion) {
    const ta = box.querySelector('textarea'), root = box.querySelector('.rich-draft');
    if (ta.hidden) {
      remember(root);
      const [a,b] = ranges.get(root) || [ta.value.length, ta.value.length];
      ta.setSelectionRange(a,b);
    }
    if (completion) {
      ta.setRangeText('', completion.start, completion.end, 'end');
    }
    const start = ta.selectionStart, end = ta.selectionEnd;
    ta.setRangeText(rule.token ?? rule.open + ta.value.slice(start, end) + rule.close, start, end, 'end');
    const caret = rule.open && start === end ? start + rule.open.length : ta.selectionStart;
    close(box);
    change(ta);
    if (ta.hidden) select(root, caret, caret);
    else { ta.focus(); ta.setSelectionRange(caret, caret); }
  }
  let popup;
  function dismiss() {
    if (!popup) return;
    popup.field.removeAttribute('aria-activedescendant');
    popup.field.removeAttribute('aria-controls');
    popup.list.remove();
    popup = null;
  }
  function highlight(index) {
    const { field, list } = popup;
    list.children[popup.index]?.setAttribute('aria-selected', 'false');
    popup.index = (index + list.children.length) % list.children.length;
    const item = list.children[popup.index];
    item.setAttribute('aria-selected', 'true');
    field.setAttribute('aria-activedescendant', item.id);
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
  }
  function accept(index) {
    const current = popup;
    dismiss();
    insert(current.box, current.matches[index], current);
  }
  function suggest(field, manual = false) {
    dismiss();
    const box = field.closest('.propose'), root = box?.querySelector('.rich-draft');
    if (!root || field !== document.activeElement) return;
    const ta = box.querySelector('textarea');
    const { rules, key, option } = context(root);
    if (field === root) remember(root);
    const [from,end] = field === root ? ranges.get(root) || [] : [ta.selectionStart, ta.selectionEnd];
    if (from == null || from !== end) return;
    const { start, matches } = tagMatches(ta.value.slice(0,end), rules, key, manual);
    if (!matches.length) return;
    close(box);
    const rect = caretRect(field);
    const list = document.createElement('div');
    list.className = 'tag-list completions';
    list.id = 'tag-suggestions';
    list.role = 'listbox';
    list.setAttribute('aria-label', t('gl.insert'));
    list.innerHTML = matches.map((r,i) =>
      `<button type="button" tabindex="-1" role="option" id="tag-choice-${i}" data-choice="${i}">${option(r)}</button>`).join('');
    list.onmousedown = e => e.preventDefault();
    list.onclick = e => {
      const item = e.target.closest('[data-choice]');
      if (item) accept(Number(item.dataset.choice));
    };
    box.append(list);
    const below = innerHeight - rect.bottom;
    const above = below < Math.min(list.offsetHeight + 12, 280) && rect.top > below;
    list.style.maxHeight = Math.min(340, Math.max(60, (above ? rect.top : below) - 14)) + 'px';
    list.style.top = (above ? rect.top - list.offsetHeight - 5 : rect.bottom + 5) + 'px';
    list.style.left = Math.max(6, Math.min(rect.left, innerWidth - list.offsetWidth - 8)) + 'px';
    field.setAttribute('aria-controls', list.id);
    popup = { field, box, list, matches, start, end };
    highlight(0);
  }
  view.addEventListener('keydown', e => {
    if (e.isComposing || !e.target.matches('.rich-draft, textarea[data-act=draft]')) return;
    if (e.ctrlKey && e.code === 'Space' && e.target.closest('.propose').querySelector('.rich-draft')) {
      e.preventDefault();
      suggest(e.target, true);
      return;
    }
    if (!popup || popup.field !== e.target) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return dismiss();
    if (['ArrowDown','ArrowUp','Tab','Enter','Escape'].includes(e.key)) {
      e.preventDefault();
      if (e.key === 'Escape') dismiss();
      else if (e.key === 'Tab' || e.key === 'Enter') accept(popup.index);
      else highlight(popup.index + (e.key === 'ArrowDown' ? 1 : -1));
    } else dismiss();
  });
  document.addEventListener('pointerdown', e => { if (popup && !popup.list.contains(e.target)) dismiss(); });
  view.addEventListener('focusout', e => { if (popup?.field === e.target) dismiss(); });
  window.addEventListener('resize', dismiss);
  window.addEventListener('scroll', dismiss);
  window.addEventListener('hashchange', dismiss);
  view.addEventListener('click', e => {
    const sprite = e.target.closest('.rich-draft img.rich-icon');
    if (!sprite || e.shiftKey) return;
    const root = sprite.closest('.rich-draft');
    const range = document.createRange();
    range.setStartAfter(sprite);
    range.collapse(true);
    root.focus();
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    remember(root);
  });
  view.addEventListener('mousedown', e => {
    if (e.target.closest('[data-clear-style]')) e.preventDefault();
  });
  view.addEventListener('click', e => {
    const button = e.target.closest('[data-edit],[data-tags],[data-insert],[data-clear-style],[data-line]');
    if (!button) return;
    const box = button.closest('.propose');
    const root = box.querySelector('.rich-draft'), ta = box.querySelector('textarea');
    const { rules, key, option, spriteButton } = context(root);
    if (button.hasAttribute('data-clear-style')) {
      close(box);
      if (ta.hidden) remember(root);
      const [a,b] = ta.hidden ? ranges.get(root) || [ta.value.length, ta.value.length] : [ta.selectionStart, ta.selectionEnd];
      const result = clearStyle(ta.value, a, b, key, rules);
      const { start, end } = result;
      if (ta.value !== result.value) {
        ta.value = result.value;
        change(ta);
      }
      if (!ta.hidden) {
        ta.focus();
        ta.setSelectionRange(start, end);
      } else {
        select(root, start, end);
        // Keep typed text outside both adjacent style spans in Chromium.
        if (start === end && root.dataset.mode !== 'breaks' && root.querySelector('[data-rich-tip]')) {
          const sel = getSelection();
          const range = sel.getRangeAt(0);
          const anchor = document.createElement('span');
          anchor.dataset.anchor = '';
          anchor.textContent = '\u200b';
          range.insertNode(anchor);
          sel.collapse(anchor.firstChild, 1);
        }
      }
      return;
    }
    if (button.hasAttribute('data-line')) return insert(box, { token: lineMarker(rules, key) });
    if (button.hasAttribute('data-tags')) {
      const list = box.querySelector('.tag-list');
      const expanded = button.getAttribute('aria-expanded') === 'true';
      close(box);
      if (expanded) return;
      const font = button.dataset.tags === 'font';
      list.classList.toggle('sprite-picker', !font);
      list.innerHTML = rules.map((r,i) => {
        if (!key.startsWith(r.prefix || '')) return '';
        if (!font) return r.sprite ? spriteButton(r, i) : '';
        return r.open ? `<button type="button" data-insert="${i}">${option(r)}</button>` : '';
      }).join('');
      list.scrollTop = 0;
      list.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      list.scrollIntoView({ block: 'nearest' });
      if (font || !e.detail) list.firstElementChild?.focus({ preventScroll: true });
      return;
    }
    if (button.hasAttribute('data-insert')) return insert(box, rules[button.dataset.insert]);
    close(box);
    const preview = button.dataset.edit !== 'markup';
    if (button.getAttribute('aria-pressed') === 'true') {
      if (preview) select(root, ...(ranges.get(root) || [ta.value.length, ta.value.length]));
      else ta.focus();
      return;
    }
    root.dataset.mode = button.dataset.edit;
    const [start,end] = !ta.hidden ? [ta.selectionStart,ta.selectionEnd] : ranges.get(root) || [ta.value.length,ta.value.length];
    ta.hidden = preview;
    root.hidden = !preview;
    box.querySelectorAll('[data-edit]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    change(ta);
    if (preview) select(root, start, end);
    else { ta.focus(); ta.setSelectionRange(start,end); }
  });
  view.addEventListener('keydown', e => {
    const button = e.target.closest('[data-insert]');
    if (!button) return;
    const list = button.parentElement;
    if (e.key === 'Escape') {
      const box = list.closest('.propose');
      const trigger = box.querySelector('[data-tags][aria-expanded=true]');
      close(box);
      trigger?.focus();
      return;
    }
    const grid = list.classList.contains('sprite-picker');
    const cols = grid ? getComputedStyle(list).gridTemplateColumns.split(' ').length : 1;
    const index = Array.prototype.indexOf.call(list.children, button);
    const next = { ArrowDown: list.children[index + cols], ArrowUp: list.children[index - cols],
      ArrowLeft: grid && button.previousElementSibling, ArrowRight: grid && button.nextElementSibling,
      Home: list.firstElementChild, End: list.lastElementChild }[e.key];
    if (next) { e.preventDefault(); next.focus(); }
  });
  view.addEventListener('beforeinput', e => {
    if (!e.target.matches('.rich-draft')) return;
    if (e.inputType.startsWith('format')) e.preventDefault();
    if (!['insertParagraph','insertLineBreak'].includes(e.inputType)) return;
    e.preventDefault();
    const { rules, key } = context(e.target);
    insert(e.target.closest('.propose'), { token: lineMarker(rules,key) });
  });
  view.addEventListener('drop', e => { if (e.target.closest('.rich-draft')) e.preventDefault(); });
  view.addEventListener('paste', e => {
    if (!e.target.matches('.rich-draft')) return;
    e.preventDefault();
    const { rules, key } = context(e.target);
    const token = e.clipboardData.getData('text/plain').replace(/\r\n?|\n/g, () => lineMarker(rules,key));
    if (token) insert(e.target.closest('.propose'), { token });
  });
  view.addEventListener('input', e => {
    const root = e.target;
    if (!root.matches('.rich-draft')) return;
    const ta = root.closest('.propose').querySelector('textarea');
    ta.value = draftMap(root, context(root).rules).value;
    change(ta, true);
  });
  view.addEventListener('input', e => {
    if (e.isComposing || !e.inputType || !e.target.matches('.rich-draft, textarea[data-act=draft]')) return;
    suggest(e.target);
  });
  view.addEventListener('compositionend', e => {
    if (e.target.matches('.rich-draft, textarea[data-act=draft]')) suggest(e.target);
  });
}
