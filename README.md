# AI Agent Platform

Tạo AI agent (tên, system prompt, model Gemini hoặc Claude, tools) và chat với agent. Node + Express + SQLite (`node:sqlite`) + React/Vite.

```bash
cp .env.example .env   # điền GEMINI_API_KEY (lấy ở https://aistudio.google.com/apikey)
npm install
npm run dev            # phát triển: giao diện http://localhost:5173 (API :3001)
npm start              # chạy thật: build React rồi chạy tất cả ở http://localhost:3001
npm test
```

- Vòng lặp agent (stream, gọi tool) cho Gemini và Claude: `server/agent.js`. API + DB: `server/index.js`.
- Thêm tool: thêm một mục vào `TOOLS` trong `server/tools.js` (`def` gửi cho Claude, `run` chạy trên server).
- Dữ liệu (agent + lịch sử chat) nằm trong `agents.db`; đổi vị trí bằng biến `DB_PATH`, đổi cổng bằng `PORT`.
- Model: chọn trong dropdown (danh sách ở `MODELS`, [server/agent.js](server/agent.js)). Thêm model mới thì thêm vào mảng đó.
