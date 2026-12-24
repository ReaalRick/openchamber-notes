import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// OpenChamber local service (host runtime). No imports besides Node builtins:
// the host starts this file as-is from the package folder.
const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !token) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR || path.join(os.homedir(), '.config', 'openchamber', 'notes-data');
const bridgeDir = process.env.OPENCHAMBER_NOTES_BRIDGE_DIR || path.join(os.homedir(), '.config', 'openchamber', 'notes-extension');
const bridgePath = path.join(bridgeDir, 'bridge.json');
const storePath = path.join(dataDir, 'notes.json');

const SCOPES = ['session', 'branch', 'project', 'global'];
const POLICIES = ['manual', 'auto'];
const LIMITS = {
  notes: 2000,
  title: 120,
  text: 8000,
  tags: 8,
  tag: 24,
  rules: 50,
  pattern: 120,
  body: 1_000_000,
};

const DEFAULT_SETTINGS = { aiPolicy: 'manual', branchRules: [] };
let state = { version: 1, notes: [], settings: { ...DEFAULT_SETTINGS, branchRules: [] } };

// ---------- store ----------

const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;

function saveState() {
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${storePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, storePath);
  } catch (error) {
    console.error('[notes] could not save state:', error instanceof Error ? error.message : error);
  }
}

function normalizeRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const pattern = String(rule.pattern ?? '').trim().slice(0, LIMITS.pattern);
  if (!pattern) return null;
  return {
    id: typeof rule.id === 'string' && /^[a-z0-9_-]{1,40}$/i.test(rule.id) ? rule.id : newId('rule'),
    pattern,
    policy: rule.policy === 'auto' ? 'auto' : 'manual',
  };
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    const notes = Array.isArray(raw?.notes) ? raw.notes : [];
    state.notes = notes.filter((note) => note && typeof note === 'object' && typeof note.id === 'string' && typeof note.text === 'string').slice(0, LIMITS.notes);
    const policy = raw?.settings?.aiPolicy === 'auto' ? 'auto' : 'manual';
    const rules = Array.isArray(raw?.settings?.branchRules) ? raw.settings.branchRules : [];
    state.settings = {
      aiPolicy: policy,
      branchRules: rules.map(normalizeRule).filter(Boolean).slice(0, LIMITS.rules),
    };
  } catch {
    // first start or unreadable file: keep empty state
  }
}

// ---------- helpers ----------

const cleanText = (value, max) => String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);

function parseTags(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  const seen = new Set();
  const tags = [];
  for (const item of list) {
    const tag = String(item ?? '').trim().replace(/^#/, '').slice(0, LIMITS.tag);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
    if (tags.length >= LIMITS.tags) break;
  }
  return tags;
}

function titleFromText(text) {
  const firstLine = text.split('\n').find((line) => line.trim()) ?? '';
  return firstLine.trim().slice(0, 80);
}

function branchOf(directory) {
  if (!directory || typeof directory !== 'string') return '';
  let branch = '';
  try {
    branch = execFileSync('git', ['-C', directory, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    branch = '';
  }
  return branch;
}

function effectiveScope(scope, context) {
  const requested = SCOPES.includes(scope) ? scope : 'session';
  if (requested === 'global') return 'global';
  if (requested === 'project') return context.directory ? 'project' : context.sessionId ? 'session' : 'global';
  if (requested === 'branch') return context.directory && context.branch ? 'branch' : context.sessionId ? 'session' : 'global';
  return context.sessionId ? 'session' : context.directory ? 'project' : 'global';
}

function buildContext(input = {}) {
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim().slice(0, 160) : null;
  const directory = typeof input.directory === 'string' && input.directory.trim() ? input.directory.trim().slice(0, 1024) : null;
  const branch = branchOf(directory);
  return { sessionId, directory, branch };
}

function normalizeNoteInput(input, existing = null) {
  const text = cleanText(input.text ?? existing?.text ?? '', LIMITS.text);
  const title = cleanText(input.title ?? existing?.title ?? '', LIMITS.title) || titleFromText(text);
  const tags = input.tags === undefined ? (existing?.tags ?? []) : parseTags(input.tags);
  return { title, text, tags };
}

function isVisibleTo(note, context) {
  if (note.scope === 'global') return true;
  if (note.scope === 'project') return Boolean(context.directory && note.directory === context.directory);
  if (note.scope === 'branch') return Boolean(context.directory && context.branch && note.directory === context.directory && note.branch === context.branch);
  if (note.scope === 'session') return Boolean(context.sessionId && note.sessionId === context.sessionId);
  return false;
}

function globMatch(pattern, value) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}$`).test(value);
  } catch {
    return false;
  }
}

function policyFor(branch) {
  const rules = state.settings.branchRules;
  if (branch) {
    const exact = rules.find((rule) => rule.pattern === branch);
    if (exact) return exact.policy;
    const wildcard = rules.find((rule) => rule.pattern.includes('*') && globMatch(rule.pattern, branch));
    if (wildcard) return wildcard.policy;
  }
  return state.settings.aiPolicy;
}

function pluralNotes(count) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} заметка`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} заметки`;
  return `${count} заметок`;
}

// ---------- host callbacks (service -> OpenChamber) ----------

async function callHost(method, input) {
  const base = process.env.OPENCHAMBER_HOST_CALLBACK_URL;
  if (!base) throw new Error('host callback is unavailable');
  const response = await fetch(`${base.replace(/\/+$/, '')}/service/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, input }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => null);
  if (response.ok && body && body.result !== undefined) return body.result;
  throw new Error(body?.error?.message ?? `host answered HTTP ${response.status}`);
}

