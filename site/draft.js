import { t } from './i18n.js';
import { lineMarker } from './rich.js';

export function draftTools() {
  return `<div class="draft-bar">
    <div role="group" aria-label="${t('str.mode')}">
      <button type="button" data-edit="markup" aria-pressed="false">${t('str.markup')}</button>
      <button type="button" data-edit="preview" aria-pressed="true">${t('gl.sample')}</button>
      <button type="button" data-edit="breaks" aria-pressed="false">${t('gl.onlyBreaks')}</button>
    </div>
    <button type="button" data-tags aria-expanded="false">${t('gl.insert')} ▾</button>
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
    box.querySelector('[data-tags]').setAttribute('aria-expanded', 'false');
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
  function insert(box, rule) {
    const ta = box.querySelector('textarea'), root = box.querySelector('.rich-draft');
    if (ta.hidden) {
      remember(root);
      const [a,b] = ranges.get(root) || [ta.value.length, ta.value.length];
      ta.setSelectionRange(a,b);
    }
    const start = ta.selectionStart, end = ta.selectionEnd;
    ta.setRangeText(rule.token ?? rule.open + ta.value.slice(start, end) + rule.close, start, end, 'end');
    const caret = rule.open && start === end ? start + rule.open.length : ta.selectionStart;
    change(ta);
    if (ta.hidden) select(root, caret, caret);
    else { ta.focus(); ta.setSelectionRange(caret, caret); }
    close(box);
  }
  view.addEventListener('click', e => {
    const button = e.target.closest('[data-edit],[data-tags],[data-insert]');
    if (!button) return;
    const box = button.closest('.propose');
    const root = box.querySelector('.rich-draft'), ta = box.querySelector('textarea');
    const { rules, key, option } = context(root);
    if (button.hasAttribute('data-tags')) {
      const list = box.querySelector('.tag-list');
      if (!list.hidden) return close(box);
      list.innerHTML = rules.map((r,i) => key.startsWith(r.prefix || '') ?
        `<button type="button" data-insert="${i}">${option(r)}</button>` : '').join('');
      list.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      list.firstElementChild?.focus({ preventScroll: true });
      list.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (button.hasAttribute('data-insert')) return insert(box, rules[button.dataset.insert]);
    close(box);
    const preview = button.dataset.edit !== 'markup';
    if (button.getAttribute('aria-pressed') === 'true') return;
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
      close(box);
      box.querySelector('[data-tags]').focus();
      return;
    }
    const next = { ArrowDown: button.nextElementSibling, ArrowUp: button.previousElementSibling,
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
}
