// Interface locales are independent of game translation languages.
// Load dictionaries on demand and use English for missing keys.

/** Map each locale code to its native name. */
export const LOCALES = [
  ['ru', 'Русский'],
  ['en', 'English'],
  ['uk', 'Українська'],
  ['de', 'Deutsch'],
  ['es', 'Español'],
  ['fr', 'Français'],
  ['pt-BR', 'Português (BR)'],
  ['pl', 'Polski'],
  ['zh', '中文'],
  ['ja', '日本語'],
];
const CODES = LOCALES.map(([c]) => c);
const FALLBACK = 'en';

let current = FALLBACK;
let dict = {};
let fallback = {};
let plural = new Intl.PluralRules(FALLBACK);
const cache = {};

const load = (code) => (cache[code] ??= import(`./locales/${code}.js`).then((m) => m.default));

/** Prefer exact matches and then match the base language. */
export function matchLocale(code) {
  if (!code) return null;
  const lc = String(code).toLowerCase();
  const exact = CODES.find((c) => c.toLowerCase() === lc);
  if (exact) return exact;
  const base = lc.split(/[-_]/)[0];
  return CODES.find((c) => c.toLowerCase().split('-')[0] === base) || null;
}

/** Prefer a saved choice, browser languages and finally English. */
export function detectLocale(saved) {
  const fromSaved = matchLocale(saved);
  if (fromSaved) return fromSaved;
  for (const l of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const m = matchLocale(l);
    if (m) return m;
  }
  return FALLBACK;
}

export async function setLocale(code) {
  const next = matchLocale(code) || FALLBACK;
  const [d, f] = await Promise.all([load(next), load(FALLBACK)]);
  dict = d;
  fallback = f;
  current = next;
  plural = new Intl.PluralRules(next);
  document.documentElement.lang = next;
  return next;
}

export const getLocale = () => current;

/**
 * Substitute named parameters in the selected dictionary entry.
 * Select plural forms using the current locale.
 */
export function t(key, params = {}) {
  let v = dict[key] ?? fallback[key] ?? key;
  if (typeof v === 'object') v = v[plural.select(Number(params.n) || 0)] ?? v.other;
  return String(v).replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
}