async function syncMark(sessionId) {
  if (!sessionId) return;
  const count = state.notes.filter((note) => note.scope === 'session' && note.sessionId === sessionId).length;
  const mark = count > 0
    ? { icon: 'sticky-note-line', tone: 'info', text: pluralNotes(count) }
    : null;
  await callHost('marks.set', { target: { sessionId }, mark }).catch(() => undefined);
}

async function restoreMarks() {
  const sessionIds = new Set(state.notes.filter((note) => note.scope === 'session' && note.sessionId).map((note) => note.sessionId));
  for (const sessionId of sessionIds) {
    await syncMark(sessionId);
  }
}

async function announceChange() {
  await callHost('panels.emit', { topic: 'notes', data: { type: 'changed' } }).catch(() => undefined);
}

function instructionsText() {
  const auto = state.settings.aiPolicy === 'auto';
  const rules = state.settings.branchRules;
  const ruleLines = rules.length === 0
    ? ''
    : `\nПравила по веткам (первое совпадение, * — любая часть имени): ${rules.map((rule) => `${rule.pattern} → ${rule.policy === 'auto' ? 'можно' : 'нельзя'}`).join('; ')}.`;
  return [
    'Заметки пользователя (расширение Notes).',
    `Инструменты: notes_list (прочитать видимые заметки), notes_create, notes_update, notes_delete.`,
    `Общая политика: ${auto ? 'ИИ разрешено создавать, изменять и удалять заметки (кроме защищённых).' : 'ИИ запрещено создавать, изменять и удалять заметки — только читать и предлагать.'}${ruleLines}`,
    'Если notes_create ответил ai_disabled, покажи пользователю UI-блок с полем suggestedBlock (в ```openui-lang): root = Stack([NoteCard("Заголовок", "Текст", "теги", "session", "false")]). Кнопка в правом верхнем углу блока сохранит заметку. Не обходи запрет.',
    'Заметки с locked=true защищены пользователем: их нельзя менять и удалять.',
  ].join('\n');
}

async function syncInstructions() {
  await callHost('instructions.set', { directory: null, text: instructionsText() }).catch(() => undefined);
}

function suggestedBlock(title, text, tags, scope, locked) {
  return `root = Stack([NoteCard(${JSON.stringify(title)}, ${JSON.stringify(text)}, ${JSON.stringify((tags ?? []).join(', '))}, ${JSON.stringify(scope)}, ${JSON.stringify(locked ? 'true' : 'false')})])`;
}

// ---------- note mutations ----------

function createNote(input, source) {
  if (state.notes.length >= LIMITS.notes) {
    return { error: 'too_many_notes', message: `Достигнут лимит заметок (${LIMITS.notes}).` };
  }
  const context = buildContext(input);
  const body = normalizeNoteInput(input);
  if (!body.text && !body.title) {
    return { error: 'empty_note', message: 'Заметка пустая: добавьте заголовок или текст.' };
  }
  const scope = effectiveScope(input.scope, context);
  const now = new Date().toISOString();
  const note = {
    id: newId('note'),
    title: body.title || titleFromText(body.text),
    text: body.text,
    tags: body.tags,
    scope,
    sessionId: scope === 'session' ? context.sessionId : (source === 'ai' ? context.sessionId : null),
    directory: scope === 'project' || scope === 'branch' ? context.directory : (source === 'ai' ? context.directory : null),
    branch: scope === 'branch' ? context.branch : null,
    source,
    locked: input.locked === true || input.locked === 'true',
    createdAt: now,
    updatedAt: now,
  };
  state.notes.unshift(note);
  saveState();
  return { note };
}

async function afterNoteChange(note) {
  if (note && note.scope === 'session' && note.sessionId) {
    await syncMark(note.sessionId);
  }
  await announceChange();
}

