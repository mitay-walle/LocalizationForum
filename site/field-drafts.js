// Bind each control to its original page, even while a new route is loading.
export function fieldDrafts(storage, account) {
  const fields = new WeakMap();
  const key = parts => 'draft:' + JSON.stringify([account(), ...parts]);
  function save(field) {
    const entry = fields.get(field);
    if (!entry || field.disabled || field.readOnly) return;
    const value = field.value;
    storage.set(entry.key, value === entry.base ? null : JSON.stringify({ base: entry.base, value }));
  }
  function bind(field, parts) {
    if (!field || field.disabled || field.readOnly || !['textarea','text','search','url'].includes(field.type)
        || field.name === 'confirm' || field.autocomplete?.includes('password')) return false;
    const entry = { key: key(parts), base: field.value };
    fields.set(field, entry);
    let data;
    try { data = JSON.parse(storage.get(entry.key)); } catch { return false; }
    // Never replace a different server revision with an older form value.
    if (!data || data.base !== entry.base || typeof data.value !== 'string') return false;
    field.value = data.value;
    return true;
  }
  function form(root, ...parts) {
    for (const field of root.querySelectorAll('input,textarea')) {
      const name = field.name || (field.hasAttribute('data-lp-code') && 'language-code');
      if (name) bind(field, [...parts, name]);
    }
  }
  function clear(field, submitted = field.value) {
    const entry = fields.get(field);
    if (!entry || submitted !== field.value) return;
    const stored = storage.get(entry.key);
    if (stored === JSON.stringify({ base: entry.base, value: submitted })) storage.set(entry.key, null);
    entry.base = submitted;
  }
  // Capture before the request. Failed submissions and subsequent edits survive.
  function pending(root) {
    const snapshot = Array.from(root.querySelectorAll('input,textarea'), field => [field, field.value, fields.get(field)]);
    return () => {
      for (const [field, value, entry] of snapshot) if (entry && fields.get(field) === entry) clear(field, value);
    };
  }
  return { bind, form, save, clear, pending, key };
}
