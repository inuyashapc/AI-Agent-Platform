import { useEffect, useState } from 'react';
import { api } from './api.js';
import Chat from './Chat.jsx';

const EMPTY = { name: '', system_prompt: '', model: 'gemini-3.5-flash-lite', tools: [] };

export default function App() {
  const [options, setOptions] = useState({ models: [], tools: [] });
  const [agents, setAgents] = useState([]);
  const [form, setForm] = useState(EMPTY); // có form.id = đang sửa agent đã lưu
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function run(fn) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    run(async () => {
      setOptions(await api('/options'));
      setAgents(await api('/agents'));
    });
  }, []);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const toggleTool = (name) =>
    setForm((f) => ({
      ...f,
      tools: f.tools.includes(name) ? f.tools.filter((t) => t !== name) : [...f.tools, name],
    }));

  const save = (e) => {
    e.preventDefault();
    run(async () => {
      const saved = form.id
        ? await api(`/agents/${form.id}`, { method: 'PUT', body: form })
        : await api('/agents', { method: 'POST', body: form });
      setAgents(await api('/agents'));
      setForm(saved);
      setNotice('Đã lưu');
    });
  };

  const remove = () => {
    if (!confirm(`Xóa agent "${form.name}" và toàn bộ lịch sử chat của nó?`)) return;
    run(async () => {
      await api(`/agents/${form.id}`, { method: 'DELETE' });
      setAgents(await api('/agents'));
      setForm(EMPTY);
    });
  };

  return (
    <div className="layout">
      <aside>
        <h1>AI Agents</h1>
        <button className="primary" onClick={() => setForm(EMPTY)}>+ Tạo agent</button>
        <ul>
          {agents.map((a) => (
            <li key={a.id}>
              <button className={a.id === form.id ? 'active' : ''} onClick={() => setForm(a)}>
                <strong>{a.name}</strong>
                <small>{a.model} · {a.tools.length} tool</small>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <main>
        <details className="card" open={!form.id} key={form.id ?? 'new'}>
          <summary><h2>{form.id ? `Cấu hình: ${form.name}` : 'Agent mới'}</h2></summary>
          <form onSubmit={save}>
            <label>
              Tên
              <input value={form.name} onChange={set('name')} placeholder="Tên agent, ví dụ: Trợ lý CSKH" required />
            </label>
            <label>
              System prompt
              <textarea
                rows={5}
                value={form.system_prompt}
                onChange={set('system_prompt')}
                placeholder="Bạn là trợ lý chuyên..."
              />
            </label>
            <label>
              Model
              <select value={form.model} onChange={set('model')} required>
                {/* giữ model lạ (gõ tay từ trước) của agent cũ để không bị đổi ngầm khi sửa */}
                {[...new Set([...options.models, form.model])].map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>
            <fieldset>
              <legend>Tools</legend>
              {options.tools.map((t) => (
                <label key={t.name} className="check">
                  <input
                    type="checkbox"
                    checked={form.tools.includes(t.name)}
                    onChange={() => toggleTool(t.name)}
                  />
                  <span><code>{t.name}</code> — {t.description}</span>
                </label>
              ))}
            </fieldset>
            <div className="row">
              <button className="primary" disabled={busy}>Lưu</button>
              {form.id && (
                <button type="button" className="danger" onClick={remove} disabled={busy}>Xóa agent</button>
              )}
              {notice && <span className="notice">{notice}</span>}
            </div>
          </form>
        </details>

        {error && <p className="error" role="alert">{error}</p>}

        {form.id && <Chat agent={form} key={`chat-${form.id}`} />}
      </main>
    </div>
  );
}
