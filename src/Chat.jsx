import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { api, readLines } from './api.js';

export default function Chat({ agent }) {
  const [convs, setConvs] = useState([]);
  const [conv, setConv] = useState(null); // cuộc chat đang mở: { id, messages }
  const [pending, setPending] = useState(null); // lượt đang stream: { user, blocks }
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const abortRef = useRef(null);
  const endRef = useRef(null);

  const loadConvs = () => api(`/agents/${agent.id}/conversations`).then(setConvs);
  const open = (id) => api(`/conversations/${id}`).then(setConv);
  const guard = (promise) => promise.catch((e) => setError(e.message));

  useEffect(() => void guard(loadConvs()), []);
  useEffect(() => endRef.current?.scrollIntoView({ block: 'end' }), [conv, pending]);

  async function send(e) {
    e?.preventDefault();
    const text = input.trim();
    if (!text || pending) return;
    setInput('');
    setError('');
    setPending({ user: text, blocks: [] });
    const controller = new AbortController();
    abortRef.current = controller;
    let convId = conv?.id;

    try {
      const res = await fetch(`/api/agents/${agent.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: convId, message: text }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error((await res.json()).error ?? res.statusText);
      for await (const event of readLines(res.body)) {
        if (event.type === 'conversation') convId = event.id;
        else if (event.type === 'error') setError(event.error);
        else if (event.type === 'done') {
          if (event.stop_reason !== 'end_turn') setError(`Agent dừng với lý do: ${event.stop_reason}`);
        } else setPending((p) => ({ ...p, blocks: addBlock(p.blocks, event) }));
      }
    } catch (err) {
      if (err.name !== 'AbortError') setError(err.message);
    }

    abortRef.current = null;
    if (convId) await guard(Promise.all([open(convId), loadConvs()])); // lấy lịch sử đã lưu trên server
    setPending(null);
  }

  async function removeConv(id) {
    if (!confirm('Xóa cuộc chat này?')) return;
    await guard(api(`/conversations/${id}`, { method: 'DELETE' }));
    if (conv?.id === id) setConv(null);
    guard(loadConvs());
  }

  return (
    <section className="card chat">
      <nav className="conversations">
        <button className="primary" onClick={() => setConv(null)} disabled={!!pending}>+ Chat mới</button>
        <ul>
          {convs.map((c) => (
            <li key={c.id} className={c.id === conv?.id ? 'active' : ''}>
              <button className="link" onClick={() => guard(open(c.id))} disabled={!!pending} title={c.title}>
                {c.title}
              </button>
              <button className="icon" onClick={() => removeConv(c.id)} aria-label={`Xóa ${c.title}`}>×</button>
            </li>
          ))}
        </ul>
      </nav>

      <div className="thread">
        <div className="messages">
          {!conv && !pending && (
            <p className="hint">Bắt đầu cuộc chat mới với <strong>{agent.name}</strong> (dùng cấu hình đã lưu).</p>
          )}
          {conv?.messages.map((m, i) => <Blocks key={i} message={m} />)}
          {pending && (
            <>
              <Blocks message={{ role: 'user', content: pending.user }} />
              <Blocks message={{ role: 'assistant', content: pending.blocks }} />
              <div className="tool">Agent đang làm việc…</div>
            </>
          )}
          <div ref={endRef} />
        </div>

        {error && <p className="error" role="alert">{error}</p>}

        <form className="row" onSubmit={send}>
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && send(e)}
            placeholder="Nhập tin nhắn… (Enter để gửi, Shift+Enter xuống dòng)"
            aria-label="Tin nhắn"
          />
          {pending
            ? <button type="button" onClick={() => abortRef.current?.abort()}>Dừng</button>
            : <button className="primary">Gửi</button>}
        </form>
      </div>
    </section>
  );
}

// Gộp sự kiện stream vào danh sách block để hiển thị: text nối liền, tool_use/tool_result giữ nguyên.
function addBlock(blocks, event) {
  const last = blocks.at(-1);
  if (event.type === 'text' && last?.type === 'text') {
    return [...blocks.slice(0, -1), { ...last, text: last.text + event.delta }];
  }
  return [...blocks, event.type === 'text' ? { type: 'text', text: event.delta } : event];
}

// Đổi message của Claude ({role, content}) hoặc Gemini ({role, parts}) về cùng một dạng block để hiển thị.
function normalize(m) {
  if (m.parts) {
    return {
      role: m.role === 'model' ? 'assistant' : 'user',
      blocks: m.parts.map((p) => {
        if (p.thought) return null;
        if (p.text) return { type: 'text', text: p.text };
        if (p.functionCall) return { type: 'tool_use', name: p.functionCall.name, input: p.functionCall.args };
        if (p.functionResponse) {
          const r = p.functionResponse.response;
          return { type: 'tool_result', content: r.result ?? r.error, is_error: 'error' in r };
        }
        return null;
      }),
    };
  }
  return { role: m.role, blocks: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content };
}

// Hiện các block của một message: text, lần gọi tool, kết quả tool. Bỏ qua thinking và block khác.
function Blocks({ message }) {
  const { role, blocks } = normalize(message);
  // Gemini stream trả text thành nhiều mảnh: gộp các mảnh text liền nhau thành một bong bóng
  const merged = blocks.filter(Boolean).reduce((out, b) => {
    const last = out.at(-1);
    if (b.type === 'text' && last?.type === 'text') out[out.length - 1] = { ...last, text: last.text + b.text };
    else out.push(b);
    return out;
  }, []);
  return merged.map((b, i) => {
    if (b.type === 'text') {
      return (
        <div key={i} className={`bubble ${role}`}>
          {role === 'assistant' ? <Markdown>{b.text}</Markdown> : b.text}
        </div>
      );
    }
    if (b.type === 'tool_use') {
      return <div key={i} className="tool">🔧 {b.name}({JSON.stringify(b.input)})</div>;
    }
    if (b.type === 'tool_result') {
      const text = String(b.content);
      return (
        <details key={i} className={`tool ${b.is_error ? 'err' : ''}`}>
          <summary>↳ {b.is_error ? 'Lỗi tool' : 'Kết quả'}: {text.slice(0, 80)}{text.length > 80 && '…'}</summary>
          {text}
        </details>
      );
    }
    return null;
  });
}
