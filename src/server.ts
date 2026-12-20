// Root application for REST, OAuth and MCP.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { app } from './app.js';
import { authServerMetadata, oauth, protectedResourceMetadata } from './oauth.js';

app.route('/', oauth); // Share CORS and error handling across OAuth and token routes.

export const root = new Hono();
root.use('/.well-known/*', cors({ origin: '*' }));
root.use('/api/mcp', cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type', 'Mcp-Session-Id', 'Mcp-Protocol-Version'], exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'] }));
root.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata(c)));
root.get('/.well-known/oauth-protected-resource/*', (c) => c.json(protectedResourceMetadata(c)));
root.get('/.well-known/oauth-authorization-server', (c) => c.json(authServerMetadata(c)));
root.get('/.well-known/oauth-authorization-server/*', (c) => c.json(authServerMetadata(c)));
// Defer loading the MCP SDK and Zod until a client needs them.
root.all('/api/mcp', async (c) => (await import('./mcp.js')).mcpHandler(c, app));
root.route('/', app);
