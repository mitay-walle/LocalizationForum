// Test limits and bans against an isolated PostgreSQL database.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('limits and bans', async () => {
  process.env.DATABASE_URL = url;
  Object.assign(process.env, { JWT_SECRET: 'test-secret-test-secret-test-secret', SYNC_TOKEN: 'sync', ADMIN_LOGINS: 'boss', DEV_AUTH: '1', SITE_ORIGINS: 'http://site.test' });
  const { root } = await import('../src/server.js');
  const { db, closeDb } = await import('../src/db.js');

  const call = async (method: string, path: string, token?: string, body?: unknown, extra: Record<string, string> = {}) => {
    const res = await root.request(`http://api.test/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const login = async (name: string) => {
    const r = await root.request(`http://api.test/api/auth/dev?login=${name}&return=http://site.test/`);
    return decodeURIComponent(r.headers.get('location')!.split('#token=')[1]);
  };
  const tok: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const propose = (who: string, key: string, text: string) => call('POST', `/strings/${ids[key]}/variants`, tok[who], { lang: 'ru', text });
  const setLimits = (l: { perUser?: number; perString?: number; perHour?: number }) => {
    for (const [k, v] of [['VARIANTS_PER_USER_STRING', l.perUser], ['VARIANTS_PER_STRING', l.perString], ['VARIANTS_PER_HOUR', l.perHour]] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = String(v);
  };

  beforeAll(async () => {
    const sql = db();
    await sql.unsafe('drop schema public cascade; create schema public;');
    const dir = join(import.meta.dirname, '..', 'db', 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await sql.unsafe(readFileSync(join(dir, f), 'utf8'));
    for (const n of ['boss', 'owner', 'mod', 'spammer', 'eve', 'other']) tok[n] = await login(n);
    expect((await call('POST', '/games', tok.owner, { slug: 'm', title: 'M', format: 'json', languages: ['ru'] })).status).toBe(201);
    const src = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`k${i}`, `Text ${i}`]));
    await call('POST', '/games/m/source', tok.owner, { files: [{ path: 'en.json', content: JSON.stringify(src) }] });
    expect((await call('POST', '/games/m/moderators', tok.owner, { login: 'mod', lang: 'ru' })).status).toBe(200);
    for (const s of (await call('GET', '/games/m/strings?lang=ru')).json.strings) ids[s.key] = s.id;
  });
  afterAll(async () => {
    setLimits({});
    await closeDb();
  });

  it('limits: per user per string (422), per string total (422), per hour (429); moderators exempt', async () => {
    setLimits({});
    expect((await call('GET', '/games/m/strings?lang=ru')).json.limits).toEqual({ perUserString: 3, perString: 30, perHour: 500 });

    for (const i of [1, 2, 3]) expect((await propose('spammer', 'k0', `spam ${i}`)).status).toBe(201);
    const fourth = await propose('spammer', 'k0', 'spam 4');
    expect(fourth.status).toBe(422);
    expect(fourth.json.error).toContain('limit of 3 variants');
    // Language moderators are exempt.
    for (const i of [1, 2, 3, 4]) expect((await propose('mod', 'k0', `mod ${i}`)).status).toBe(201);

    setLimits({ perString: 8 }); // Seven variants already exist for k0.
    expect((await propose('eve', 'k0', 'eve 1')).status).toBe(201);
    const full = await propose('other', 'k0', 'other 1');
    expect(full.status).toBe(422);
    expect(full.json.error).toContain('already has 8 variants');
    expect((await propose('mod', 'k0', 'mod 5')).status).toBe(201);
    expect((await propose('owner', 'k0', 'owner 1')).status).toBe(201); // Game managers also have moderation rights.

    setLimits({ perHour: 5 }); // The account has made three proposals in the last hour.
    expect((await propose('spammer', 'k1', 'spam k1 a')).status).toBe(201);
    expect((await propose('spammer', 'k1', 'spam k1 b')).status).toBe(201);
    const rate = await propose('spammer', 'k2', 'spam k2');
    expect(rate.status).toBe(429);
    expect(rate.json.error).toContain('limit reached (5 variants)');
    for (const i of [6, 7]) expect((await propose('mod', 'k2', `mod k2 ${i}`)).status).toBe(201);

    setLimits({ perUser: 0, perString: 0, perHour: 0 }); // Zero disables a limit.
    expect((await propose('spammer', 'k0', 'spam 4')).status).toBe(201);
    await db()`delete from variants where text = 'spam 4'`;
    setLimits({});
  });

  it('bans: who can ban, effect on actions, purge keeps approved texts', async () => {
    // Submit three variants for k0 and two for k1, then approve one.
    const k1 = (await call('GET', `/games/m/strings?lang=ru&q=k1`, tok.owner)).json.strings.find((s: any) => s.key === 'k1');
    const keep = k1.variants.find((v: any) => v.text === 'spam k1 a');
    expect((await call('POST', `/strings/${ids.k1}/approve`, tok.owner, { lang: 'ru', variantId: keep.id })).status).toBe(200);
    // Vote for another user’s variant.
    const k0 = (await call('GET', `/games/m/strings?lang=ru&q=k0`, tok.spammer)).json.strings.find((s: any) => s.key === 'k0');
    const modVariant = k0.variants.find((v: any) => v.text === 'mod 1');
    expect((await call('POST', `/variants/${modVariant.id}/vote`, tok.spammer)).status).toBe(200);

    const ban = { login: 'spammer', reason: 'variant spam', days: 7, purge: true };
    expect((await call('POST', '/games/m/bans', tok.eve, ban)).status).toBe(403); // No management permissions.
    expect((await call('POST', '/games/m/bans', tok.mod, ban)).status).toBe(403); // Language moderation does not confer game management rights.
    expect((await call('POST', '/games/m/bans', tok.owner, { ...ban, login: 'boss' })).status).toBe(403); // Only administrators can ban other administrators.
    expect((await call('POST', '/games/m/bans', tok.owner, { ...ban, login: 'owner' })).status).toBe(422);
    expect((await call('POST', '/games/m/bans', tok.owner, { ...ban, reason: '' })).status).toBe(400);
    expect((await call('POST', '/games/m/bans', tok.owner, { ...ban, days: -1 })).status).toBe(400);
    const r = await call('POST', '/games/m/bans', tok.owner, ban);
    expect(r.status).toBe(201);
    expect(r.json.purged).toEqual({ variants: 4, votes: 1 });
    expect(new Date(r.json.until).getTime()).toBeGreaterThan(Date.now() + 6.9 * 864e5);

    const after = (await call('GET', `/games/m/strings?lang=ru&q=k1`)).json.strings.find((s: any) => s.key === 'k1');
    expect(after.approved_text).toBe('spam k1 a');
    expect(after.variants.map((v: any) => v.text)).toEqual(['spam k1 a']);

    const list = (await call('GET', '/games/m/bans', tok.owner)).json.bans;
    expect(list).toMatchObject([{ login: 'spammer', reason: 'variant spam', by: 'owner', game: 'm' }]);
    expect((await call('GET', '/games/m/bans', tok.mod)).status).toBe(403);

    // Banned users retain read access.
    const p = await propose('spammer', 'k3', 'more spam');
    expect(p.status).toBe(403);
    expect(p.json.error).toContain('variant spam');
    expect(p.json.error).toMatch(/until \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    expect((await call('POST', `/variants/${modVariant.id}/vote`, tok.spammer)).status).toBe(403);
    expect((await call('DELETE', `/variants/${keep.id}`, tok.spammer)).status).toBe(403);
    expect((await call('GET', '/games/m/strings?lang=ru', tok.spammer)).status).toBe(200);
    expect((await call('GET', '/games/m', tok.spammer)).json.ban).toMatchObject({ game: 'm', reason: 'variant spam' });
    expect((await call('GET', '/me', tok.spammer)).json.bans).toMatchObject([{ game: 'm', reason: 'variant spam' }]);
    // Game bans do not affect other games.
    expect((await call('POST', '/games', tok.spammer, { slug: 'sp', title: 'SP', format: 'json', languages: ['ru'] })).status).toBe(201);
    expect((await call('GET', '/games/m', tok.eve)).json.ban).toBeNull();
  });

  it('bans: expiry and unban', async () => {
    await db()`update bans set until = now() - interval '1 minute' where user_id = (select id from users where login = 'spammer')`;
    expect((await call('GET', '/me', tok.spammer)).json.bans).toEqual([]);
    expect((await propose('spammer', 'k3', 'after ban')).status).toBe(201);
    expect((await call('GET', '/games/m/bans', tok.owner)).json.bans).toEqual([]);

    expect((await call('POST', '/games/m/bans', tok.owner, { login: 'other', reason: 'тест' })).status).toBe(201); // Permanent ban
    expect((await call('GET', '/games/m/bans', tok.owner)).json.bans[0].until).toBeNull();
    expect((await propose('other', 'k4', 'x')).status).toBe(403);
    expect((await call('DELETE', '/games/m/bans?login=other', tok.mod)).status).toBe(403);
    expect((await call('DELETE', '/games/m/bans?login=other', tok.owner)).json).toEqual({ ok: true, removed: 1 });
    expect((await call('DELETE', '/games/m/bans?login=other', tok.owner)).status).toBe(404);
    expect((await propose('other', 'k4', 'x')).status).toBe(201);
  });

  it('global bans: admin only, block everything incl. creating games and MCP writes; purge everywhere', async () => {
    const g = { login: 'eve', reason: 'vandalism', purge: true };
    expect((await call('POST', '/admin/bans', tok.owner, g)).status).toBe(403);
    expect((await call('GET', '/admin/bans', tok.owner)).status).toBe(403);
    // Issue an MCP token before the ban.
    const apiToken = (await call('POST', '/tokens', tok.eve, { name: 'mcp' })).json.token;

    const r = await call('POST', '/admin/bans', tok.boss, g);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ until: null, purged: { variants: 1 } }); // One variant by Eve on k0.
    expect((await call('GET', '/admin/bans', tok.boss)).json.bans).toMatchObject([{ login: 'eve', game: null, by: 'boss' }]);
    expect((await call('GET', '/me', tok.eve)).json.bans).toMatchObject([{ game: null, reason: 'vandalism' }]);

    const created = await call('POST', '/games', tok.eve, { slug: 'eve-game', title: 'E', format: 'json', languages: ['ru'] });
    expect(created.status).toBe(403);
    expect(created.json.error).toContain('from the forum');
    expect((await propose('eve', 'k5', 'x')).status).toBe(403);
    expect((await call('POST', '/formats', tok.eve, { slug: 'eve-fmt', title: 'x', config: { extensions: ['.x'], mode: 'lines' } })).status).toBe(403);
    expect((await call('GET', '/games/m', tok.eve)).json.ban).toMatchObject({ game: null });

    // MCP writes enforce the same bans as the REST API.
    const mcp = await root.request('http://api.test/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_translations', arguments: { lang: 'ru', items: [{ string_id: ids.k5, text: 'x' }] } } }),
    });
    const res = JSON.parse((await mcp.json()).result.content[0].text);
    expect(res).toMatchObject({ proposed: 0, failed: 1 });
    expect(res.results[0].error).toContain('vandalism');

    // Managers cannot revoke an administrator’s ban.
    expect((await call('DELETE', '/games/m/bans?login=eve', tok.owner)).status).toBe(404);
    expect((await call('DELETE', '/admin/bans?login=eve', tok.boss)).json).toEqual({ ok: true, removed: 1 });
    expect((await call('POST', '/games', tok.eve, { slug: 'eve-game', title: 'E', format: 'json', languages: ['ru'] })).status).toBe(201);
  });
});
