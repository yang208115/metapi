import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { after, test } from 'node:test';
import Fastify from 'fastify';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

const dir = mkdtempSync(join(tmpdir(), 'metapi-security-'));
Object.assign(process.env, {
  DB_TYPE: 'sqlite', DB_URL: join(dir, 'db.sqlite'), AUTH_TOKEN: 'demo-admin', PROXY_TOKEN: 'demo-proxy',
  TRUSTED_PROXIES: '', ADMIN_IP_ALLOWLIST: '', SYSTEM_PROXY_URL: '',
});
await import('../../src/server/db/migrate.js');
const { db, schema, closeDbConnections } = await import('../../src/server/db/index.js');
const { buildFastifyOptions, config } = await import('../../src/server/config.js');
const { authMiddleware, proxyAuthMiddleware } = await import('../../src/server/middleware/auth.js');
const { createAdminAuthHook, requiresAdminAuth } = await import('../../src/server/middleware/apiPath.js');
const { extractClientIp, isIpAllowed } = await import('../../src/server/middleware/clientIp.js');
const { rateLimitClientKey, resetRequestRateLimitStore } = await import('../../src/server/middleware/requestRateLimit.js');
const { isPublicApiRoute } = await import('../../src/server/publicApiRoute.js');
const { searchRoutes } = await import('../../src/server/routes/api/search.js');
const { buildStartupSummaryLines } = await import('../../src/server/services/startupInfo.js');
const { recordTerminalHttpError } = await import('../../src/server/services/terminalLogService.js');

after(async () => {
  await closeDbConnections();
  rmSync(dir, { recursive: true });
});

test('the matched admin route is authoritative and the application installs the guard', async (t) => {
  const entry = readFileSync(new URL('../../src/server/index.ts', import.meta.url), 'utf8');
  assert.match(entry, /addHook\('onRequest', createAdminAuthHook\(authMiddleware, isPublicApiRoute\)\)/);
  assert.equal(requiresAdminAuth('/api/settings', '/', isPublicApiRoute), true);
  assert.equal(requiresAdminAuth(undefined, '/api/status', isPublicApiRoute), true);
  assert.equal(requiresAdminAuth('/v1/models', '/v1/models', isPublicApiRoute), false);
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', createAdminAuthHook(authMiddleware, isPublicApiRoute));
  app.get('/api/status', () => ({ ok: true }));
  const url = '/api/status';
  assert.equal((await app.inject({ url })).statusCode, 401);
  const headers = { authorization: 'Bearer demo-admin' };
  assert.equal((await app.inject({ url, headers })).statusCode, 200);
});

test('only configured proxy hops supply client addresses', () => {
  const trusted = ['10.1.0.0/16'];
  assert.equal(extractClientIp('192.0.2.2', '192.0.2.3', trusted), '192.0.2.2');
  assert.equal(extractClientIp('10.1.0.1', '192.0.2.2, 10.1.0.2', trusted), '192.0.2.2');
  assert.equal(extractClientIp('10.1.0.1', '192.0.2.2', []), '10.1.0.1');
  assert.equal(isIpAllowed('::ffff:192.0.2.3', ['192.0.2.0/24']), true);
  assert.equal(isIpAllowed('2001:db8::1', ['2001:db8::/64']), true);
  assert.equal(rateLimitClientKey('2001:db8::2'), rateLimitClientKey('2001:db8::3'));
});

test('admin and proxy failure budgets are independent, successes do not consume them', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  resetRequestRateLimitStore();
  app.get('/api/status', { onRequest: authMiddleware }, () => 'ok');
  app.get('/v1/models', { onRequest: proxyAuthMiddleware }, () => 'ok');
  for (const [url, max, token] of [['/api/status', 60, 'demo-admin'], ['/v1/models', 120, 'demo-proxy']] as const) {
    const send = (value: string) => app.inject({ url, headers: { authorization: 'Bearer ' + value } });
    assert.equal((await send(token)).statusCode, 200);
    for (let index = 0; index < max; index++) assert.equal((await send('invalid')).statusCode, 403);
    const limited = await send('invalid');
    assert.equal(limited.statusCode, 429);
    assert.ok(Number(limited.headers['retry-after']) > 0);
  }
  resetRequestRateLimitStore();
});

test('startup, Fastify and terminal logs omit credentials and query strings', async (t) => {
  let output = buildStartupSummaryLines({ ...config, host: 'localhost' }).join('\n');
  const stream = new Writable({ write(chunk, _, done) { output += chunk; done(); } });
  const app = Fastify(buildFastifyOptions(config, stream));
  t.after(() => app.close());
  app.get('/v1beta/models', () => 'ok');
  const url = '/v1beta/models?key=demo-proxy';
  await app.inject({ url, headers: { authorization: 'Bearer demo-admin' } });
  t.mock.method(console, 'warn', (line) => { output += line; });
  recordTerminalHttpError({ url, method: 'GET', statusCode: 400, payload: { message: 'Error on ' + url } });
  assert.match(output, /v1beta\/models/);
  assert.doesNotMatch(output, /demo-admin|demo-proxy|\?key=/);
});

