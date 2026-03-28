import 'dotenv/config';
import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import OpenAI from "openai";
import { db } from './server/db';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function initDatabase() {
  try {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE IF NOT EXISTS actionItems (
        id TEXT PRIMARY KEY,
        meetingId TEXT NOT NULL,
        task TEXT NOT NULL,
        status TEXT DEFAULT '未开始',
        assignee TEXT DEFAULT '待分配',
        dueDate TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS knowledgeBase (
        id TEXT PRIMARY KEY,
        meetingId TEXT,
        title TEXT NOT NULL,
        date TEXT,
        summary TEXT DEFAULT '',
        keyTakeaways TEXT DEFAULT '[]',
        actionItems TEXT DEFAULT '[]',
        participants TEXT DEFAULT '[]',
        tags TEXT DEFAULT '[]',
        votes TEXT DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        startTime TEXT DEFAULT '',
        status TEXT DEFAULT 'not_started',
        isHost INTEGER DEFAULT 1,
        participants INTEGER DEFAULT 0,
        participantNames TEXT DEFAULT '[]',
        summary TEXT DEFAULT '',
        decisions TEXT DEFAULT '[]',
        takeaways TEXT DEFAULT '[]',
        actionItems TEXT DEFAULT '[]',
        votes TEXT DEFAULT '[]'
      );
    `);
    try {
      db.exec("ALTER TABLE knowledgeBase ADD COLUMN votes TEXT DEFAULT '[]'");
    } catch (e) {
      // Ignore error if column already exists
    }
    console.log('[DB] Tables initialized successfully');
  } catch (error) {
    console.error('[DB] 初始化失败:', error);
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible client (4sAPI 中转平台) — 从 .env 读取 key 和 baseURL
// ---------------------------------------------------------------------------
function getGenAI(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY environment variable is not set");
  }
  const baseURL = process.env.OPENAI_BASE_URL ?? "https://api.deepseek.com";
  return new OpenAI({ apiKey, baseURL });
}

// ---------------------------------------------------------------------------
// Build the prompt sent to Gemini
// ---------------------------------------------------------------------------
type ChatMessage = {
  sender?: string;
  role?: string;
  text?: string;
  time?: string;
  [key: string]: unknown;
};

function buildPrompt(messages: ChatMessage[]): string {
  const transcript = messages
    .filter((m) => m.text)
    .map((m) => `[${m.time ?? ""}] ${m.sender ?? ""} (${m.role ?? ""}): ${m.text}`)
    .join("\n");

  return `你是一位专业的会议纪要助手，具备极强的信息提取能力与严谨态度。
请根据以下完整的会议聊天记录，提取所有关键决策和行动项。

【完整会议记录】
${transcript}

【提取规则】
- decisions（决策）：会议中所有被明确表态通过、达成共识、或形成结论的事项；每条需保留足够上下文，不得压缩简化。
- actions（行动项）：会议中所有提到需要后续跟进执行的任务，包括负责人（没有则填"待分配"）、截止时间（没有则填空字符串）；每一个细节任务均需独立列出，不得合并。
- 若会议记录中实在找不到对应内容，返回空数组 []，不要猜测或补充会议中未提到的内容。

请严格按照以下 JSON 格式返回，不要包含任何额外的解释或 markdown 代码块标记：
{
  "decisions": ["决策完整描述1", "决策完整描述2"],
  "actions": ["行动项完整描述1（负责人：XXX，截止：XXX）", "行动项完整描述2"]
}`;
}

// ---------------------------------------------------------------------------
// Parse JSON from model output, stripping optional ```json … ``` fences
// ---------------------------------------------------------------------------
function parseModelJson(raw: string): { decisions: string[]; actions: string[] } {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const parsed = JSON.parse(cleaned);
  return {
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
    actions: Array.isArray(parsed.actions) ? parsed.actions : [],
  };
}

function buildSummaryPrompt(messages: ChatMessage[], title: string = "未知会议"): string {
  const transcript = messages
    .filter((m) => m.text)
    .map((m) => `[${m.time ?? ""}] ${m.sender ?? ""} (${m.role ?? ""}): ${m.text}`)
    .join("\n");

  return `你是一位专业的会议纪要助手，具备极强的信息提取能力与严谨态度。
请根据以下【${title}】的完整会议聊天记录，精确提取所有关键决策和行动项。

【完整会议记录】
${transcript}

【提取规则】
- decisions（决策）：会议中所有被明确表态通过、达成共识、形成结论的事项；每条需保留足够上下文，不得压缩简化，确保阅读者无需参考原始记录即可理解决策内容。
- actions（行动项）：会议中所有提到需要后续跟进执行的任务，每一个细节任务均需独立列出（不得合并），并尽量从记录中提取：任务内容（task）、状态（status，默认"未开始"）、负责人（assignee，无则填"待分配"）、截止日期（dueDate，无则填空字符串）。
- 若会议记录中实在找不到对应内容，返回空数组 []，不要猜测或补充会议中未提到的内容。

请严格按照以下 JSON 格式返回，不要包含任何额外的解释或 markdown 代码块标记：
{
  "decisions": ["决策完整描述1", "决策完整描述2"],
  "actions": [
    {
      "task": "具体的任务完整描述，保留足够背景信息",
      "status": "未开始",
      "assignee": "负责人名字，没提到则为 待分配",
      "dueDate": "截止日期，格式如 2026-04-01，没提到则填空字符串"
    }
  ]
}`;
}

function parseEnhancedSummaryJson(raw: string): any {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const parsed = JSON.parse(cleaned);
  return {
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
    actions: Array.isArray(parsed.actions) ? parsed.actions : [],
  };
}

async function startServer() {
  initDatabase();
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // -------------------------------------------------------------------------
  // POST /api/sync  — read real todos from DB 
  // -------------------------------------------------------------------------
  app.post("/api/sync", async (req, res) => {
    const { meetingId } = req.body;

    // 目前 activeVote 功能没有扩展数据库支持，如果需要真实数据得后续加表
    const activeVote = null;
    if (meetingId) {
      console.warn(`[/api/sync] Frontend requested vote sync, but activeVote DB is not implemented yet.`);
    }

    if (!meetingId) {
      res.json({ todos: [], activeVote });
      return;
    }

    try {

      const stmt = db.prepare('SELECT * FROM actionItems WHERE meetingId = ?');
      const items = stmt.all(meetingId);

      const mapped = items.map((i: any) => ({
        id: i.id,
        text: i.task,
        checked: i.status === '已完成',
        status: i.status,
        assignee: i.assignee,
        dueDate: i.dueDate
      }));

      res.json({ todos: mapped, activeVote });
    } catch (err: any) {
      console.error('[/api/sync] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/gemini-summary  — real Gemini 1.5 Flash call
  // -------------------------------------------------------------------------
  app.post("/api/gemini-summary", async (req, res) => {
    // 1. Validate request body
    const { messages } = req.body as { messages?: ChatMessage[] };
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: "messages 字段必须是非空数组" });
      return;
    }

    // 2. Check API key early
    if (!process.env.OPENAI_API_KEY) {
      console.error("[gemini-summary] OPENAI_API_KEY is not set");
      res.status(503).json({ error: "API Key 未配置，请联系管理员" });
      return;
    }

    try {
      const ai = getGenAI();
      const prompt = buildPrompt(messages);
      const modelName = process.env.DEFAULT_MODEL || "deepseek-chat";

      console.log(`[gemini-summary] Calling ${modelName} with ${messages.length} messages…`);

      const response = await ai.chat.completions.create({
        model: modelName,
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" },
      });

      const rawText = response.choices[0]?.message?.content ?? "";
      console.log("[gemini-summary] Raw response:", rawText.slice(0, 200));

      const result = parseModelJson(rawText);
      res.json(result);
    } catch (err: unknown) {
      const error = err as { status?: number; message?: string; toString?: () => string };
      const statusCode = error?.status ?? 0;
      const message = error?.message ?? String(err);

      // Rate limit
      if (statusCode === 429 || message.includes("429") || message.toLowerCase().includes("quota")) {
        console.warn("[gemini-summary] Rate limit hit:", message);
        res.status(429).json({
          error: "请求过于频繁，请稍后再试 (Rate limit exceeded)",
          retryAfter: 60,
        });
        return;
      }

      // JSON parse failure from model output
      if (err instanceof SyntaxError) {
        console.error("[gemini-summary] JSON parse error:", err.message);
        res.status(500).json({ error: "AI 返回格式解析失败，请重试" });
        return;
      }

      console.error("[gemini-summary] Unexpected error:", err);
      res.status(500).json({ error: `总结生成失败：${message}` });
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/generate-summary  — Enhanced summary generator for End Meeting
  // -------------------------------------------------------------------------
  app.post("/api/generate-summary", async (req, res) => {
    const { chatMessages, meetingId, title } = req.body;
    if (!Array.isArray(chatMessages) || chatMessages.length === 0) {
      res.status(400).json({ error: "messages不能为空" });
      return;
    }

    if (!process.env.OPENAI_API_KEY) {
      res.status(503).json({ error: "API Key 未配置" });
      return;
    }

    try {
      const ai = getGenAI();
      const prompt = buildSummaryPrompt(chatMessages, title || '未命名会议');
      const modelName = process.env.DEFAULT_MODEL || "deepseek-chat";

      const response = await ai.chat.completions.create({
        model: modelName,
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" },
      });

      const rawText = response.choices[0]?.message?.content ?? "";
      const result = parseEnhancedSummaryJson(rawText);
      res.json(result);
    } catch (err: unknown) {
      console.error("[generate-summary] Error:", err);
      res.status(500).json({ error: "总结生成失败" });
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/qwen-chat  — real Qwen call for Knowledge Base AI Chat
  // -------------------------------------------------------------------------
  app.post("/api/qwen-chat", async (req, res) => {
    const { prompt } = req.body as { prompt?: string };
    if (!prompt) {
      res.status(400).json({ error: "prompt 字段必须提供" });
      return;
    }

    if (!process.env.OPENAI_API_KEY) {
      res.status(503).json({ error: "API Key 未配置" });
      return;
    }

    try {
      const ai = getGenAI();
      const modelName = process.env.DEFAULT_MODEL || "deepseek-chat";

      const response = await ai.chat.completions.create({
        model: modelName,
        messages: [{ role: "user", content: prompt }]
      });

      const rawText = response.choices[0]?.message?.content ?? "无法生成回答。";
      res.json({ text: rawText });
    } catch (err: unknown) {
      const error = err as { message?: string };
      console.error("[qwen-chat] Error:", err);
      res.status(500).json({ error: `AI 回答失败：${error?.message || err}` });
    }
  });

  // -------------------------------------------------------------------------
  // Phase 1 API: Knowledge Base
  // -------------------------------------------------------------------------
  app.get('/api/knowledge', async (_req, res) => {
    try {

      const entries = db.prepare('SELECT * FROM knowledgeBase').all();

      const formattedEntries = entries.map((e: any) => ({
        ...e,
        keyTakeaways: JSON.parse(e.keyTakeaways || '[]'),
        actionItems: JSON.parse(e.actionItems || '[]'),
        participants: JSON.parse(e.participants || '[]'),
        tags: JSON.parse(e.tags || '[]'),
        votes: JSON.parse(e.votes || '[]')
      }));
      res.json(formattedEntries);
    } catch (err: any) {
      console.error('[GET /api/knowledge] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/knowledge', async (req, res) => {
    const { meetingId, title, date, summary, keyTakeaways, actionItems, participants, tags, votes } = req.body;

    if (!meetingId || !title) {
      res.status(400).json({ error: 'meetingId and title are required' });
      return;
    }

    try {

      const id = Date.now().toString();
      const stmt = db.prepare(`
        INSERT INTO knowledgeBase (id, meetingId, title, date, summary, keyTakeaways, actionItems, participants, tags, votes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      stmt.run(
        id,
        meetingId,
        title,
        date || new Date().toISOString().split('T')[0],
        summary || '',
        JSON.stringify(keyTakeaways || []),
        JSON.stringify(actionItems || []),
        JSON.stringify(participants || []),
        JSON.stringify(tags || []),
        JSON.stringify(votes || [])
      );

      res.status(201).json({ success: true, id });
    } catch (err: any) {
      console.error('[POST /api/knowledge] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // -------------------------------------------------------------------------
  // Phase 1 API: Action Items (Todos)
  // -------------------------------------------------------------------------
  app.get('/api/todos/:meetingId', async (req, res) => {
    try {

      const stmt = db.prepare('SELECT * FROM actionItems WHERE meetingId = ?');
      const items = stmt.all(req.params.meetingId);
      // SQLite returns strings, so we map it appropriately to frontend structures.
      const mapped = items.map((i: any) => ({
        id: i.id,
        text: i.task,
        checked: i.status === '已完成',
        status: i.status,
        assignee: i.assignee,
        dueDate: i.dueDate
      }));
      res.json(mapped);
    } catch (err: any) {
      console.error('[GET /api/todos] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/todos', async (req, res) => {
    const { meetingId, task } = req.body;

    if (!meetingId || !task) {
      res.status(400).json({ error: 'meetingId and task are required' });
      return;
    }

    try {
      console.log('[Todos] 请求体:', req.body);

      const { meetingId, task, status, assignee, dueDate } = req.body;

      console.log('[Todos] 参数解析:', {
        meetingId,
        task,
        status,
        assignee,
        dueDate
      });

      const id = Date.now().toString();

      const stmt = db.prepare(`
        INSERT INTO actionItems (id, meetingId, task, status, assignee, dueDate)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      stmt.run(
        id,
        meetingId,
        task,
        status || '未开始',
        assignee || '待分配',
        dueDate || ''
      );

      console.log('[Todos] 插入成功');

      res.status(201).json({ success: true, id });

    } catch (err: any) {
      console.error('[Todos] 真实错误:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/todos/:id', async (req, res) => {
    const { status, task, assignee, dueDate } = req.body;
    try {

      const current = db.prepare('SELECT * FROM actionItems WHERE id = ?').get(req.params.id) as any;
      if (!current) {
        res.status(404).json({ error: 'Todo not found' });
        return;
      }
      const stmt = db.prepare(`
        UPDATE actionItems 
        SET task = ?, status = ?, assignee = ?, dueDate = ?
        WHERE id = ?
      `);
      stmt.run(
        task || current.task,
        status || current.status,
        assignee || current.assignee,
        dueDate || current.dueDate,
        req.params.id
      );
      res.json({ success: true });
    } catch (err: any) {
      console.error('[PATCH /api/todos] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/todos/:id', async (req, res) => {
    try {

      const stmt = db.prepare('DELETE FROM actionItems WHERE id = ?');
      stmt.run(req.params.id);
      res.json({ success: true });
    } catch (err: any) {
      console.error('[DELETE /api/todos] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/knowledge/:id', async (req, res) => {
    try {
      const stmt = db.prepare('DELETE FROM knowledgeBase WHERE id = ?');
      stmt.run(req.params.id);
      res.json({ success: true });
    } catch (err: any) {
      console.error('[DELETE /api/knowledge] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // GET 所有会议
  app.get('/api/meetings', (req, res) => {
    try {
      const rows = db.prepare('SELECT * FROM meetings ORDER BY rowid DESC').all() as any[];
      const meetings = rows.map(r => ({
        ...r,
        isHost: r.isHost === 1,
        participantNames: JSON.parse(r.participantNames || '[]'),
        decisions: JSON.parse(r.decisions || '[]'),
        takeaways: JSON.parse(r.takeaways || '[]'),
        actionItems: JSON.parse(r.actionItems || '[]'),
        votes: JSON.parse(r.votes || '[]'),
      }));
      res.json(meetings);
    } catch (err: any) {
      console.error('[GET /api/meetings]', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/meetings/:id', (req, res) => {
    try {
      // 先查 meetings 表
      const row = db.prepare('SELECT * FROM meetings WHERE id = ?').get(req.params.id) as any;
      if (row) {
        res.json({
          ...row,
          isHost: row.isHost === 1,
          participantNames: JSON.parse(row.participantNames || '[]'),
          decisions: JSON.parse(row.decisions || '[]'),
          takeaways: JSON.parse(row.takeaways || '[]'),
          actionItems: JSON.parse(row.actionItems || '[]'),
          votes: JSON.parse(row.votes || '[]'),
        });
        return;
      }

      // meetings 表找不到，去 knowledgeBase 表拼数据
      const kb = db.prepare('SELECT * FROM knowledgeBase WHERE meetingId = ?').get(req.params.id) as any;
      if (kb) {
        const actionItems = JSON.parse(kb.actionItems || '[]');
        res.json({
          id: req.params.id,
          title: kb.title,
          startTime: kb.date || '',
          status: 'finished',
          isHost: true,
          participants: 0,
          participantNames: JSON.parse(kb.participants || '[]'),
          summary: kb.summary || '',
          decisions: JSON.parse(kb.keyTakeaways || '[]').map((t: string, i: number) => ({
            id: String(i + 1),
            title: t,
            text: t
          })),
          takeaways: JSON.parse(kb.keyTakeaways || '[]').map((t: string, i: number) => ({
            id: String(i + 1),
            title: t,
            text: t
          })),
          actionItems: Array.isArray(actionItems) ? actionItems.map((a: any, i: number) => ({
            id: String(i + 1),
            task: typeof a === 'string' ? a : a.task || '',
            status: a.status || '进行中',
            assignee: a.assignee || '待分配',
            dueDate: a.dueDate || ''
          })) : [],
          votes: []
        });
        return;
      }

      res.status(404).json({ error: 'Meeting not found' });
    } catch (err: any) {
      console.error('[GET /api/meetings/:id]', err);
      res.status(500).json({ error: err.message });
    }
  });

  // POST 创建会议
  app.post('/api/meetings', (req, res) => {
    const { id, title, startTime, status, isHost, participants, participantNames } = req.body;
    if (!id || !title) {
      res.status(400).json({ error: 'id and title are required' });
      return;
    }
    try {
      db.prepare(`
        INSERT OR REPLACE INTO meetings (id, title, startTime, status, isHost, participants, participantNames)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, title, startTime || '', status || 'active', isHost ? 1 : 0, participants || 0, JSON.stringify(participantNames || []));
      res.status(201).json({ success: true, id });
    } catch (err: any) {
      console.error('[POST /api/meetings]', err);
      res.status(500).json({ error: err.message });
    }
  });

  // PATCH 更新会议（结束会议时保存总结数据）
  app.patch('/api/meetings/:id', (req, res) => {
    const { status, summary, decisions, takeaways, actionItems, votes } = req.body;
    try {
      const current = db.prepare('SELECT * FROM meetings WHERE id = ?').get(req.params.id) as any;
      if (!current) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }
      db.prepare(`
        UPDATE meetings SET
          status = ?,
          summary = ?,
          decisions = ?,
          takeaways = ?,
          actionItems = ?,
          votes = ?
        WHERE id = ?
      `).run(
        status || current.status,
        summary || current.summary,
        JSON.stringify(decisions || JSON.parse(current.decisions || '[]')),
        JSON.stringify(takeaways || JSON.parse(current.takeaways || '[]')),
        JSON.stringify(actionItems || JSON.parse(current.actionItems || '[]')),
        JSON.stringify(votes || JSON.parse(current.votes || '[]')),
        req.params.id
      );
      res.json({ success: true });
    } catch (err: any) {
      console.error('[PATCH /api/meetings]', err);
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE 删除会议
  app.delete('/api/meetings/:id', (req, res) => {
    try {
      db.prepare('DELETE FROM meetings WHERE id = ?').run(req.params.id);
      res.json({ success: true });
    } catch (err: any) {
      console.error('[DELETE /api/meetings]', err);
      res.status(500).json({ error: err.message });
    }
  });

  // -------------------------------------------------------------------------
  // Vite middleware / static serving
  // -------------------------------------------------------------------------
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, "dist")));
    app.get("*", (_req, res) => {
      res.sendFile(path.resolve(__dirname, "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
