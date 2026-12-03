import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { TOOLS } from './tools.js';
import { MODELS, isValidModel, providerOf, historyProvider, userMessage, runAgent } from './agent.js';

const PORT = process.env.PORT ?? 3001;

const db = new DatabaseSync(process.env.DB_PATH ?? 'agents.db');
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    system_prompt TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL,
    tools TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    messages TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const getAgent = (id) => {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  return row && { ...row, tools: JSON.parse(row.tools) };
};
const getConversation = (id) => {
  const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  return row && { ...row, messages: JSON.parse(row.messages) };
};

// Lỗi của Gemini SDK là JSON lồng nhau nhiều lớp: bóc ra câu báo lỗi chính cho dễ đọc.
function readableError(err) {
  let msg = err.message;
  for (let i = 0; i < 3; i++) {
    try {
      msg = JSON.parse(msg).error?.message ?? msg;
    } catch {
      break;
    }
  }
  return msg;
}

const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });
const notFound = (msg) => Object.assign(new Error(msg), { status: 404 });

function parseAgent(body) {
  const { name, system_prompt = '', model, tools = [] } = body ?? {};
  if (typeof name !== 'string' || !name.trim()) throw badRequest('Thiếu tên agent');
  if (typeof system_prompt !== 'string') throw badRequest('system_prompt phải là chuỗi');
  if (!isValidModel(model)) throw badRequest('Model không hợp lệ (gemini-... hoặc một model Claude trong danh sách)');
  if (!Array.isArray(tools) || tools.some((t) => !TOOLS[t])) throw badRequest('Tool không hợp lệ');
  return [name.trim(), system_prompt, model, JSON.stringify([...new Set(tools)])];
}

// Key đọc từ .env: GEMINI_API_KEY, ANTHROPIC_API_KEY. Client tạo lúc dùng lần đầu, thiếu key thì báo lỗi khi chat.
let claude, gemini;
const clients = {
  get claude() { return (claude ??= new Anthropic()); },
  get gemini() { return (gemini ??= new GoogleGenAI({})); },
};
const app = express();
app.use(express.json());

app.get('/api/options', (req, res) => {
  res.json({
    models: MODELS,
    tools: Object.values(TOOLS).map(({ def }) => ({ name: def.name, description: def.description })),
  });
});

// ---- Agents ----
app.get('/api/agents', (req, res) => {
  res.json(db.prepare('SELECT id FROM agents ORDER BY id DESC').all().map((r) => getAgent(r.id)));
});

app.post('/api/agents', (req, res) => {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO agents (name, system_prompt, model, tools) VALUES (?, ?, ?, ?)')
    .run(...parseAgent(req.body));
  res.status(201).json(getAgent(lastInsertRowid));
});

app.put('/api/agents/:id', (req, res) => {
  const { changes } = db
    .prepare('UPDATE agents SET name = ?, system_prompt = ?, model = ?, tools = ? WHERE id = ?')
    .run(...parseAgent(req.body), req.params.id);
  if (!changes) throw notFound('Không tìm thấy agent');
  res.json(getAgent(req.params.id));
});

app.delete('/api/agents/:id', (req, res) => {
  const { changes } = db.prepare('DELETE FROM agents WHERE id = ?').run(req.params.id);
  res.status(changes ? 204 : 404).end();
});

// ---- Conversations ----
app.get('/api/agents/:id/conversations', (req, res) => {
  res.json(
    db.prepare('SELECT id, title, updated_at FROM conversations WHERE agent_id = ? ORDER BY updated_at DESC, id DESC')
      .all(req.params.id),
  );
});

app.get('/api/conversations/:id', (req, res) => {
  const conv = getConversation(req.params.id);
  if (!conv) throw notFound('Không tìm thấy cuộc chat');
  res.json(conv);
});

app.delete('/api/conversations/:id', (req, res) => {
  const { changes } = db.prepare('DELETE FROM conversations WHERE id = ?').run(req.params.id);
  res.status(changes ? 204 : 404).end();
});

// ---- Chat (stream từng dòng JSON: conversation, text, tool_use, tool_result, done, error) ----
app.post('/api/agents/:id/chat', async (req, res) => {
  const agent = getAgent(req.params.id);
  if (!agent) throw notFound('Không tìm thấy agent');
  const { conversation_id, message } = req.body ?? {};
  if (typeof message !== 'string' || !message.trim()) throw badRequest('Tin nhắn trống');

  let conv;
  if (conversation_id) {
    conv = getConversation(conversation_id);
    if (!conv || conv.agent_id !== agent.id) throw notFound('Không tìm thấy cuộc chat');
  } else {
    const { lastInsertRowid } = db
      .prepare('INSERT INTO conversations (agent_id, title) VALUES (?, ?)')
      .run(agent.id, message.trim().slice(0, 60));
    conv = getConversation(lastInsertRowid);
  }

  const messages = conv.messages;
  const provider = historyProvider(messages);
  if (provider && provider !== providerOf(agent.model)) {
    throw badRequest('Cuộc chat này tạo bằng AI khác với model hiện tại của agent, hãy bấm "Chat mới"');
  }
  const save = () =>
    db.prepare('UPDATE conversations SET messages = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(messages), conv.id);
  messages.push(userMessage(agent.model, message.trim()));
  save();

  res.setHeader('Content-Type', 'application/x-ndjson');
  const send = (event) => res.writable && res.write(`${JSON.stringify(event)}\n`);
  const abort = new AbortController();
  res.on('close', () => abort.abort()); // người dùng bấm Dừng / đóng tab -> ngừng gọi Claude

  send({ type: 'conversation', id: conv.id });
  try {
    const stop_reason = await runAgent({ clients, agent, messages, send, signal: abort.signal, onStep: save });
    send({ type: 'done', stop_reason });
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error(err);
      send({ type: 'error', error: readableError(err) });
    }
  }
  res.end();
});

// Bản build của React (npm start). Lúc dev thì Vite phục vụ giao diện.
app.use(express.static(fileURLToPath(new URL('../dist', import.meta.url))));

app.use((err, req, res, next) => {
  // Lỗi từ Claude API (sai key, hết quota...) trả 502 để phân biệt với lỗi của chính server này
  const status = err instanceof Anthropic.APIError ? 502 : err.status ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: readableError(err) });
});

app.listen(PORT, () => console.log(`Server chạy tại http://localhost:${PORT}`));