async function afterNoteDelete(note) {
  if (note && note.sessionId) {
    await syncMark(note.sessionId);
  }
  await announceChange();
}

// ---------- HTTP ----------

function json(res, status, body) {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > LIMITS.body) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJson(text) {
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return null;
  }
}

async function handleAi(body, res) {
  const action = body.action;
  const context = buildContext(body);
  const policy = policyFor(context.branch);

  if (action === 'list') {
    const notes = state.notes.filter((note) => isVisibleTo(note, context)).slice(0, 200);
    json(res, 200, { ok: true, policy, branch: context.branch, directory: context.directory, sessionId: context.sessionId, notes });
    return;
  }

  if (action === 'create') {
    const bodyInput = normalizeNoteInput(body);
    const requestedScope = SCOPES.includes(body.scope) ? body.scope : 'session';
    if (policy !== 'auto') {
      const block = suggestedBlock(
        bodyInput.title || titleFromText(bodyInput.text),
        bodyInput.text,
        bodyInput.tags,
        requestedScope,
        false,
      );
      json(res, 403, {
        ok: false,
        error: 'ai_disabled',
        policy,
        branch: context.branch,
        message: 'ИИ не может создавать заметки при текущих правах. Покажи пользователю UI-блок с suggestedBlock — он сохранит заметку кнопкой в правом верхнем углу.',
        suggestedBlock: block,
      });
      return;
    }
    if (!bodyInput.text && !bodyInput.title) {
      json(res, 400, { ok: false, error: 'empty_note', message: 'Заметка пустая: нужен title или text.' });
      return;
    }
    const created = createNote({ ...body, source: 'ai' }, 'ai');
    if (created.error) {
      json(res, 400, { ok: false, error: created.error, message: created.message });
      return;
    }
    await afterNoteChange(created.note);
    json(res, 200, { ok: true, note: created.note, policy, branch: context.branch });
    return;
  }

  if (action === 'update' || action === 'delete') {
    const note = state.notes.find((item) => item.id === body.id);
    if (!note) {
      json(res, 404, { ok: false, error: 'not_found', message: 'Заметка не найдена (возможно, удалена). Прочитай список через notes_list.' });
      return;
    }
    if (policy !== 'auto') {
      const hint = action === 'update' && typeof body.title === 'string' || typeof body.text === 'string'
        ? suggestedBlock(cleanText(body.title ?? note.title, LIMITS.title), cleanText(body.text ?? note.text, LIMITS.text), body.tags === undefined ? note.tags : parseTags(body.tags), note.scope, note.locked)
        : null;
      json(res, 403, {
        ok: false,
        error: 'ai_disabled',
        policy,
        branch: context.branch,
        message: 'ИИ не может изменять или удалять заметки при текущих правах.',
        ...(hint ? { suggestedBlock: hint } : {}),
      });
      return;
    }
    if (note.locked) {
      json(res, 403, {
        ok: false,
        error: 'note_locked',
        message: 'Заметка защищена пользователем (locked): ИИ не может её менять или удалять. Попроси пользователя снять защиту в панели «Заметки».',
      });
      return;
    }
    if (action === 'delete') {
      state.notes = state.notes.filter((item) => item.id !== note.id);
      saveState();
      await afterNoteDelete(note);
      json(res, 200, { ok: true, deleted: note.id, policy, branch: context.branch });
      return;
    }
    const body2 = normalizeNoteInput(body, note);
    if (!body2.text && !body2.title) {
      json(res, 400, { ok: false, error: 'empty_note', message: 'Заметка не может быть пустой.' });
      return;
    }
    note.title = body2.title || titleFromText(body2.text);
    note.text = body2.text;
    note.tags = body2.tags;
    note.updatedAt = new Date().toISOString();
    saveState();
    await afterNoteChange(note);
    json(res, 200, { ok: true, note, policy, branch: context.branch });
    return;
  }

  json(res, 400, { ok: false, error: 'bad_action', message: 'action должен быть list, create, update или delete' });
}

