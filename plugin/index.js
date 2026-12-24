import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// OpenCode plugin shipped with the OpenChamber "Notes" extension.
// OpenCode loads this folder with a bare import, so it uses only Node builtins.
// The notes service writes a private bridge file with its loopback port and
// per-run token; every tool call re-reads it because the service port changes
// when OpenChamber restarts the service.

const PLUGIN_ID = 'openchamber-notes';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_TITLE = 120;
const MAX_TEXT = 8000;
const MAX_TAGS = 200;

function bridgePath() {
  const dir = process.env.OPENCHAMBER_NOTES_BRIDGE_DIR || join(homedir(), '.config', 'openchamber', 'notes-extension');
  return join(dir, 'bridge.json');
}

function readBridge() {
  try {
    const data = JSON.parse(readFileSync(bridgePath(), 'utf8'));
    if (!data || typeof data !== 'object') return null;
    if (!Number.isInteger(data.port) || data.port <= 0 || data.port > 65535) return null;
    if (typeof data.token !== 'string' || data.token.length === 0) return null;
    return data;
  } catch {
    return null;
  }
}

const SERVICE_DOWN = {
  ok: false,
  error: 'service_unavailable',
  message: 'Сервис заметок OpenChamber не запущен. Попроси пользователя открыть панель «Заметки» в OpenChamber (или включить расширение Notes) и повторить.',
};

async function callService(body, signal) {
  const bridge = readBridge();
  if (!bridge) return SERVICE_DOWN;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(`http://127.0.0.1:${bridge.port}/ai`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: combined,
    });
    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // fall through
    }
    return { ok: false, error: 'bad_service_response', message: `Сервис заметок ответил HTTP ${response.status}.` };
  } catch (error) {
    if (signal?.aborted) throw error;
    return SERVICE_DOWN;
  }
}

function pickDirectory(value) {
  if (!value || typeof value !== 'object') return null;
  const candidates = [
    value.location?.directory,
    value.location?.worktree,
    value.directory,
    value.worktree,
    value.project?.directory,
    value.data?.location?.directory,
    value.data?.location?.worktree,
    value.data?.directory,
    value.data?.worktree,
    value.data?.project?.directory,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

async function resolveDirectory(ctx, context) {
  const sessionID = context?.sessionID;
  if (sessionID && typeof ctx.session?.get === 'function') {
    try {
      const session = await ctx.session.get({ sessionID });
      const directory = pickDirectory(session);
      if (directory) return directory;
    } catch {
      // fall back to the plugin instance location below
    }
  }
  return pickDirectory(ctx.location) ?? pickDirectory(ctx.location?.project);
}

function cleanInput(input) {
  const source = input && typeof input === 'object' ? input : {};
  const output = {};
  if (typeof source.id === 'string' && source.id.trim()) output.id = source.id.trim().slice(0, 160);
  if (typeof source.title === 'string') output.title = source.title.slice(0, MAX_TITLE);
  if (typeof source.text === 'string') output.text = source.text.slice(0, MAX_TEXT);
  if (typeof source.tags === 'string' || Array.isArray(source.tags)) output.tags = source.tags;
  return output;
}

export default {
  id: PLUGIN_ID,
  setup: async (ctx) => {
    // eslint-disable-next-line no-console
    const log = () => {};
    try {
      await ctx.tool.transform((tools) => {
        tools.add({
          name: 'notes_list',
          description: 'Показать заметки пользователя из расширения Notes, видимые в текущей сессии: глобальные, проекта, ветки и этой сессии. Только чтение; права ИИ не требуются.',
          options: { codemode: false },
          input: {
            type: 'object',
            properties: {
              reason: { type: 'string', description: 'Зачем нужны заметки (необязательно, коротко)' },
            },
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const directory = await resolveDirectory(ctx, context);
            const result = await callService({
              action: 'list',
              sessionId: context?.sessionID ?? null,
              directory,
            }, context?.signal);
            return { content: JSON.stringify(result) };
          },
        });

        tools.add({
          name: 'notes_create',
          description: 'Создать заметку пользователя в расширении Notes. Если права ИИ запрещают создание, вернётся ошибка ai_disabled с полем suggestedBlock — покажи этот текст пользователю как UI-блок (```openui-lang ... root = Stack([NoteCard(...)])```), чтобы он сохранил заметку кнопкой в правом верхнем углу блока. Не пытайся обойти запрет.',
          options: { codemode: false },
          input: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Короткий заголовок заметки (до 120 символов)' },
              text: { type: 'string', description: 'Текст заметки (до 8000 символов)' },
              tags: { type: 'string', description: 'Теги через запятую (необязательно, до 8 тегов)' },
              scope: {
                type: 'string',
                enum: ['session', 'branch', 'project', 'global'],
                description: 'Область видимости: session (эта сессия, по умолчанию), branch (ветка), project (проект), global (везде)',
              },
            },
            required: ['title', 'text'],
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const directory = await resolveDirectory(ctx, context);
            const cleaned = cleanInput(input);
            const result = await callService({
              action: 'create',
              sessionId: context?.sessionID ?? null,
              directory,
              title: cleaned.title ?? '',
              text: cleaned.text ?? '',
              ...(cleaned.tags !== undefined ? { tags: cleaned.tags } : {}),
              ...(typeof input?.scope === 'string' ? { scope: input.scope } : {}),
            }, context?.signal);
            return { content: JSON.stringify(result) };
          },
        });

        tools.add({
          name: 'notes_update',
          description: 'Изменить существующую заметку пользователя по id (notes_list покажет id). Можно менять title, text и tags. Защищённые пользователем заметки (locked) и заметки при запрете ИИ менять нельзя — вернётся ошибка с объяснением.',
          options: { codemode: false },
          input: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'id заметки из notes_list' },
              title: { type: 'string', description: 'Новый заголовок (необязательно)' },
              text: { type: 'string', description: 'Новый текст (необязательно)' },
              tags: { type: 'string', description: 'Новые теги через запятую (необязательно)' },
            },
            required: ['id'],
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const directory = await resolveDirectory(ctx, context);
            const result = await callService({
              action: 'update',
              sessionId: context?.sessionID ?? null,
              directory,
              ...cleanInput(input),
            }, context?.signal);
            return { content: JSON.stringify(result) };
          },
        });

        tools.add({
          name: 'notes_delete',
          description: 'Удалить заметку пользователя по id. Защищённые (locked) заметки и заметки при запрете ИИ удалять нельзя — вернётся ошибка с объяснением.',
          options: { codemode: false },
          input: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'id заметки из notes_list' },
            },
            required: ['id'],
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const directory = await resolveDirectory(ctx, context);
            const result = await callService({
              action: 'delete',
              sessionId: context?.sessionID ?? null,
              directory,
              ...cleanInput(input),
            }, context?.signal);
            return { content: JSON.stringify(result) };
          },
        });
      });
      log('tools registered');
    } catch (error) {
      // Never crash OpenCode because notes could not register.
      console.error(`[${PLUGIN_ID}] could not register tools:`, error instanceof Error ? error.message : error);
    }
  },
};
