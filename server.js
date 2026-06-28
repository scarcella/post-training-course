import express from 'express';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import chokidar from 'chokidar';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const COURSE_HTML = 'post-training-course.html';
const ANNOTATIONS_FILE = path.join(ROOT, 'course.annotations.json');
const CHATS_DIR = path.join(ROOT, '.chats');
const PORT = process.env.PORT || 4173;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Claude Code's --session-id requires a bare UUID; our annotation ids are
// `anno-<uuid>`. Resolve the UUID to use as the session key.
function sessionIdFor(anno, annotationId) {
  if (anno?.sessionId && UUID_RE.test(anno.sessionId)) return anno.sessionId;
  const stripped = (annotationId || '').replace(/^anno-/, '');
  return UUID_RE.test(stripped) ? stripped : null;
}

async function loadAnnotations() {
  if (!existsSync(ANNOTATIONS_FILE)) {
    return { '@context': 'http://www.w3.org/ns/anno.jsonld', items: [] };
  }
  return JSON.parse(await readFile(ANNOTATIONS_FILE, 'utf8'));
}

async function saveAnnotations(doc) {
  await writeFile(ANNOTATIONS_FILE, JSON.stringify(doc, null, 2) + '\n');
}

if (!existsSync(CHATS_DIR)) await mkdir(CHATS_DIR, { recursive: true });

const app = express();

// Reject cross-origin mutating requests: a malicious page in another tab
// could otherwise POST to localhost and drive Claude to edit files. Same-origin
// browser POSTs send a matching Origin; tools like curl send none (allowed).
const ALLOWED_ORIGINS = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.get('origin');
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return res.status(403).json({ error: 'cross-origin request blocked' });
  }
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.static(ROOT, { index: COURSE_HTML, extensions: ['html'] }));

app.get('/annotations', async (_req, res) => {
  res.json(await loadAnnotations());
});

app.post('/annotations', async (req, res) => {
  const incoming = req.body;
  if (!incoming || !incoming.target) return res.status(400).json({ error: 'missing target' });
  const doc = await loadAnnotations();
  const existing = incoming.id ? doc.items.find((a) => a.id === incoming.id) : null;
  const uuid = randomUUID();
  const id = incoming.id ?? `anno-${uuid}`;
  const created = existing?.created ?? incoming.created ?? new Date().toISOString();
  const sessionId = existing?.sessionId ?? incoming.sessionId ?? sessionIdFor(null, id) ?? uuid;
  // Server-assigned fields win over the client body.
  const next = { ...incoming, id, type: 'Annotation', created, sessionId };
  const idx = doc.items.findIndex((a) => a.id === id);
  if (idx >= 0) doc.items[idx] = next;
  else doc.items.push(next);
  await saveAnnotations(doc);
  res.json(next);
});

app.delete('/annotations/:id', async (req, res) => {
  const doc = await loadAnnotations();
  doc.items = doc.items.filter((a) => a.id !== req.params.id);
  await saveAnnotations(doc);
  res.json({ ok: true });
});

app.get('/chats/:id', async (req, res) => {
  const f = path.join(CHATS_DIR, `${req.params.id}.jsonl`);
  if (!existsSync(f)) return res.json({ messages: [] });
  const lines = (await readFile(f, 'utf8')).split('\n').filter(Boolean);
  res.json({ messages: lines.map((l) => JSON.parse(l)) });
});

app.post('/chats/:id', async (req, res) => {
  const annotationId = req.params.id;
  const message = (req.body?.message ?? '').toString();
  if (!message.trim()) return res.status(400).json({ error: 'empty message' });

  const doc = await loadAnnotations();
  const anno = doc.items.find((a) => a.id === annotationId);
  const quoted = anno?.target?.selector?.find((s) => s.type === 'TextQuoteSelector')?.exact ?? '';
  const userComment = anno?.body?.find((b) => b.purpose === 'commenting')?.value ?? '';

  const sessionId = sessionIdFor(anno, annotationId);
  if (!sessionId) {
    return res.status(400).json({ error: 'no valid session id for this annotation' });
  }

  const chatFile = path.join(CHATS_DIR, `${annotationId}.jsonl`);
  const isFirstTurn = !existsSync(chatFile);

  let prompt = message;
  if (isFirstTurn) {
    const context = [
      `You are embedded in an interactive HTML course at ${COURSE_HTML} in the current directory.`,
      `The user has highlighted this passage:`,
      `"""${quoted}"""`,
      userComment ? `Their note on it: "${userComment}"` : null,
      `When the user asks you to edit the course, edit ${COURSE_HTML} directly. The page auto-reloads on save. Do not commit; the user reviews diffs via git.`,
      ``,
      `Their question:`,
      message,
    ].filter(Boolean).join('\n');
    prompt = context;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  const sessionFlag = isFirstTurn ? ['--session-id', sessionId] : ['--resume', sessionId];
  // Force subscription/credit-pool auth: a stray ANTHROPIC_API_KEY would win in
  // headless `-p` mode and silently bill the metered API instead. (Set
  // USE_API_KEY=1 to opt back in.)
  const childEnv = { ...process.env };
  if (!process.env.USE_API_KEY) delete childEnv.ANTHROPIC_API_KEY;
  const child = spawn(
    'claude',
    [...sessionFlag, '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', prompt],
    { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] }, // ignore stdin -> no 3s wait
  );

  await writeFile(chatFile, '', { flag: 'a' });
  const userEntry = JSON.stringify({ role: 'user', content: message, ts: new Date().toISOString() }) + '\n';
  await writeFile(chatFile, userEntry, { flag: 'a' });

  let assistantBuf = '';
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line);
        if (evt.type === 'assistant' && evt.message?.content) {
          for (const block of evt.message.content) {
            if (block.type === 'text') {
              assistantBuf += block.text;
              res.write(`event: token\ndata: ${JSON.stringify({ text: block.text })}\n\n`);
            } else if (block.type === 'tool_use') {
              res.write(`event: tool\ndata: ${JSON.stringify({ name: block.name, input: block.input })}\n\n`);
            }
          }
        } else if (evt.type === 'result') {
          res.write(`event: done\ndata: ${JSON.stringify({ result: evt.result, cost: evt.total_cost_usd })}\n\n`);
        }
      } catch {
        // ignore non-JSON lines
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    res.write(`event: stderr\ndata: ${JSON.stringify({ text: chunk.toString() })}\n\n`);
  });

  child.on('close', async (code) => {
    if (assistantBuf) {
      const entry = JSON.stringify({ role: 'assistant', content: assistantBuf, ts: new Date().toISOString() }) + '\n';
      await writeFile(chatFile, entry, { flag: 'a' });
    }
    res.write(`event: close\ndata: ${JSON.stringify({ code })}\n\n`);
    res.end();
  });

  req.on('close', () => {
    if (!child.killed) child.kill('SIGTERM');
  });
});

const sseClients = new Set();
app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`event: hello\ndata: {}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) client.write(payload);
}

chokidar
  .watch(path.join(ROOT, COURSE_HTML), { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 200 } })
  .on('change', () => broadcast('course-changed', { at: new Date().toISOString() }));

app.listen(PORT, () => {
  console.log(`Course server: http://localhost:${PORT}/${COURSE_HTML}`);
});
