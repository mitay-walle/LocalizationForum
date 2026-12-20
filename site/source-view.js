export function selectedSource(row, primary, selected) {
  const value = row.sources?.[selected];
  return value == null || value === '' ? { code: primary, value: row.source } : { code: selected, value };
}

// Match complete words in the displayed language. Prefer the longest phrase
// at each position and group translations of the same term in one tooltip.
export function termRanges(text, entries, primary, language) {
  const hits = [];
  entries.forEach((entry, index) => {
    const term = language === primary ? entry.term : entry.lang === language ? entry.translation : '';
    if (!term) return;
    const pattern = new RegExp('(?<![\\p{L}\\p{N}])' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}])', 'giu');
    for (const match of text.matchAll(pattern)) {
      hits.push({ start: match.index, end: match.index + match[0].length, indexes: [index] });
    }
  });
  const result = [];
  for (const hit of hits.sort((a,b) => a.start - b.start || b.end - a.end)) {
    const last = result.at(-1);
    if (!last || hit.start >= last.end) result.push(hit);
    else if (hit.start === last.start && hit.end === last.end) last.indexes.push(hit.indexes[0]);
  }
  return result;
}

export function setupTooltips(view, contents) {
  const tip = document.createElement('div');
  tip.id = 'term-tooltip';
  tip.role = 'tooltip';
  tip.hidden = true;
  document.body.append(tip);
  let current, timer;
  function hide() {
    current?.removeAttribute('aria-describedby');
    current = null;
    tip.hidden = true;
    tip.replaceChildren();
  }
  function show(el) {
    clearTimeout(timer);
    if (current === el) return;
    hide();
    tip.innerHTML = contents(el);
    if (!tip.innerHTML) return;
    current = el;
    el.setAttribute('aria-describedby', tip.id);
    tip.hidden = false;
    position(el);
  }
  tip.addEventListener('load', () => { if (current) position(current); }, true);
  function position(el) {
    const rect = el.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 12)) + 'px';
    const below = innerHeight - rect.bottom;
    const above = rect.top;
    tip.style.maxHeight = Math.max(80, Math.max(above, below) - 16) + 'px';
    tip.style.top = (below >= tip.offsetHeight + 12 || below >= above ? rect.bottom + 5 : above - tip.offsetHeight - 5) + 'px';
  }
  const leave = () => { clearTimeout(timer); timer = setTimeout(hide, 180); };
  for (const event of ['pointerover', 'focusin', 'click']) {
    view.addEventListener(event, e => {
      const term = e.target.closest('[data-help], [data-hit], [data-string-key], [data-rich-tip]');
      if (term && (event === 'pointerover' || !term.closest('.rich-draft'))) show(term);
    });
  }
  view.addEventListener('pointerout', e => {
    if (current && current.contains(e.target) && !current.contains(e.relatedTarget) && e.pointerType !== 'touch') leave();
  });
  view.addEventListener('focusout', e => { if (current && e.target === current) leave(); });
  tip.onpointerenter = () => clearTimeout(timer);
  tip.onpointerleave = leave;
  document.addEventListener('pointerdown', e => { if (!tip.contains(e.target) && e.target !== current) hide(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); });
  window.addEventListener('scroll', hide);
  window.addEventListener('resize', hide);
  window.addEventListener('hashchange', hide);
  return hide;
}
