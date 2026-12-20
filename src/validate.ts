/**
 * Check placeholders, markup and language rules.
 * Errors block submissions. Warnings are advisory.
 */

export interface Rule {
  pattern: string;
  keyPattern?: string;
  flags?: string;
  message: string;
  level?: 'error' | 'warn';
}

export interface MarkupRule {
  prefix?: string;
  sprite?: string;
  open?: string;
  close?: string;
  break?: boolean;
  token?: string;
}

export interface Issue {
  level: 'error' | 'warn';
  message: string;
}

// Normalize conditional expressions to the variable name and allow translated branches.
const BRACE = /\{([A-Za-z0-9_]+)[^{}]*\}/g;
// printf: %s %d %1$s %.2f %%
const PRINTF = /%(?:\d+\$)?[-+ #0]*\d*(?:\.\d+)?[sdifuxXeEgGc@]/g;
// Markup includes HTML-like tags and bracketed codes.
const TAG = /<\/?[A-Za-z][A-Za-z0-9_-]*(?:[= ][^<>]*)?\/?>|\[\/?[A-Za-z]+(?:=[^\]]*)?\]/g;
// Literal escape sequences such as RimWorld line breaks.
const ESCAPE = /\\[nt]/g;

function tokens(text: string, zan: boolean): Map<string, number> {
  const out = new Map<string, number>();
  const add = (t: string) => out.set(t, (out.get(t) ?? 0) + 1);
  if (zan) {
    // Preserve the tag code and whether it has a label. Allow the label to change.
    text = text.replace(/\{(\d*)\*([^{}]*)\}|\{\d+\}|~+/g, (tag, code, label) => {
      if (code === undefined) {
        add(tag);
        return ' ';
      }
      add('{' + code + '*' + (label.trim() ? '…' : '') + '}');
      return ' ' + label + ' ';
    });
    for (const m of text.matchAll(/[{}]|\d+(?:[.,]\d+)?(?:\s*%)?/g))
      add(m[0].replace(/\s+%$/, '%').replace(',', '.'));
    // A phrase like "80% slower" has no printf placeholder.
    text = text.replace(/(?<=\d)%(?=\s)/g, ' ');
    if (/^<[^<>]+>$/.test(text.trim())) text = text.replace(/[<>]/g, '');
  } else {
    for (const m of text.matchAll(BRACE)) add('{' + m[1] + '}');
  }
  for (const m of text.matchAll(PRINTF)) add(m[0]);
  for (const m of text.matchAll(TAG)) add(m[0].replace(/[= ].*?(\/?[>\]])$/, '$1'));
  for (const m of text.matchAll(ESCAPE)) add(m[0]);
  return out;
}

export function checkPlaceholders(source: string, translation: string, zan = false, markup: MarkupRule[] = [], key = ''): Issue[] {
  const src = tokens(source, zan);
  const dst = tokens(translation, zan);
  const issues: Issue[] = [];
  const optional = new Set<string>();
  for (const rule of markup) {
    if (!key.startsWith(rule.prefix || '')) continue;
    if (rule.token && (rule.sprite || rule.break)) optional.add(rule.token);
    if (zan && rule.open && rule.close) optional.add(rule.open + '…' + rule.close);
  }
  const cosmetic = (t: string) => optional.has(t) || (zan && /^~+$/.test(t));
  for (const [t, n] of src) {
    const have = dst.get(t) ?? 0;
    if (have < n) issues.push({ level: t === '\\n' || cosmetic(t) ? 'warn' : 'error', message: `Missing ${t}${n > 1 ? ` (expected ${n}, found ${have})` : ''}` });
  }
  for (const [t, n] of dst) {
    if (!src.has(t)) issues.push({ level: cosmetic(t) ? 'warn' : 'error', message: `Extra ${t} is absent from the source` });
    else if (n > (src.get(t) ?? 0) && t !== '\\n') issues.push({ level: zan && !cosmetic(t) ? 'error' : 'warn', message: `${t} occurs more often than in the source` });
  }
  return issues;
}

export function checkRules(translation: string, rules: Rule[] = [], key = ''): Issue[] {
  const issues: Issue[] = [];
  for (const r of rules) {
    let re: RegExp;
    try {
      if (r.keyPattern && !new RegExp(r.keyPattern, 'u').test(key)) continue;
      re = new RegExp(r.pattern, r.flags ?? 'u');
    } catch {
      continue; // Ignore malformed rules so one bad expression cannot block submissions.
    }
    if (re.test(translation)) issues.push({ level: r.level ?? 'warn', message: r.message });
  }
  return issues;
}

export function validateVariant(source: string, translation: string, rules: Rule[] = [], format?: string | null, markup: MarkupRule[] = [], key = ''): Issue[] {
  const text = translation;
  if (!text.trim()) return [{ level: 'error', message: 'Translation is empty' }];
  if (text.length > 10000) return [{ level: 'error', message: 'Translation is too long' }];
  // RimWorld jobs accept bare targets and braced targets inside lookup expressions.
  const normalize = (s: string) => format === 'rimworld' && /[rR]eportString$/.test(key)
    ? s.replace(/(?<![\w{])Target[A-C]\b/g, '{$&}') : s;
  const issues = [...checkPlaceholders(normalize(source), normalize(text), format === 'zanzarah', markup, key), ...checkRules(text, rules, key)];
  if (text !== text.trim()) issues.push({ level: 'warn', message: 'Leading or trailing whitespace' });
  return issues;
}
