import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { desc } from 'drizzle-orm';

const dir = mkdtempSync(join(tmpdir(), 'metapi-protocol-'));
process.env.DB_TYPE = 'sqlite';
process.env.DB_URL = join(dir, 'test.db');
await import('../../src/server/db/migrate.js');
const { db, schema, closeDbConnections } = await import('../../src/server/db/index.js');
const { config } = await import('../../src/server/config.js');
const { installProxyRequestTelemetry } = await import('../../src/server/proxy-core/requestTelemetry.js');
const { parseProxyLogMessageMeta } = await import('../../src/server/services/proxyLogMessage.js');
const { tokenRouter } = await import('../../src/server/services/tokenRouter.js');
const { chatProxyRoute, claudeMessagesProxyRoute } = await import('../../src/server/routes/proxy/chat.js');
const { responsesProxyRoute } = await import('../../src/server/routes/proxy/responses.js');
const { geminiProxyRoute } = await import('../../src/server/routes/proxy/gemini.js');

const usage = { input_tokens: 105, output_tokens: 30, total_tokens: 135 };
const chat = { messages: [{ role: 'user', content: 'hello' }] };
const protocols = [
  {
    name: 'chat', path: '/v1/chat/completions', platform: 'openai', body: chat,
    start: [{ choices: [{ index: 0, delta: { content: 'hello' } }] }],
    end: [{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 105, completion_tokens: 30, total_tokens: 135 } }, '[DONE]'],
    marker: /"finish_reason":"stop"/,
  },
  {
    name: 'responses', path: '/v1/responses', platform: 'openai', body: { input: 'hello' },
    start: [{ type: 'response.created', response: { id: 'resp_loop', status: 'in_progress' } },
      { type: 'response.output_text.delta', delta: 'hello', output_index: 0, content_index: 0 }],
    end: [{ type: 'response.completed', response: { id: 'resp_loop', status: 'completed', usage,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }] } }],
    marker: /event: response\.completed/,
  },
  {
    name: 'messages', path: '/v1/messages', platform: 'claude', body: { ...chat, max_tokens: 128 },
    start: [{ type: 'message_start', message: { id: 'msg_loop', role: 'assistant', usage: { input_tokens: 105 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }],
    end: [{ type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
      { type: 'message_stop' }],
    marker: /message_stop/,
  },
  {
    name: 'gemini', path: '/v1beta/models/alias:streamGenerateContent?alt=sse', platform: 'gemini',
    body: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
    start: [{ candidates: [{ content: { parts: [{ text: 'hello' }] } }], usageMetadata: { promptTokenCount: 100 } }],
    end: [{ candidates: [{ finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 20 } },
      { usageMetadata: { thoughtsTokenCount: 10, toolUsePromptTokenCount: 5, cachedContentTokenCount: 40, totalTokenCount: 135 } }],
    marker: /"finishReason":"STOP"/,
  },
];

let protocol = protocols[0];
let mode = 'success';
let closed = false;
const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
const upstream = createServer(async (req, res) => {
  if (req.url === '/api/pricing') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ model_name: 'mapped', model_ratio: 1, completion_ratio: 2, cache_ratio: 0.25 }] }));
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push({ path: req.url!, body: JSON.parse(body) });
  if (mode === 'gemini-json') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, toolUsePromptTokenCount: 5, candidatesTokenCount: 20,
        thoughtsTokenCount: 10, cachedContentTokenCount: 40, totalTokenCount: 135 },
      extension: { opaque: 'preserve' },
    }));
    return;
  }
  if (mode === 'before-first-byte') {
    res.once('close', () => { closed = true; });
    return;
  }
  if (mode === 'exhausted') {
    const primary = requests.length === 1;
    res.writeHead(primary ? 503 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: primary ? 'capacity exhausted' : 'unsupported endpoint' } }));
    return;
  }
  if (mode === 'fallback' && req.url === '/v1/chat/completions') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'unsupported endpoint' } }));
    return;
  }
  res.setHeader('Content-Type', 'text/event-stream');
  const frame = (payload: unknown) => 'data: ' + (typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\r\n\r\n';
  res.write(protocol.start.map(frame).join(''));
  if (mode === 'cancel') {
    res.once('close', () => { closed = true; });
    return;
  }
  if (mode === 'error') res.write(frame({ type: 'error', error: { message: 'upstream interrupted' } }));
  res.end(mode === 'success' || mode === 'fallback' ? protocol.end.map(frame).join('') : '');
});
const app = Fastify({ forceCloseConnections: true });
let baseUrl = '';
let failures = 0;

