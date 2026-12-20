import { t } from './i18n.js';
import { zzRules, sampleId } from './rich.js';

export function glossaryTabs(box, rich) {
  const tabs = [...box.querySelector('.gl-tabs').querySelectorAll('[role=tab]')];
  function select(index) {
    tabs.forEach((tab, i) => {
      tab.setAttribute('aria-selected', String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      box.querySelector('#' + tab.getAttribute('aria-controls')).hidden = i !== index;
    });
  }
  tabs.forEach((tab, i) => {
    tab.onclick = () => {
      select(i);
      const [path, query] = location.hash.split('?');
      const params = new URLSearchParams(query);
      if (i) params.set('tab', 'rich-text');
      else params.delete('tab');
      history.replaceState(history.state, '', path + (params.size ? '?' + params : ''));
    };
    tab.onkeydown = e => {
      const index = { ArrowRight: 1 - i, ArrowLeft: 1 - i, Home: 0, End: 1 }[e.key];
      if (index === undefined) return;
      e.preventDefault();
      tabs[index].focus();
      tabs[index].click();
    };
  });
  select(rich ? 1 : 0);
}

export function richPanel(editable) {
  return `<div class="rich-layout">
    <section>
      <h2>${t('gl.examples')}</h2>
      <p class="muted">${t('gl.try')}</p>
      <div class="gl-tabs" role="tablist" aria-label="${t('gl.examples')}">
        ${['fonts','sprites','breaks'].map(kind => `<button role="tab" data-kind="${kind}" id="rules-${kind}" aria-controls="rule-list">${t('gl.' + kind)}</button>`).join('')}
      </div>
      <div role="tabpanel" id="rule-list">
      <input type="search" data-rule-search placeholder="${t('gl.ruleSearch')}" aria-label="${t('gl.ruleSearch')}">
      <div data-examples></div></div>
      ${editable ? `<div class="actions">
        <button class="btn small" data-add="style">+ ${t('gl.style')}</button>
        <button class="btn small" data-add="icon">+ ${t('gl.icon')}</button>
        <button class="btn small" data-add="break">+ ${t('gl.newline')}</button>
      </div>` : ''}
    </section>
    <section class="form">
      <h2>${t('gl.sample')}</h2>
      <label>${t('gl.key')}<input data-key></label>
      <label>${t('gl.raw')}<textarea rows="3" data-sample></textarea></label>
      <output></output>
      ${editable ? `<div data-fields class="form"></div>
        <details data-fonts><summary>${t('gl.fonts')} <span></span></summary>
          <label>TTF · WOFF2 · OTF<input type="file" multiple accept=".woff2,.ttf,.otf"></label>
          <label>${t('gl.fontImage')}<input type="file" multiple accept=".png"></label>
          <ul></ul>
        </details>
        <details data-icons><summary>${t('gl.sprites')} <span></span></summary>
          <label>PNG<input type="file" multiple accept=".png"></label>
          <input type="search" placeholder="${t('gl.findIcon')}" aria-label="${t('gl.findIcon')}">
          <ul></ul>
        </details>
        <details><summary>${t('gl.rulesJson')}</summary>
          <p class="muted">${t('gl.richHelp')}</p>
          <label>JSON<textarea data-json rows="10" spellcheck="false" class="mono"></textarea></label>
          <button class="btn small" data-preset>${t('gl.preset')}</button>
        </details>
        <div class="actions"><button class="btn primary" data-rich-save>${t('common.save')}</button>
        <button class="link" data-reset>${t('common.cancel')}</button></div>
        <p aria-live="polite"></p>` : ''}
    </section>
  </div>`;
}

export function setupExamples(panel, render, esc, image) {
  const get = selector => panel.querySelector(selector);
  const editor = get('[data-json]');
  const fields = get('[data-fields]');
  const examples = get('[data-examples]');
  const search = get('[data-rule-search]');
  search.oninput = () => { draw(); examples.scrollTop = 0; };
  const sample = get('[data-sample]'), key = get('[data-key]'), out = get('output');
  let rules = [], index = 0;
  const tabs = [...panel.querySelectorAll('[data-kind]')];
  let category = 'fonts';
  const kind = r => r.open !== undefined ? 'fonts' : r.break ? 'breaks' : 'sprites';
  tabs.forEach((tab, i) => {
    tab.onclick = () => {
      category = tab.dataset.kind;
      search.value = '';
      select(rules.findIndex(r => kind(r) === category));
      examples.scrollTop = 0;
    };
    tab.onkeydown = e => {
      const next = { ArrowRight: (i+1)%3, ArrowLeft: (i+2)%3, Home: 0, End: 2 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    };
  });
  const example = rule => {
    const text = t('gl.exampleWord');
    if (rule.open) return rule.open + text + rule.close;
    return rule.break ? text + rule.token + t('gl.exampleLine') : rule.token + ' ' + text;
  };
  function preview() {
    out.innerHTML = render(sample.value, key.value, rules);
  }
  function draw() {
    if (editor && document.activeElement !== editor) editor.value = JSON.stringify(rules, null, 2);
    const query = search.value.toLowerCase().trim();
    for (const tab of tabs) {
      const active = tab.dataset.kind === category;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active) get('#rule-list').setAttribute('aria-labelledby', tab.id);
    }
    const fonts = category === 'fonts';
    examples.classList.toggle('font-rows', fonts);
    examples.classList.toggle('sprite-grid', category === 'sprites');
    const groups = new Map();
    rules.forEach((rule, i) => {
      if (kind(rule) !== category) return;
      if (query && ![rule.prefix, rule.open, rule.token, rule.styleName, rule.font, rule.sprite].some(v => String(v || '').toLowerCase().includes(query))) return;
      // Group the display only. Each binding keeps its own editable rule.
      const id = fonts ? rule.styleName || rule.font || i : category === 'sprites' ? rule.prefix || '*' : i;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(i);
    });
    const rows = [...groups].map(([id, indexes]) => {
      if (category === 'sprites') {
        return `<strong>${esc(id)}</strong>` + indexes.map(i => {
          const r = rules[i];
          const label = esc([r.token, id, r.sprite].join(' · '));
          return `<button type="button" class="rich-example" aria-pressed="${index === i}" data-example="${i}" title="${label}" aria-label="${label}">
            ${image(r) || '<span>—</span>'}<code>${esc(r.token)}</code></button>`;
        }).join('');
      }
      const i = indexes.includes(index) ? index : indexes[0];
      const rule = rules[i], text = example(rule);
      if (!fonts) return `<button class="rich-example" aria-pressed="${index === i}" data-example="${i}">
        <span><code>${esc(text)}</code><small>${esc(rule.prefix || '*')} · ${t('gl.newline')}</small></span>
        <span>${render(text, rule.prefix || '', rules)}</span></button>`;
      const name = esc(rule.styleName || rule.font || t('gl.style'));
      const bindings = indexes.map(j => {
        const r = rules[j];
        return `<button type="button" data-example="${j}" aria-pressed="${index === j}">
          <code>${esc(r.open)}…${esc(r.close)}</code> ${esc(r.prefix || '*')}</button>`;
      }).join('');
      return `<div class="rich-example font-group">
        <div><b>${name}</b>${bindings}</div>
        <button type="button" data-example="${i}" aria-label="${name}">
          <span>${render(text, rule.prefix || '', rules)}</span><span>${image(rule) || '—'}</span>
        </button></div>`;
    }).join('');
    const header = fonts ? `<div class="rich-example sample-header"><span>${t('str.markup')}</span><span>${t('gl.forum')}</span><span>${t('gl.gamePreview')}</span></div>` : '';
    examples.innerHTML = header + (rows || `<p class="muted">${t('gl.noRules')}</p>`);
    preview();
  }
  function select(i, fill = true) {
    index = i;
    const rule = rules[i];
    if (rule) category = kind(rule);
    if (fill) {
      key.value = (rule?.prefix || '') + 'example';
      sample.value = rule ? example(rule) : t('gl.exampleWord');
    }
    draw();
    if (!fields) return;
    if (!rule) { fields.innerHTML = ''; return; }
    const input = (name, label, attrs = '') => `<label>${label}<input data-field="${name}" value="${esc(rule[name] ?? '')}" ${attrs}></label>`;
    const check = (name, label) => `<label class="check"><input type="checkbox" data-field="${name}" ${rule[name] ? 'checked' : ''}> ${label}</label>`;
    fields.innerHTML = `<h3>${t('gl.editRule')}</h3>
      ${input('prefix', t('gl.prefix'))}
      ${rule.open !== undefined ? `<div class="row2">${input('open', t('gl.open'))}${input('close', t('gl.close'))}</div>
        ${input('styleName', t('gl.styleName'))}
        ${input('font', t('gl.font'), 'placeholder="serif"')}
        <div class="row2">${input('color', t('gl.color'), 'placeholder="#f2d2aa"')}${input('outline', t('gl.outline'), 'placeholder="#24170e"')}</div>
        <div class="row2">${input('size', t('gl.size'), 'type="number" step="0.05" min="0.5" max="3"')}${input('spacing', t('gl.spacing'), 'type="number" step="0.005" min="-0.05" max="0.3"')}</div>
        <div class="actions">${check('bold', t('gl.bold'))}${check('italic', t('gl.italic'))}</div>`
        : input('token', t('gl.tag')) + (rule.break ? '' : input('sprite', t('gl.icon') + ' · PNG'))}
      <button class="link" data-remove>${t('gl.removeRule')}</button>`;
    get('[data-remove]').onclick = () => { rules.splice(index, 1); select(rules.findIndex(r => kind(r) === category)); };
  }
  examples.onclick = e => {
    const button = e.target.closest('[data-example]');
    if (!button) return;
    select(Number(button.dataset.example));
    examples.querySelector(`[data-example="${index}"]`)?.focus({ preventScroll: true });
  };
  sample.oninput = key.oninput = preview;
  if (editor) {
    fields.oninput = e => {
      const input = e.target, name = input.dataset.field;
      if (!name) return;
      const rule = rules[index];
      const old = example(rule);
      if (!input.value && !['open','close','token','sprite'].includes(name)) delete rule[name];
      else rule[name] = input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.valueAsNumber : input.value;
      if (old === sample.value) sample.value = example(rule);
      if (name === 'prefix') key.value = input.value + 'example';
      draw();
    };
    editor.oninput = () => {
      try {
        const next = JSON.parse(editor.value);
        if (!Array.isArray(next) || next.length > 512 || next.some(r => !r || typeof (r.open || r.token) !== 'string' ||
          !(r.open || r.token) || (r.open && (typeof r.close !== 'string' || !r.close)))) throw Error();
        rules = next;
        select(Math.min(Math.max(0, index), Math.max(0, rules.length - 1)), false);
      } catch {
        fields.innerHTML = examples.innerHTML = '';
        out.textContent = t('gl.invalidRules');
      }
    };
    panel.addEventListener('click', event => {
      const file = event.target.closest('[data-asset]');
      if (!file) return;
      const name = file.dataset.asset;
      const match = rules.findIndex(r => r.styleName === name || r.font === name || r.sprite === name);
      if (match < 0) return;
      search.value = name;
      select(match);
      examples.scrollTop = 0;
      key.scrollIntoView({ block: 'center' });
    });
    get('[data-preset]').onclick = () => { rules = structuredClone(zzRules); select(0); };
    panel.querySelectorAll('[data-add]').forEach(button => button.onclick = () => {
      const defaults = { style: { open: '[b]', close: '[/b]', bold: true }, icon: { token: '[icon]', sprite: 'icon.png' }, break: { token: '[br]', break: true } };
      search.value = '';
      rules.push(defaults[button.dataset.add]);
      select(rules.length - 1);
      fields.querySelector('[data-field]:not([data-field=prefix])').focus();
    });
  }
  return saved => { search.value = ''; rules = structuredClone(saved || []); select(0); };
}

export function renderAssets(panel, config, base, esc, render) {
  const { assets = {}, rules = [] } = config;
  const fonts = panel.querySelector('[data-fonts]');
  const icons = panel.querySelector('[data-icons]');
  const styles = new Map(), sprites = new Set();
  for (const rule of rules) {
    if (rule.sprite) sprites.add(rule.sprite);
    if (rule.open) {
      const name = rule.styleName || rule.font;
      if (name && !styles.has(name)) styles.set(name, rule);
    }
  }
  for (const group of [fonts, icons]) {
    const list = [...(group === fonts ? styles.keys() : sprites)].sort((a,b) => a.localeCompare(b, undefined, { numeric: true }));
    group.querySelector('summary span').textContent = '(' + list.length + ')';
    group.querySelector('ul').innerHTML = list.map(name => {
      const rule = group === fonts && styles.get(name);
      const image = rule ? sampleId(assets, rule) : assets[name];
      const sample = image ? `<img loading="lazy" src="${esc(base + image)}" alt="${esc(name)}">` : '';
      const word = rule ? `<span>${render(rule)}</span>` : '';
      return `<li><button type="button" data-asset="${esc(name)}"><b>${esc(name)}</b>${word}${sample}</button></li>`;
    }).join('');
  }
  const filter = icons.querySelector('input[type=search]');
  filter.value = '';
  filter.oninput = () => {
    for (const item of icons.querySelectorAll('li')) item.hidden = !item.textContent.toLowerCase().includes(filter.value.trim().toLowerCase());
  };
}