test('global search returns only the fields rendered by the search modal', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(searchRoutes);
  const site = await db.insert(schema.sites).values({
    name: 'sample', url: 'https://sample.test', platform: 'openai', customHeaders: 'private-header',
  }).returning().get();
  await db.insert(schema.accounts).values({
    siteId: site.id, username: 'sample', accessToken: 'private-token', apiToken: 'private-key',
    extraConfig: '{"credentialMode":"apikey"}',
  }).run();
  await db.insert(schema.proxyLogs).values({ modelRequested: 'sample', errorMessage: 'private-message' }).run();
  const response = await app.inject({ method: 'POST', url: '/api/search', payload: { query: 'sample' } });
  assert.equal(response.statusCode, 200);
  const { sites, accounts, proxyLogs } = response.json();
  assert.deepEqual(Object.keys(sites[0]).sort(), ['id', 'name', 'url']);
  assert.deepEqual(Object.keys(accounts[0]).sort(), ['balance', 'id', 'segment', 'site', 'status', 'username']);
  assert.deepEqual(accounts[0].site, { name: 'sample' });
  assert.equal(accounts[0].segment, 'apikey');
  assert.deepEqual(Object.keys(proxyLogs[0]).sort(), ['createdAt', 'id', 'latencyMs', 'modelRequested', 'status']);
  assert.doesNotMatch(response.body, /private-/);
});

test('Gemini discovery, native requests and tool history use header authentication', async (t) => {
  const { GeminiAdapter } = await import('../../src/server/services/platforms/gemini.js');
  const { resolveGeminiGenerateContentUrl } = await import('../../src/server/transformers/gemini/generate-content/urlResolver.js');
  const { buildUpstreamEndpointRequest } = await import('../../src/server/services/upstreamRequestBuilder.js');
  const adapter = new GeminiAdapter();
  t.mock.method(adapter, 'fetchJson', async (url, init) => {
    assert.equal(url, 'https://sample.test/v1beta/models');
    assert.equal(init.headers['x-goog-api-key'], 'provider-key');
    assert.equal(init.redirect, 'error');
    return { models: [{ name: 'models/demo' }] };
  });
  assert.deepEqual(await adapter.getModels('https://sample.test', 'provider-key'), ['demo']);
  const url = resolveGeminiGenerateContentUrl('https://sample.test?key=old', 'v1beta',
    'models/demo:streamGenerateContent', 'alt=sse&key=demo-proxy');
  assert.equal(url, 'https://sample.test/v1beta/models/demo:streamGenerateContent?alt=sse');
  const request = buildUpstreamEndpointRequest({
    endpoint: 'chat', modelName: 'demo', stream: true, tokenValue: 'provider-key',
    downstreamFormat: 'openai', sitePlatform: 'gemini', siteUrl: 'https://sample.test',
    openaiBody: { messages: [{ role: 'assistant', tool_calls: [
      { id: 'demo', type: 'function', function: { name: 'read', arguments: '{}' } },
    ] }] },
  });
  assert.equal(request.headers['x-goog-api-key'], 'provider-key');
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(request.path, '/v1beta/models/demo:streamGenerateContent?alt=sse');
});

test('legacy pricing accepts JSON and ignores non-JSON upstream pages', async (t) => {
  const { fetchNewApiJson } = await import('../../src/server/services/platforms/newApiShield.js');
  const previous = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  t.after(async () => { setGlobalDispatcher(previous); await agent.close(); });
  const api = agent.get('https://pricing.test');
  api.intercept({ path: '/pricing' }).reply(200, '<html>Unavailable</html>');
  api.intercept({ path: '/pricing' }).reply(200, { ok: true });
  const read = () => fetchNewApiJson('https://pricing.test/pricing', { headers: {} });
  assert.equal(await read(), null);
  assert.deepEqual(await read(), { ok: true });
});

test('debug traces drop query credentials and redact Gemini headers', async () => {
  const debug = await import('../../src/server/services/proxyDebugTraceStore.js');
  const path = '/v1beta/models?key=private-test';
  const { id } = await debug.createProxyDebugTrace({ downstreamPath: path });
  await debug.insertProxyDebugAttempt({
    traceId: id, attemptIndex: 0, endpoint: 'gemini-models',
    requestPath: path, targetUrl: 'https://example.test' + path,
    requestHeaders: { 'x-goog-api-key': 'private-test' },
  });
  await debug.finalizeProxyDebugTrace(id, { finalUpstreamPath: path });
  const detail = await debug.getProxyDebugTraceDetail(id);
  assert.equal(detail?.attempts[0].targetUrl, 'https://example.test/v1beta/models');
  assert.match(detail?.attempts[0].requestHeadersJson ?? '', /REDACTED/);
  assert.doesNotMatch(JSON.stringify(detail), /private-test/);
});
