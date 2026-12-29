import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatProxyStreamSession } from '../../src/server/transformers/openai/chat/proxyStream.js';
import { normalizeUpstreamFinalResponse, serializeFinalResponse } from '../../src/server/transformers/shared/normalized.js';
import { convertOpenAiBodyToResponsesBody, convertResponsesBodyToOpenAiBody } from '../../src/server/transformers/openai/responses/conversion.js';
import { pullSseEventsWithDone } from '../../src/server/transformers/shared/streamEvents.js';
import { geminiGenerateContentTransformer as gemini } from '../../src/server/transformers/gemini/generate-content/index.js';
import { mergeProxyUsage, parseProxyUsage } from '../../src/server/services/proxyUsageParser.js';

const model = 'demo';
const tool = (id: string, args: string) => ({ type: 'function', id, function: { name: 'lookup', arguments: args } });
const delta = (content: unknown, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta: content, finish_reason }] });

async function asMessages(path: string, frames: unknown[]) {
  const lines: string[] = [];
  let usage = parseProxyUsage(null);
  const session = createChatProxyStreamSession({
    downstreamFormat: 'claude', modelName: model, successfulUpstreamPath: path,
    onParsedPayload: (payload) => { usage = mergeProxyUsage(usage, parseProxyUsage(payload)); },
    getStreamUsage: () => usage,
    writeRaw: (line) => lines.push(line), writeLines: (batch) => lines.push(...batch),
  });
  const reader = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        const encoded = new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\r\n\r\n');
        controller.enqueue(encoded.slice(0, -3));
        controller.enqueue(encoded.slice(-3));
      }
      controller.close();
    },
  }).getReader();
  const result = await session.run(reader, { end() {} });
  assert.equal(result.status, 'completed', result.errorMessage ?? undefined);
  const events = pullSseEventsWithDone(lines.join('')).events.map(({ data }) => JSON.parse(data));
  const starts = events.filter((event) => event.type === 'content_block_start');
  const blocks = starts.map(({ index, content_block }) => ({
    id: content_block.id ?? 'text',
    data: events.filter((event) => event.index === index && event.type === 'content_block_delta')
      .map(({ delta }) => delta.partial_json ?? delta.text).join(''),
  }));
  return { blocks, usage };
}

test('parallel Chat tool fragments produce two Messages blocks in declaration order with trailing usage', async () => {
  const { blocks, usage } = await asMessages('/v1/chat/completions', [
    delta({ content: 'before ' }),
    delta({ tool_calls: [{ ...tool('first', ''), index: 0 }, { ...tool('second', ''), index: 1 }] }),
    delta({ tool_calls: [{ index: 1, function: { arguments: '{"i":2}' } }, { index: 0, function: { arguments: '{"i":' } }] }),
    delta({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, 'tool_calls'),
    { choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
  ]);
  assert.deepEqual(blocks, [{ id: 'text', data: 'before ' }, { id: 'first', data: '{"i":1}' }, { id: 'second', data: '{"i":2}' }]);
  assert.equal(usage.totalTokens, 25);
});

test('Responses argument snapshots only fill missing bytes and preserve the call ID', async () => {
  const item = { id: 'fc_local', type: 'function_call', call_id: 'call_public', name: 'lookup', arguments: '{"q":1}' };
  const ref = { output_index: 0, item_id: item.id };
  const { blocks } = await asMessages('/v1/responses', [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.function_call_arguments.delta', ...ref, delta: '{"q":' },
    { type: 'response.function_call_arguments.done', ...ref, arguments: item.arguments },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { status: 'completed', output: [item] } },
  ]);
  assert.deepEqual(blocks, [{ id: item.call_id, data: item.arguments }]);
});

test('multi-turn tool calls, outputs and whitespace survive Chat and Responses conversion', () => {
  const messages = [
    { role: 'user', content: '  input  ' },
    { role: 'assistant', content: '', tool_calls: [tool('a', '{"k":1}'), tool('b', '{"k":2}')] },
    { role: 'tool', tool_call_id: 'b', content: 'second' },
    { role: 'tool', tool_call_id: 'a', content: 'first' },
    { role: 'user', content: 'next' },
  ];
  const body = convertOpenAiBodyToResponsesBody({ messages }, model, false);
  const result = convertResponsesBodyToOpenAiBody(body, model, false).messages as typeof messages;
  assert.deepEqual(result[0].content, [{ type: 'text', text: '  input  ' }]);
  assert.deepEqual(result.flatMap((m) => m.tool_calls ?? []), messages[1].tool_calls);
  assert.deepEqual(result.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['b', 'a']);
  assert.deepEqual(result.at(-1)?.content, [{ type: 'text', text: 'next' }]);
});

test('Responses preserves interleaved text and tool order, refusal is visible without leaking reasoning', () => {
  const text = (value: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] });
  const normalized = normalizeUpstreamFinalResponse({ object: 'response', output: [text('a'),
    { type: 'function_call', call_id: 'call', name: 'lookup', arguments: '{"n":1}' }, text('b')] }, model);
  const result = serializeFinalResponse('claude', normalized, { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  assert.deepEqual((result.content as Record<string, unknown>[]).map((part) => part.text ?? part.id), ['a', 'call', 'b']);
  const refused = normalizeUpstreamFinalResponse({ object: 'response', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'declined' }] },
  ] }, model);
  assert.equal(refused.refusal, 'declined');
  assert.equal(refused.reasoningContent, '');
});

test('images, output schema and countTokens model mapping survive conversion', () => {
  const schema = { type: 'object', properties: { name: { type: 'string' } } };
  const input = { contents: [{ role: 'user', parts: [{ text: 'image' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }] }],
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema } };
  const body = gemini.compatibility.buildOpenAiBodyFromGeminiRequest({ body: input, modelName: model, stream: false });
  assert.match(JSON.stringify(body.messages), /data:image\/png;base64,YWJj/);
  assert.deepEqual(body.response_format.json_schema.schema, schema);
  const mapped = gemini.inbound.normalizeCountTokensRequest({ generateContentRequest: { ...input, model: 'models/other' } }, model, false);
  assert.equal(mapped.generateContentRequest.model, 'models/demo');
  assert.ok(gemini.inbound.validateOutputFormat({ generationConfig: { responseSchema: 'bad' } }, true));
});

test('SSE accepts CR, LF and split CRLF without dropping or duplicating data', () => {
  for (const ending of ['\r', '\n', '\r\n']) {
    const frame = ['event: demo', 'data: a', 'data: b', '', ''].join(ending);
    for (let i = 0; i <= frame.length; i++) {
      const first = pullSseEventsWithDone(frame.slice(0, i));
      const last = pullSseEventsWithDone(first.rest + frame.slice(i) + 'data: [DONE]', true);
      assert.deepEqual([...first.events, ...last.events], [{ event: 'demo', data: 'a\nb' }, { event: '', data: '[DONE]' }]);
    }
  }
});
