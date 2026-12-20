import { makeZip, readArchive } from './zip.js';

const langCode = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const decoder = new TextDecoder('utf-8', { fatal: true });

function record(value, limit) {
  const item = typeof value === 'string' ? { text: value } : value;
  if (!object(item) || typeof item.text !== 'string' || !item.text.trim() || item.text.length > limit) throw Error('text');
  for (const key of ['description', 'source_description', 'note']) {
    const field = item[key];
    if (field !== undefined && (typeof field !== 'string' || field.length > (key === 'note' ? 1000 : 2000))) throw Error(key);
  }
  return item;
}

/** @param {((bytes:Uint8Array,size:number)=>Promise<Uint8Array>) | undefined} [decompress] */
export async function unpackGlossary(bytes, source, decompress, maxBytes = 64 * 1024 * 1024) {
  const files = await readArchive(bytes, decompress, maxBytes);
  const documents = new Map(), images = new Map(), assets = new Map();
  for (const { path, name, data } of files) {
    if (/^(icons\/[^/]+\.png|fonts\/[^/]+\.(?:(?:woff2|ttf|otf)(?:\.png)?|sample\.png))$/.test(path)) {
      const file = path.split('/')[1];
      if (assets.has(file)) throw Error(path);
      assets.set(file, data);
    } else if (/\.png$/i.test(path)) {
      if (!/^sprites\/[^/]+\.png$/i.test(path) || images.has(path)) throw Error(path);
      images.set(path, data);
    } else {
      if (path !== name + '.json' || (name !== 'sprites' && name !== 'rich-text' && !langCode.test(name)) || documents.has(name)) throw Error(path);
      const doc = JSON.parse(decoder.decode(data));
      if (!object(doc)) throw Error(path);
      documents.set(name, doc);
    }
  }
  const original = documents.get(source), sprites = documents.get('sprites') ?? {};
  if (!original) throw Error(source);
  const rich = documents.get('rich-text');
  if ((rich && !Array.isArray(rich.rules)) || (!rich && assets.size)) throw Error('rich-text.json');
  documents.delete('rich-text');
  documents.delete(source);
  documents.delete('sprites');
  const entries = [], terms = new Set(), used = new Set(), mapped = new Set();
  let volume = 0;
  for (const [lang, translations] of documents) {
    for (const [id, value] of Object.entries(translations)) {
      if (!id || !Object.hasOwn(original, id)) throw Error(id);
      const src = record(original[id], 250), dest = record(value, 500);
      const term = src.text.trim(), key = lang + '/' + term;
      if (terms.has(key)) throw Error(key);
      terms.add(key);
      used.add(id);
      const mapping = Object.hasOwn(sprites, id) ? sprites[id] : undefined;
      const path = object(mapping) ? mapping[lang] : mapping;
      if (path !== undefined && !images.has(path)) throw Error(id);
      if (path) mapped.add(path);
      const png = images.get(path);
      volume += png?.length || 0;
      if (volume > maxBytes || entries.length >= 20000) throw Error('limits');
      entries.push({ term, lang, translation: dest.text, description: dest.description,
        source_description: dest.source_description ?? src.description, note: dest.note, png });
    }
  }
  for (const [id, mapping] of Object.entries(sprites)) {
    if (!used.has(id) || (object(mapping) && Object.keys(mapping).some(lang => !Object.hasOwn(documents.get(lang) ?? {}, id)))) throw Error(id);
  }
  if (!entries.length || used.size !== Object.keys(original).length || images.size !== mapped.size) throw Error('unmatched');
  return { entries, rich: rich ? { rules: rich.rules, files: Array.from(assets, ([name, data]) => ({ name, data })) } : undefined };
}

/**
 * @param {{term:string,lang:string,translation:string,description:string,source_description:string,note:string,sprite_id:string}[]} entries
 * @param {string} source
 * @param {(id:string, rich?:boolean)=>Promise<Uint8Array>} load
 * @param {{rules:unknown[],assets:Record<string,string>}} [rich]
 */
export async function packGlossary(entries, source, load, rich) {
  const docs = new Map([[source, Object.create(null)]]), sprites = Object.create(null);
  const images = new Map(), paths = new Map();
  for (const e of entries) {
    if (!langCode.test(e.lang) || e.lang === source) throw Error(e.lang);
    const id = e.term;
    const src = docs.get(source)[id] ??= { text: id, description: e.source_description };
    if (!docs.has(e.lang)) docs.set(e.lang, Object.create(null));
    const dest = docs.get(e.lang)[id] = { text: e.translation, description: e.description, note: e.note };
    if (src.description !== e.source_description) dest.source_description = e.source_description;
    if (e.sprite_id) {
      if (!paths.has(e.sprite_id)) paths.set(e.sprite_id, 'sprites/' + (paths.size + 1) + '.png');
      (sprites[id] ??= Object.create(null))[e.lang] = paths.get(e.sprite_id);
    }
  }
  docs.set('sprites', sprites);
  if (rich) {
    docs.set('rich-text', { rules: rich.rules });
    for (const [file, id] of Object.entries(rich.assets)) paths.set(id, (/\.(?:(?:woff2|ttf|otf)(?:\.png)?|sample\.png)$/.test(file) ? 'fonts/' : 'icons/') + file);
  }
  const files = Array.from(docs, ([name, doc]) => ({ path: name + '.json', content: JSON.stringify(doc, null, 2) }));
  const queue = [...paths];
  let total = 0;
  async function worker() {
    while (queue.length) {
      const [id, path] = queue.pop();
      const bytes = await load(id, !path.startsWith('sprites/'));
      total += bytes.length;
      if (total > 64 * 1024 * 1024) throw Error('limits');
      images.set(path, bytes);
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  const zip = makeZip([...files, ...Array.from(paths.values(), path => ({ path, bytes: images.get(path) }))]);
  await unpackGlossary(new Uint8Array(await zip.arrayBuffer()), source);
  return zip;
}
