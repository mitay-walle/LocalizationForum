import { z } from 'zod';

const marker = z.string().min(1).max(64);
const prefix = z.string().max(128).optional();
export const richRules = z.array(z.union([
  z.object({
    prefix, open: marker, close: marker,
    styleName: z.string().regex(/^[\p{L}\d _-]{1,80}$/u).optional(),
    font: z.string().regex(/^(?:serif|sans-serif|monospace|system-ui|[\p{L}\d _.-]{1,80}\.(?:woff2|ttf|otf))$/u).optional(),
    outline: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
    spacing: z.number().min(-0.05).max(.3).optional(),
    color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
    size: z.number().min(0.5).max(3).optional(), bold: z.boolean().optional(), italic: z.boolean().optional(),
  }).strict(),
  z.object({ prefix, token: marker, sprite: z.string().regex(/^[\p{L}\d _.-]{1,80}\.png$/u) }).strict(),
  z.object({ prefix, token: marker, break: z.literal(true) }).strict(),
])).max(512).superRefine((rules, ctx) => {
  const keys = new Set<string>();
  rules.forEach((rule, i) => {
    const id = JSON.stringify([rule.prefix ?? '', 'token' in rule ? rule.token : rule.open]);
    if (keys.has(id)) ctx.addIssue({ code: 'custom', path: [i], message: 'Duplicate tag' });
    keys.add(id);
  });
});