async function route(req, res, url) {
  if (url.pathname === '/health') {
    json(res, 200, { ok: true });
    return;
  }
  if (req.headers.authorization !== `Bearer ${token}`) {
    json(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  const method = req.method ?? 'GET';

  if (method === 'GET' && url.pathname === '/state') {
    const context = buildContext({
      sessionId: url.searchParams.get('sessionId'),
      directory: url.searchParams.get('directory'),
    });
    json(res, 200, {
      ok: true,
      notes: state.notes,
      settings: state.settings,
      context,
    });
    return;
  }

  if (method === 'GET' && url.pathname === '/settings') {
    json(res, 200, { ok: true, settings: state.settings });
    return;
  }

  if (method === 'PUT' && url.pathname === '/settings') {
    const body = parseJson(await readBody(req));
    if (!body) {
      json(res, 400, { ok: false, error: 'bad_json' });
      return;
    }
    const aiPolicy = POLICIES.includes(body.aiPolicy) ? body.aiPolicy : state.settings.aiPolicy;
    let branchRules = state.settings.branchRules;
    if (Array.isArray(body.branchRules)) {
      const seen = new Set();
      branchRules = [];
      for (const raw of body.branchRules.slice(0, LIMITS.rules)) {
        const rule = normalizeRule(raw);
        if (!rule || seen.has(rule.pattern)) continue;
        seen.add(rule.pattern);
        branchRules.push(rule);
      }
    }
    state.settings = { aiPolicy, branchRules };
    saveState();
    await syncInstructions();
    await announceChange();
    json(res, 200, { ok: true, settings: state.settings });
    return;
  }

  if (method === 'POST' && url.pathname === '/notes') {
    const body = parseJson(await readBody(req));
    if (!body) {
      json(res, 400, { ok: false, error: 'bad_json' });
      return;
    }
    const context = buildContext(body);
    if (body.scope === 'branch' && !context.branch) {
      json(res, 400, { ok: false, error: 'branch_unknown', message: 'Ветка не определена: папка сессии не является git-репозиторием или ветка не читается.' });
      return;
    }
    if (body.scope === 'project' && !context.directory) {
      json(res, 400, { ok: false, error: 'project_unknown', message: 'Папка проекта не определена.' });
      return;
    }
    const created = createNote({ ...body, source: 'user' }, 'user');
    if (created.error) {
      json(res, 400, { ok: false, error: created.error, message: created.message });
      return;
    }
    await afterNoteChange(created.note);
    json(res, 200, { ok: true, note: created.note });
    return;
  }

  if (method === 'PUT' && url.pathname.startsWith('/notes/')) {
    const id = decodeURIComponent(url.pathname.slice('/notes/'.length));
    const note = state.notes.find((item) => item.id === id);
    if (!note) {
      json(res, 404, { ok: false, error: 'not_found', message: 'Заметка не найдена.' });
      return;
    }
    const body = parseJson(await readBody(req));
    if (!body) {
      json(res, 400, { ok: false, error: 'bad_json' });
      return;
    }
    if (body.title !== undefined || body.text !== undefined || body.tags !== undefined) {
      const next = normalizeNoteInput(body, note);
      if (!next.text && !next.title) {
        json(res, 400, { ok: false, error: 'empty_note', message: 'Заметка не может быть пустой.' });
        return;
      }
      note.title = next.title || titleFromText(next.text);
      note.text = next.text;
      note.tags = next.tags;
    }
    if (typeof body.locked === 'boolean') {
      note.locked = body.locked;
    }
    note.updatedAt = new Date().toISOString();
    saveState();
    await afterNoteChange(note);
    json(res, 200, { ok: true, note });
    return;
  }

  if (method === 'DELETE' && url.pathname.startsWith('/notes/')) {
    const id = decodeURIComponent(url.pathname.slice('/notes/'.length));
    const note = state.notes.find((item) => item.id === id);
    if (!note) {
      json(res, 404, { ok: false, error: 'not_found', message: 'Заметка не найдена.' });
      return;
    }
    state.notes = state.notes.filter((item) => item.id !== id);
    saveState();
    await afterNoteDelete(note);
    json(res, 200, { ok: true, deleted: id });
    return;
  }

  if (method === 'POST' && url.pathname === '/ai') {
    const body = parseJson(await readBody(req));
    if (!body) {
      json(res, 400, { ok: false, error: 'bad_json' });
      return;
    }
    await handleAi(body, res);
    return;
  }

  json(res, 404, { ok: false, error: 'not_found' });
}

function writeBridge() {
  try {
    fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(bridgePath, JSON.stringify({ port, token, pid: process.pid, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    fs.chmodSync(bridgePath, 0o600);
  } catch (error) {
    console.error('[notes] could not write bridge file:', error instanceof Error ? error.message : error);
  }
}

function removeBridge() {
  try {
    const current = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
    if (current?.token === token) fs.unlinkSync(bridgePath);
  } catch {
    // nothing to clean
  }
}

loadState();

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  route(req, res, url).catch((error) => {
    const status = error && typeof error === 'object' && 'status' in error && Number(error.status) ? Number(error.status) : 500;
    json(res, status, { ok: false, error: 'internal', message: error instanceof Error ? error.message : 'failed' });
  });
});

server.listen(port, '127.0.0.1', () => {
  writeBridge();
  void restoreMarks();
  void syncInstructions();
});

const shutdown = () => {
  removeBridge();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
