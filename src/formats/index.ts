import { db } from '../db.js';
import { jsonFlat, jsonNested } from './json.js';
import { LINE_PRESETS, makeLinesFormat } from './lines.js';
import { rimworld } from './rimworld.js';
import type { Format } from './types.js';

export type { Format, ParsedString, OutString } from './types.js';
export { validateLinesConfig, makeLinesFormat } from './lines.js';

/** Built-in parsers for structured formats. */
const BUILTIN: Record<string, { format: Format; title: string; extensions: string[] }> = {
  rimworld: { format: rimworld, title: 'RimWorld (Keyed / DefInjected XML)', extensions: ['.xml'] },
  json: { format: jsonFlat, title: 'Flat JSON { "key": "text" }', extensions: ['.json'] },
  zanzarah: { format: { ...jsonFlat, id: 'zanzarah' }, title: 'ZanZarah (en.json)', extensions: ['.json'] },
  'json-nested': { format: jsonNested, title: 'Nested JSON { "menu": { "start": "…" } }', extensions: ['.json'] },
};

export const builtinIds = Object.keys(BUILTIN);
export const isBuiltin = (id: string) => id in BUILTIN || LINE_PRESETS.some((p) => p.slug === id);

export interface FormatInfo {
  slug: string;
  title: string;
  kind: 'builtin' | 'preset' | 'custom';
  extensions: string[];
  config?: unknown;
  owner?: string | null;
}

/** Resolve built-ins, presets and then user-defined formats. */
export async function resolveFormat(id: string): Promise<Format | null> {
  if (BUILTIN[id]) return BUILTIN[id].format;
  const preset = LINE_PRESETS.find((p) => p.slug === id);
  if (preset) return makeLinesFormat(id, preset.config);
  const [row] = await db()<{ config: unknown }[]>`select config from custom_formats where slug = ${id}`;
  return row ? makeLinesFormat(id, row.config) : null;
}

export async function getFormat(id: string): Promise<Format> {
  const f = await resolveFormat(id);
  if (!f) throw new Error(`Unknown format "${id}"`);
  return f;
}

export async function listFormats(): Promise<FormatInfo[]> {
  const custom = await db()<{ slug: string; title: string; config: { extensions: string[] }; owner: string | null }[]>`
    select f.slug, f.title, f.config, u.login as owner from custom_formats f left join users u on u.id = f.created_by order by f.title`;
  return [
    ...Object.entries(BUILTIN).map(([slug, b]) => ({ slug, title: b.title, kind: 'builtin' as const, extensions: b.extensions })),
    ...LINE_PRESETS.map((p) => ({ slug: p.slug, title: p.title, kind: 'preset' as const, extensions: p.config.extensions, config: p.config })),
    ...custom.map((c) => ({ slug: c.slug, title: c.title, kind: 'custom' as const, extensions: c.config.extensions, config: c.config, owner: c.owner })),
  ];
}

// Extension mappings

/** Copy files unchanged. */
export const PASSTHROUGH = '-';

/** Return a lowercase extension with its leading dot. */
export function extOf(path: string): string {
  const base = path.split('/').pop() ?? '';
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i).toLowerCase() : '';
}

/** Resolve the extension before the wildcard. */
export function mappedFormat(map: Record<string, string> | null | undefined, path: string): string | undefined {
  return map?.[extOf(path)] ?? map?.['*'];
}

/** List formats that declare this extension, starting with built-ins. */
export async function formatsForExtension(ext: string): Promise<string[]> {
  if (!ext) return [];
  return (await listFormats()).filter((f) => f.extensions.some((e) => e.toLowerCase() === ext)).map((f) => f.slug);
}

const canonical = (path: string, s: string) => {
  if (extOf(path) === '.json') {
    try {
      return JSON.stringify(JSON.parse(s.replace(/^﻿/, '')));
    } catch {
      return s;
    }
  }
  return s.replace(/\r\n/g, '\n').trim();
};

/** Keys must be lowercase dotted extensions or *. */
export const isMapKey = (k: string) => k === '*' || /^\.[a-z0-9][a-z0-9_-]*(\.[a-z0-9_-]+)*$/.test(k);

/**
 * Infer a new extension's format from sample files.
 * Try parsers registered for this extension.
 * Prefer a parser that finds strings and round-trips the sample.
 * This lets nested JSON use the nested parser.
 * Return null when no candidate finds translatable strings.
 */
export async function suggestFormat(ext: string, samples: { path: string; text: string }[], preferred?: string | null): Promise<string | null> {
  const candidates = await formatsForExtension(ext);
  if (!candidates.length) return null;
  if (!samples.length) return preferred && candidates.includes(preferred) ? preferred : candidates[0];
  const order = preferred && candidates.includes(preferred) ? [preferred, ...candidates.filter((c) => c !== preferred)] : candidates;
  let best: string | null = null;
  let bestStrings = 0;
  for (const slug of order) {
    const f = await resolveFormat(slug);
    if (!f) continue;
    let strings = 0;
    let roundTrip = true;
    for (const { path, text } of samples.slice(0, 20)) {
      try {
        const found = f.parse(path, text);
        strings += found.length;
        const rt = f.serialize(path, found.map((s) => ({ key: s.key, source: s.source, text: s.source })), text);
        if (canonical(path, rt) !== canonical(path, text)) roundTrip = false;
      } catch {
        roundTrip = false; // Try the next parser.
      }
    }
    if (strings && roundTrip) return slug;
    if (strings > bestStrings) [best, bestStrings] = [slug, strings];
  }
  return best;
}

/** Check the extension and wildcard before the game default. */
export function fileFormat(game: { format?: string | null; format_map?: Record<string, string> | null }, path: string): string | undefined {
  return mappedFormat(game.format_map ?? undefined, path) ?? (game.format || undefined);
}
