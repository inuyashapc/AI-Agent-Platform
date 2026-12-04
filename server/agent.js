import { TOOLS, runTool } from './tools.js';

// Gợi ý trong ô chọn model. Gemini được gõ tên model khác (Google đổi tên model khá thường xuyên).
export const MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
];
export const providerOf = (model) => (model.startsWith('claude-') ? 'claude' : 'gemini');
export const isValidModel = (model) =>
  typeof model === 'string' && (MODELS.includes(model) || /^gemini-[a-z0-9.-]+$/.test(model));

// Mỗi nhà cung cấp lưu lịch sử theo định dạng riêng: Claude {role, content}, Gemini {role, parts}.
export const userMessage = (model, text) =>
  providerOf(model) === 'gemini' ? { role: 'user', parts: [{ text }] } : { role: 'user', content: text };
export const historyProvider = (messages) =>
  messages.length ? (messages[0].parts ? 'gemini' : 'claude') : null;

const MAX_STEPS = 10; // chặn agent gọi tool vô hạn trong một lượt chat
const GEMINI_IDLE_MS = 60_000; // Gemini đôi khi treo không trả gì: quá lâu không có chunk mới thì hủy

// Vòng lặp agent: gọi model (stream) -> nếu model muốn dùng tool thì chạy tool, gửi kết quả
// lại -> lặp tới khi model trả lời xong. `messages` chỉ được nối thêm, không sửa phần đã có
// (cả hai API cần nguyên vẹn chữ ký thinking cũ). `send` đẩy sự kiện ra trình duyệt, `onStep` lưu DB.
// Trả về 'end_turn' khi xong bình thường, hoặc lý do dừng khác.
export function runAgent({ clients, agent, ...rest }) {
  return providerOf(agent.model) === 'gemini'
    ? runGemini({ client: clients.gemini, agent, ...rest })
    : runClaude({ client: clients.claude, agent, ...rest });
}

async function runClaude({ client, agent, messages, send, signal, onStep }) {
  // ponytail: không bật eager_input_streaming vì input tool rất ngắn; giữ strict để API tự kiểm tra schema
  const tools = agent.tools.map((name) => TOOLS[name].def);

  for (let step = 0; step < MAX_STEPS; step++) {
    const stream = client.beta.messages.stream(
      {
        model: agent.model,
        max_tokens: 64000,
        ...(agent.system_prompt && { system: agent.system_prompt }),
        ...(tools.length && { tools }),
        // Model từ chối vì bộ lọc an toàn -> server tự chạy lại bằng model dự phòng (Haiku chưa hỗ trợ)
        ...(agent.model !== 'claude-haiku-5-5' && {
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        }),
        messages,
      },
      { signal },
    );
    stream.on('text', (delta) => send({ type: 'text', delta }));
    const message = await stream.finalMessage();
    const toolUses = message.content.filter((b) => b.type === 'tool_use');

    if (message.stop_reason !== 'tool_use') {
      // tool_use bị cắt ngang (max_tokens/refusal) thì bỏ lượt đó, để lịch sử luôn gửi lại được
      if (!toolUses.length) {
        messages.push({ role: 'assistant', content: message.content });
        onStep();
      }
      return message.stop_reason;
    }

    messages.push({ role: 'assistant', content: message.content });
    for (const b of toolUses) send({ type: 'tool_use', name: b.name, input: b.input });
    const results = await Promise.all(
      toolUses.map(async (b) => ({
        type: 'tool_result',
        tool_use_id: b.id,
        ...(await runTool(b.name, b.input, agent.tools)),
      })),
    );
    for (const r of results) send({ type: 'tool_result', content: r.content, is_error: r.is_error });
    messages.push({ role: 'user', content: results }); // mọi tool_result chung một message
    onStep();
  }
  return 'max_steps';
}

async function runGemini({ client, agent, messages, send, signal, onStep, idleMs = GEMINI_IDLE_MS }) {
  const functionDeclarations = agent.tools.map((name) => {
    const { name: n, description, input_schema } = TOOLS[name].def;
    return { name: n, description, parametersJsonSchema: input_schema };
  });

  for (let step = 0; step < MAX_STEPS; step++) {
    // Hẹn giờ "im lặng": reset mỗi khi có chunk, nên câu trả lời dài vẫn stream bình thường.
    const idle = new AbortController();
    let timer;
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), idleMs);
    };

    // Giữ nguyên mọi part theo thứ tự (kể cả part rỗng mang thoughtSignature) để gửi lại đúng như nhận.
    const parts = [];
    let finishReason;
    try {
      bump();
      const stream = await client.models.generateContentStream({
        model: agent.model,
        contents: messages,
        config: {
          ...(agent.system_prompt && { systemInstruction: agent.system_prompt }),
          ...(functionDeclarations.length && { tools: [{ functionDeclarations }] }),
          abortSignal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
        },
      });
      for await (const chunk of stream) {
        bump();
        const candidate = chunk.candidates?.[0];
        if (!candidate) continue;
        finishReason = candidate.finishReason ?? finishReason;
        for (const part of candidate.content?.parts ?? []) {
          parts.push(part);
          if (part.text && !part.thought) send({ type: 'text', delta: part.text });
        }
      }
    } catch (err) {
      if (idle.signal.aborted && !signal?.aborted) {
        throw new Error(`Gemini không phản hồi sau ${idleMs / 1000} giây, hãy thử lại hoặc chọn model khác`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
    const stop = finishReason === 'STOP' ? 'end_turn' : finishReason ?? 'blocked';
    if (!calls.length) {
      if (parts.length) {
        messages.push({ role: 'model', parts });
        onStep();
      }
      return stop;
    }
    if (stop !== 'end_turn') return stop; // lời gọi tool bị cắt ngang thì bỏ lượt đó

    messages.push({ role: 'model', parts });
    for (const c of calls) send({ type: 'tool_use', name: c.name, input: c.args });
    const results = await Promise.all(calls.map((c) => runTool(c.name, c.args, agent.tools)));
    for (const r of results) send({ type: 'tool_result', content: r.content, is_error: r.is_error });
    messages.push({
      role: 'user', // mọi kết quả chung một message, đúng thứ tự các lời gọi
      parts: calls.map((c, i) => ({
        functionResponse: {
          id: c.id,
          name: c.name,
          response: results[i].is_error ? { error: results[i].content } : { result: results[i].content },
        },
      })),
    });
    onStep();
  }
  return 'max_steps';
}