before(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  Object.assign(config, {
    webhookEnabled: false, barkEnabled: false, serverChanEnabled: false, telegramEnabled: false,
    smtpEnabled: false, proxyMaxChannelAttempts: 2,
  });
  config.proxyPreferSameProtocol = true;
  config.payloadRules.override = [
    { models: [{ name: 'mapped', protocol: 'openai' }, { name: 'mapped', protocol: 'claude' }], params: { temperature: 0.25 } },
    { models: [{ name: 'mapped', protocol: 'gemini' }], params: { 'generationConfig.temperature': 0.25 } },
  ];
  Object.assign(tokenRouter, {
    selectChannel: async () => ({
      channel: { id: 1, routeId: 1 }, site: {
        id: 1, platform: protocol.platform, url: mode === 'native' ? 'https://gemini.test' : url, name: 'fake',
      },
      account: { id: 1, siteId: 1, apiToken: 'fixture', accessToken: '' },
      tokenValue: 'fixture', actualModel: 'mapped',
    }),
    selectNextChannel: async () => {
      if (mode === 'exhausted') return null;
      throw new Error('Unexpected retry');
    },
    recordSuccess: async () => {},
    recordFailure: async () => { failures++; },
  });
  installProxyRequestTelemetry(app);
  for (const register of [chatProxyRoute, claudeMessagesProxyRoute, responsesProxyRoute, geminiProxyRoute]) {
    await app.register(register);
  }
  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
});

after(async () => {
  upstream.closeAllConnections();
  upstream.close();
  await app.close();
  await closeDbConnections();
  rmSync(dir, { recursive: true, force: true });
});

// 流响应可能先于结算完成，等待同一请求的日志写入。
async function waitForSettlement(waitForClose = false) {
  const readLog = () => db.select().from(schema.proxyLogs).orderBy(desc(schema.proxyLogs.id)).get();
  let log = await readLog();
  for (let i = 0; i < 100 && (!log || (waitForClose && !closed)); i++) {
    await delay(10);
    log = await readLog();
  }
  assert.ok(log, 'missing settlement');
  return log;
}

for (const entry of protocols) {
  for (const scenario of ['success', 'eof', 'error', 'cancel']) {
    test(entry.name + ' ' + scenario, { timeout: 6000 }, async () => {
      mode = scenario;
      protocol = entry;
      requests.length = 0;
      closed = false;
      failures = 0;
      await db.delete(schema.proxyLogs).run();
      const controller = new AbortController();
      const response = await fetch(baseUrl + entry.path, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...entry.body, model: 'alias', stream: true }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
      });
      if (scenario === 'cancel') {
        await response.body!.getReader().read();
        controller.abort();
      } else {
        const text = await response.text();
        assert.equal(response.status, 200, text);
        assert.match(text, /hello/);
        if (scenario === 'success') assert.match(text, entry.marker);
        else {
          assert.doesNotMatch(text, entry.marker);
          if (entry.name === 'chat') assert.match(text, /"finish_reason":"error"/);
          if (entry.name === 'responses') assert.match(text, /event: response\.failed/);
        }
      }
      const log = await waitForSettlement(scenario === 'cancel');
      assert.equal(requests.length, 1);
      assert.equal(log.status, scenario === 'success' ? 'success' : 'failed', log.errorMessage);
      if (scenario === 'success') {
        assert.deepEqual([log.promptTokens, log.completionTokens, log.totalTokens], [105, 30, 135]);
        assert.equal(log.modelActual, 'mapped');
        const meta = parseProxyLogMessageMeta(log.errorMessage);
        assert.equal(meta.upstreamProtocol, entry.name);
        assert.equal(meta.upstreamSends, 1);
        assert.equal(meta.retryReason, null);
        if (entry.name === 'gemini') {
          assert.match(requests[0].path, /models\/mapped:/);
          assert.equal(requests[0].body.generationConfig.temperature, 0.25);
          assert.equal(JSON.parse(log.billingDetails).usage.cacheReadTokens, 40);
          assert.equal(log.estimatedCost, 0.00027);
        } else {
          assert.equal(requests[0].body.model, 'mapped');
          assert.equal(requests[0].body.temperature, 0.25);
        }
      }
      if (scenario === 'cancel') {
        assert.ok(closed);
        assert.equal(failures, 0);
        assert.equal(log.httpStatus, 499);
      }
    });
  }
}

