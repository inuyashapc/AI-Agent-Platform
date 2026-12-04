import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from './agent.js';

// Claude giả: trả lần lượt các message định sẵn, ghi lại params mỗi lần gọi.
function fakeClient(replies) {
  const calls = [];
  const stream = (params) => {
    calls.push(structuredClone(params));
    const message = replies.shift();
    return {
      on: (event, cb) => message.content.forEach((b) => b.type === 'text' && cb(b.text)),
      finalMessage: async () => message,
    };
  };
  return { calls, beta: { messages: { stream } } };
}

const agent = { model: 'claude-opus-5-5', system_prompt: '', tools: ['calculator'] };

test('chạy tool rồi trả lời, lịch sử nối đúng thứ tự', async () => {
  const client = fakeClient([
    {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 't1', name: 'calculator', input: { expression: '6*7' } }],
    },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Bằng 42' }] },
  ]);
  const messages = [{ role: 'user', content: '6*7?' }];
  const events = [];
  let saves = 0;

  const stop = await runAgent({
    clients: { claude: client }, agent, messages, send: (e) => events.push(e), onStep: () => saves++,
  });

  assert.equal(stop, 'end_turn');
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.deepEqual(messages[2].content, [{ type: 'tool_result', tool_use_id: 't1', content: '42' }]);
  assert.deepEqual(events.map((e) => e.type), ['tool_use', 'tool_result', 'text']);
  assert.equal(saves, 2);
  assert.equal(client.calls[1].messages.length, 3); // lần gọi 2 có kèm tool_result
});

test('tool_use bị cắt ở max_tokens thì không chạy tool, không lưu lượt đó', async () => {
  const client = fakeClient([
    {
      stop_reason: 'max_tokens',
      content: [{ type: 'tool_use', id: 't1', name: 'calculator', input: { expression: '1+' } }],
    },
  ]);
  const messages = [{ role: 'user', content: 'x' }];
  const stop = await runAgent({ clients: { claude: client }, agent, messages, send: () => {}, onStep: () => {} });
  assert.equal(stop, 'max_tokens');
  assert.equal(messages.length, 1);
});

// Gemini giả: mỗi lần gọi trả một luồng chunk định sẵn.
function fakeGemini(turns) {
  const calls = [];
  const generateContentStream = async (params) => {
    calls.push(structuredClone({ ...params, config: { ...params.config, abortSignal: undefined } }));
    const chunks = turns.shift();
    return (async function* () { yield* chunks; })();
  };
  return { calls, models: { generateContentStream } };
}
const chunk = (parts, finishReason) => ({ candidates: [{ content: { role: 'model', parts }, finishReason }] });

test('Gemini: gọi tool, giữ nguyên thoughtSignature, rồi trả lời', async () => {
  const client = fakeGemini([
    [chunk([{ functionCall: { id: 'c1', name: 'calculator', args: { expression: '6*7' } }, thoughtSignature: 'sig' }], 'STOP')],
    [chunk([{ text: 'Bằng ' }]), chunk([{ text: '42' }], 'STOP')],
  ]);
  const gemAgent = { model: 'gemini-3.8-flash', system_prompt: 'ngắn gọn', tools: ['calculator'] };
  const messages = [{ role: 'user', parts: [{ text: '6*7?' }] }];
  const events = [];

  const stop = await runAgent({
    clients: { gemini: client }, agent: gemAgent, messages, send: (e) => events.push(e), onStep: () => {},
  });

  assert.equal(stop, 'end_turn');
  assert.deepEqual(messages.map((m) => m.role), ['user', 'model', 'user', 'model']);
  assert.equal(messages[1].parts[0].thoughtSignature, 'sig');
  assert.deepEqual(messages[2].parts[0].functionResponse, { id: 'c1', name: 'calculator', response: { result: '42' } });
  assert.deepEqual(events.map((e) => e.type), ['tool_use', 'tool_result', 'text', 'text']);
  assert.equal(client.calls[0].config.systemInstruction, 'ngắn gọn');
  assert.equal(client.calls[0].config.tools[0].functionDeclarations[0].parametersJsonSchema.type, 'object');
});

test('Gemini treo không trả chunk nào thì báo lỗi sau idleMs, không chờ mãi', async () => {
  // Gemini giả: chỉ dừng khi bị abort, giống request treo thật
  const generateContentStream = ({ config }) =>
    new Promise((_, reject) => config.abortSignal.addEventListener('abort', () => reject(new Error('aborted'))));
  await assert.rejects(
    runAgent({
      clients: { gemini: { models: { generateContentStream } } },
      agent: { model: 'gemini-3.8-flash', system_prompt: '', tools: [] },
      messages: [{ role: 'user', parts: [{ text: 'hi' }] }],
      send: () => {},
      onStep: () => {},
      idleMs: 50,
    }),
    /không phản hồi sau 0.05 giây/,
  );
});
