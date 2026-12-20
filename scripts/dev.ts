// Serve the API and website on one port during development.
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { root as api } from '../src/server.js';

try {
  process.loadEnvFile('.env');
} catch {
  // The .env file is optional.
}

const root = new Hono();
root.route('/', api);
root.use('/*', serveStatic({ root: './site' }));

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: root.fetch, port }, () => console.log(`http://localhost:${port}`));