test('same-protocol preference falls back to Responses with rules, billing and dispatch evidence intact', async () => {
  mode = 'fallback';
  protocol = protocols[1];
  requests.length = 0;
  await db.delete(schema.proxyLogs).run();
  const res = await app.inject({
    method: 'POST', url: '/v1/chat/completions', payload: { ...chat, model: 'alias', stream: true },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /hello/);
  assert.deepEqual(requests.map((r) => r.path), ['/v1/chat/completions', '/v1/responses']);
  for (const { body } of requests) {
    assert.equal(body.model, 'mapped');
    assert.equal(body.temperature, 0.25);
  }
  const log = await waitForSettlement();
  const meta = parseProxyLogMessageMeta(log.errorMessage);
  assert.equal(log.status, 'success');
  assert.equal(log.totalTokens, 135);
  assert.ok(log.estimatedCost > 0);
  assert.equal(meta.upstreamProtocol, 'responses');
  assert.equal(meta.upstreamSends, 2);
  assert.equal(meta.retryReason, 'chat/404');
});

test('previous HTTP failure survives endpoint 404s and no remaining channel', async () => {
  mode = 'exhausted';
  protocol = protocols[0];
  requests.length = 0;
  const res = await app.inject({
    method: 'POST', url: '/v1/chat/completions', payload: { ...chat, model: 'alias' },
  });
  assert.ok(requests.length >= 2);
  assert.equal(res.statusCode, 503);
  assert.match(res.body, /capacity exhausted/);
  assert.doesNotMatch(res.body, /unsupported endpoint|No available channels/);
});

for (const entry of protocols) {
  test(entry.name + ' cancels before first byte without retrying or penalizing the channel', { timeout: 4000 }, async () => {
    mode = 'before-first-byte';
    protocol = entry;
    failures = 0;
    requests.length = 0;
    closed = false;
    const controller = new AbortController();
    const response = fetch(baseUrl + entry.path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...entry.body, model: 'alias', stream: true }),
      signal: controller.signal,
    });
    for (let i = 0; i < 100 && !requests.length; i++) await delay(10);
    controller.abort();
    await assert.rejects(response, { name: 'AbortError' });
    for (let i = 0; i < 100 && !closed; i++) await delay(10);
    assert.ok(closed);
    assert.equal(requests.length, 1);
    assert.equal(failures, 0);
  });
}

test('native Gemini JSON keeps response extensions while using the mapped model and configured prices', async () => {
  mode = 'gemini-json';
  protocol = protocols[3];
  requests.length = 0;
  await db.delete(schema.proxyLogs).run();
  const res = await app.inject({
    method: 'POST', url: '/v1beta/models/alias:generateContent',
    payload: { ...protocol.body, model: 'models/alias', generationConfig: { temperature: 1 } },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().extension, { opaque: 'preserve' });
  assert.equal(requests[0].body.model, 'models/mapped');
  assert.equal(requests[0].body.generationConfig.temperature, 0.25);
  const log = await waitForSettlement();
  assert.deepEqual([log.promptTokens, log.completionTokens, log.totalTokens], [105, 30, 135]);
  assert.equal(log.estimatedCost, 0.00027);
});

for (const [from, to] of [[3, 0], [3, 1], [3, 2], [2, 3], [0, 3]]) {
  test(protocols[from].name + ' stream to ' + protocols[to].name + ' retains terminal usage', async (t) => {
    mode = 'success';
    protocol = protocols[from];
    const downstream = protocols[to];
    requests.length = 0;
    await db.delete(schema.proxyLogs).run();
    // Gemini 的普通对话使用 OpenAI 兼容端点。带工具历史时才会选择原生 HTTPS 端点。
    let body: Record<string, unknown> = downstream.body;
    if (from === 3) {
      mode = 'native';
      const previous = getGlobalDispatcher();
      const mock = new MockAgent();
      mock.disableNetConnect();
      setGlobalDispatcher(mock);
      t.after(async () => { setGlobalDispatcher(previous); await mock.close(); });
      const pool = mock.get('https://gemini.test');
      const path = '/v1beta/models/mapped:streamGenerateContent?alt=sse';
      const sse = [...protocol.start, ...protocol.end].map((item) => 'data: ' + JSON.stringify(item) + '\n\n').join('');
      pool.intercept({ method: 'POST', path }).reply(200, (opts) => {
        requests.push({ path, body: JSON.parse(String(opts.body)) });
        return sse;
      }, { headers: { 'content-type': 'text/event-stream' } });
      const call = { name: 'lookup', arguments: '{}' };
      body = to === 0 ? { messages: [...chat.messages,
        { role: 'assistant', tool_calls: [{ id: 'call_a', type: 'function', function: call }] },
        { role: 'tool', tool_call_id: 'call_a', content: 'result' }] }
        : to === 1 ? { input: [
          { type: 'function_call', call_id: 'call_a', ...call },
          { type: 'function_call_output', call_id: 'call_a', output: 'result' }] }
        : { max_tokens: 128, messages: [...chat.messages,
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_a', name: 'lookup', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'result' }] }] };
    }
    const res = await app.inject({
      method: 'POST', url: downstream.path, payload: { ...body, model: 'alias', stream: true },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.body, /hello/);
    assert.match(res.body, downstream.marker);
    const log = await waitForSettlement();
    assert.equal(log.status, 'success', log.errorMessage);
    assert.deepEqual([log.promptTokens, log.completionTokens, log.totalTokens], [105, 30, 135]);
    assert.equal(requests.length, 1);
  });
}
