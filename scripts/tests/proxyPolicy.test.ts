import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import Fastify from 'fastify';
import { Response } from 'undici';
import { registerProxyRequestDecompression } from '../../src/server/proxy-core/requestDecompression.js';

process.env.DB_TYPE = 'sqlite';
process.env.DB_URL = ':memory:';
const { config } = await import('../../src/server/config.js');
const { closeDbConnections } = await import('../../src/server/db/index.js');
const { executeEndpointFlow } = await import('../../src/server/proxy-core/orchestration/endpointFlow.js');
const { shouldRetryProxyRequest } = await import('../../src/server/services/proxyRetryPolicy.js');
const { proxyChannelCoordinator: coordinator } = await import('../../src/server/services/proxyChannelCoordinator.js');
const { selectProxyChannelForAttempt } = await import('../../src/server/proxy-core/channelSelection.js');
const { tokenRouter } = await import('../../src/server/services/tokenRouter.js');
const { EMPTY_DOWNSTREAM_ROUTING_POLICY } = await import('../../src/server/services/downstreamPolicyTypes.js');

after(closeDbConnections);

test('endpoint fallback keeps the primary failure unless the next failure is informative', async () => {
  const attempt = (second: string, status = 404) => executeEndpointFlow({
    siteUrl: 'http://localhost', endpointCandidates: ['responses', 'chat'],
    buildRequest: (endpoint) => ({ endpoint, headers: {}, path: '/v1/' + endpoint, body: {} }),
    dispatchRequest: async ({ endpoint }) => endpoint === 'responses'
      ? new Response('quota exceeded', { status: 429 }) : new Response(second, { status }),
    shouldDowngrade: () => true,
  });
  for (const result of [await attempt('no route'), await attempt('unsupported endpoint', 400)]) {
    assert.equal(result.ok, false);
    assert.equal(result.status, 429);
    assert.equal(result.rawErrText, 'quota exceeded');
    assert.match(result.errText, /\/v1\/responses/);
    assert.equal(shouldRetryProxyRequest(result.status, result.rawErrText), true);
  }
  const unsupported = await attempt('model org/demo not found');
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.status, 404);
  assert.equal(shouldRetryProxyRequest(404, unsupported.rawErrText), true);
  assert.equal(shouldRetryProxyRequest(400, 'invalid request body'), false);
  assert.equal(shouldRetryProxyRequest(404, 'endpoint not found'), true);
});

test('API key stickiness is opt-in, isolated and bypassed on failover without a session queue', async (t) => {
  config.proxyStickySessionEnabled = true;
  config.proxyApiKeyStickyEnabled = false;
  const input = { requestedModel: 'm', downstreamPath: '/v1/responses', sessionId: 's', downstreamApiKeyId: 1 };
  const key = coordinator.buildStickySessionKey(input);
  const api = JSON.stringify({ credentialMode: 'apikey' });
  coordinator.bindStickyChannel(key, 31, api);
  assert.equal(coordinator.getStickyChannelId(key), null);
  config.proxyApiKeyStickyEnabled = true;
  coordinator.bindStickyChannel(key, 31, api);
  assert.equal(coordinator.getStickyChannelId(key), 31);
  assert.equal(coordinator.getStickyChannelId(coordinator.buildStickySessionKey({ ...input, downstreamApiKeyId: 2 })), null);
  assert.equal(coordinator.buildStickySessionKey({ ...input, sessionId: '' }), null);
  assert.equal(coordinator.getChannelLoadSnapshot({ channelId: 31, accountExtraConfig: api }).concurrencyLimit, 0);
  const policy = EMPTY_DOWNSTREAM_ROUTING_POLICY;
  t.mock.method(tokenRouter, 'selectPreferredChannel', async (_model, id, sentPolicy) => {
    assert.equal(sentPolicy, policy);
    return { channel: { id } };
  });
  t.mock.method(tokenRouter, 'selectNextChannel', async (_model, excluded) => {
    assert.deepEqual(excluded, [31]);
    return { channel: { id: 32 } };
  });
  const request = { requestedModel: 'm', downstreamPolicy: policy, stickySessionKey: key };
  const selected = await selectProxyChannelForAttempt({ ...request, retryCount: 0, excludeChannelIds: [] });
  assert.equal(selected?.channel.id, 31);
  const fallback = await selectProxyChannelForAttempt({ ...request, retryCount: 1, excludeChannelIds: [31] });
  assert.equal(fallback?.channel.id, 32);
  coordinator.bindStickyChannel(key, 32, api);
  coordinator.clearStickyChannel(key, 31);
  assert.equal(coordinator.getStickyChannelId(key), 32);
  assert.equal(coordinator.getStickyChannelId(key, Date.now() + config.proxyStickySessionTtlMs + 1), null);
});

test('compressed JSON is decoded after auth with a separate limit at every layer', async (t) => {
  const app = Fastify({ bodyLimit: 256 });
  t.after(() => app.close());
  app.addHook('onRequest', async (request, reply) => {
    if (!request.headers.authorization) return reply.code(401).send();
  });
  registerProxyRequestDecompression(app);
  app.post('/v1/responses', async (request) => ({ body: request.body, encoding: request.headers['content-encoding'] }));
  const post = (encoding: string, payload: Buffer, auth = 'test') => app.inject({
    url: '/v1/responses', method: 'POST', payload,
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: auth, 'content-encoding': encoding },
  });
  const data = { model: 'demo', input: '你好' };
  const json = Buffer.from(JSON.stringify(data));
  for (const [encoding, payload] of [
    ['gzip', gzipSync(json)], ['deflate', deflateSync(json)], ['br', brotliCompressSync(json)],
    ['zstd', zstdCompressSync(json)], ['gzip, br', brotliCompressSync(gzipSync(json))],
  ] as const) {
    const response = await post(encoding, payload);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { body: data });
  }
  assert.equal((await post('gzip', json, '')).statusCode, 401);
  assert.equal((await post('gzip', json)).statusCode, 400);
  assert.equal((await post('unsupported', json)).statusCode, 415);
  assert.equal((await post('gzip', gzipSync(JSON.stringify('a'.repeat(1024))))).statusCode, 413);
  assert.equal((await post('gzip, gzip', gzipSync(Buffer.alloc(512)))).statusCode, 413);
  assert.equal((await post('gzip,gzip,gzip,gzip,gzip', json)).statusCode, 413);
});
