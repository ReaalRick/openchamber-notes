import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

type Scope = 'session' | 'branch' | 'project' | 'global';
type Policy = 'manual' | 'auto';

type Note = {
  id: string;
  title: string;
  text: string;
  tags: string[];
  scope: Scope;
  sessionId: string | null;
  directory: string | null;
  branch: string | null;
  source: 'user' | 'ai';
  locked: boolean;
  createdAt: string;
  updatedAt: string;
};

type BranchRule = { id: string; pattern: string; policy: Policy };
type Settings = { aiPolicy: Policy; branchRules: BranchRule[] };
type HostState = {
  notes: Note[];
  settings: Settings;
  context: { sessionId: string | null; directory: string | null; branch: string };
};

const host = connectHost();
const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('Notes panel: missing #app');

let sessionId: string | null = null;
let directory: string | null = null;
let hostBranch = '';
let state: HostState | null = null;
let loading = true;
let loadedOnce = false;
let filter: 'all' | 'session' | 'branch' | 'project' = 'all';
let composerOpen = false;
let editingId: string | null = null;
let confirmDeleteId: string | null = null;
let confirmTimer: number | null = null;
let busy = false;
let banner: { kind: 'error' | 'success'; text: string } | null = null;
let bannerTimer: number | null = null;
let refreshing = false;

// ---------- tiny DOM helpers ----------

const SVG_NS = 'http://www.w3.org/2000/svg';
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(path: string, size = 15): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', path);
  svg.append(p);
  return svg;
}

const ICONS = {
  note: 'M15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9z M14 3v6h6 M8 13h8 M8 17h5',
  plus: 'M12 5v14 M5 12h14',
  close: 'M18 6L6 18 M6 6l12 12',
  trash: 'M3 6h18 M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2 M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6 M10 11v6 M14 11v6',
  edit: 'M12 20h9 M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
  lock: 'M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z M8 11V7a4 4 0 0 1 8 0v4',
  unlock: 'M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z M8 11V7a4 4 0 0 1 7.5-2',
  branch: 'M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M18 9a9 9 0 0 1-9 9',
  bot: 'M12 8V4H8 M4 8h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z M2 14h2 M20 14h2 M9 13v2 M15 13v2',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36 M21 3v6h-6',
  check: 'M20 6L9 17l-5-5',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 16v-4 M12 8h.01',
};

function iconSvg(name: keyof typeof ICONS, size = 15): SVGSVGElement {
  return icon(ICONS[name], size);
}

function button(className: string, label: string, iconName?: keyof typeof ICONS, title?: string): HTMLButtonElement {
  const b = el('button', className);
  b.type = 'button';
  if (title) b.title = title;
  if (iconName) b.append(iconSvg(iconName, 14));
  const span = el('span', undefined, label);
  b.append(span);
  return b;
}

function iconButton(className: string, iconName: keyof typeof ICONS, title: string): HTMLButtonElement {
  const b = el('button', className);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.append(iconSvg(iconName, 15));
  return b;
}

// ---------- data ----------

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response;
  try {
    response = await host.serviceRequest({
      method: method as 'GET' | 'POST' | 'PUT' | 'DELETE',
      path,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    throw new Error('Сервис заметок недоступен. Попробуйте открыть панель ещё раз.');
  }
  let data: any = null;
  try {
    data = JSON.parse(response.body || 'null');
  } catch {
    data = null;
  }
  if (response.status < 200 || response.status >= 300 || (data && data.ok === false)) {
    throw new Error(data?.message || data?.error || `Сервис ответил ошибкой ${response.status}`);
  }
  return data as T;
}

function contextQuery(): Record<string, string> {
  return {
    sessionId: sessionId ?? '',
    directory: directory ?? '',
  };
}

async function refresh(showSpinner = false): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  if (showSpinner && !loadedOnce) {
    loading = true;
    render();
  }
  try {
    const next = await api<HostState & { ok: boolean }>('GET', `/state?sessionId=${encodeURIComponent(sessionId ?? '')}&directory=${encodeURIComponent(directory ?? '')}`);
    state = { notes: next.notes ?? [], settings: next.settings ?? { aiPolicy: 'manual', branchRules: [] }, context: next.context ?? { sessionId, directory, branch: '' } };
    hostBranch = state.context?.branch ?? '';
    loading = false;
    loadedOnce = true;
  } catch (error) {
    loading = false;
    loadedOnce = true;
    showBanner('error', error instanceof Error ? error.message : 'Не удалось загрузить заметки');
  } finally {
    refreshing = false;
  }
  render();
}

function showBanner(kind: 'error' | 'success', text: string): void {
  banner = { kind, text };
  if (bannerTimer !== null) window.clearTimeout(bannerTimer);
  bannerTimer = window.setTimeout(() => {
    if (banner?.text === text) {
      banner = null;
      renderBanner();
    }
  }, kind === 'error' ? 6000 : 3000);
}

function setBanner(kind: 'error' | 'success', text: string): void {
  banner = { kind, text };
  if (bannerTimer !== null) window.clearTimeout(bannerTimer);
  bannerTimer = window.setTimeout(() => {
    if (banner?.text === text) {
      banner = null;
      renderBanner();
    }
  }, kind === 'error' ? 6000 : 3000);
  renderBanner();
}

async function mutate(action: () => Promise<unknown>, successText?: string): Promise<boolean> {
  if (busy) return false;
  busy = true;
  try {
    await action();
    if (successText) setBanner('success', successText);
    return true;
  } catch (error) {
    setBanner('error', error instanceof Error ? error.message : 'Не удалось выполнить действие');
    return false;
  } finally {
    busy = false;
  }
}

// ---------- static shell ----------

root.append(el('div', 'notes-loading', 'Загрузка заметок…'));

const shell = el('div', 'notes-shell');

const header = el('header', 'notes-header');
const brand = el('div', 'notes-brand');
const brandIcon = el('div', 'notes-brand-icon');
brandIcon.append(iconSvg('note', 20));
const brandText = el('div', 'notes-brand-text');
const h1 = el('h1', 'notes-title', 'Заметки');
const subtitle = el('div', 'notes-subtitle');
brandText.append(h1, subtitle);
brand.append(brandIcon, brandText);
const headerActions = el('div', 'notes-header-actions');
const refreshBtn = iconButton('notes-icon-btn', 'refresh', 'Обновить');
headerActions.append(refreshBtn);
header.append(brand, headerActions);

const bannerEl = el('div', 'notes-banner');
const scroller = el('div', 'notes-scroll');

// AI permissions card
const aiCard = el('section', 'notes-card notes-ai');
const aiHead = el('div', 'notes-card-head');
const aiHeadLeft = el('div', 'notes-ai-head-left');
const aiIconWrap = el('div', 'notes-ai-icon');
aiIconWrap.append(iconSvg('bot', 16));
const aiHeadText = el('div');
const aiTitle = el('div', 'notes-section-title', 'Права ИИ');
const aiHint = el('div', 'notes-section-hint');
aiHeadText.append(aiTitle, aiHint);
aiHeadLeft.append(aiIconWrap, aiHeadText);
const aiSwitchLabel = el('label', 'notes-switch');
const aiToggle = el('input');
aiToggle.type = 'checkbox';
aiToggle.id = 'ai-policy-toggle';
const aiSwitchTrack = el('span', 'notes-switch-track');
aiSwitchLabel.append(aiToggle, aiSwitchTrack);
aiHead.append(aiHeadLeft, aiSwitchLabel);
aiHint.textContent = 'Выключено: ИИ только читает и предлагает карточки, сохраняете вы. Включено: ИИ создаёт и меняет заметки, кроме защищённых.';

const rulesSection = el('div', 'notes-rules');
const rulesLabel = el('div', 'notes-rules-label', 'Правила по веткам');
const rulesHint = el('div', 'notes-rules-hint', 'Точное имя или шаблон со звёздочкой: feature/*, release/*. Первое совпадение важнее общего переключателя.');
const rulesList = el('div', 'notes-rules-list');
const ruleForm = el('div', 'notes-rule-form');
const rulePattern = el('input', 'notes-input notes-input-sm');
rulePattern.type = 'text';
rulePattern.placeholder = 'Ветка или шаблон, напр. feature/*';
rulePattern.maxLength = 120;
rulePattern.setAttribute('aria-label', 'Ветка или шаблон');
const rulePolicy = el('select', 'notes-select notes-select-sm');
rulePolicy.setAttribute('aria-label', 'Права ИИ для ветки');
const rulePolicyAllow = el('option', undefined, 'Разрешить');
rulePolicyAllow.value = 'auto';
const rulePolicyDeny = el('option', undefined, 'Запретить');
rulePolicyDeny.value = 'manual';
rulePolicy.append(rulePolicyAllow, rulePolicyDeny);
const ruleAdd = button('notes-btn notes-btn-secondary notes-btn-sm', 'Добавить правило', 'plus');
ruleForm.append(rulePattern, rulePolicy, ruleAdd);
rulesSection.append(rulesLabel, rulesHint, rulesList, ruleForm);
aiCard.append(aiHead, rulesSection);

// composer
const composerCard = el('section', 'notes-card notes-composer');
const composerToggle = el('button', 'notes-composer-toggle');
composerToggle.type = 'button';
const composerToggleIcon = el('span', 'notes-composer-toggle-icon');
composerToggleIcon.append(iconSvg('plus', 16));
const composerToggleText = el('span', 'notes-composer-toggle-text', 'Новая заметка');
composerToggle.append(composerToggleIcon, composerToggleText);

const composerBody = el('form', 'notes-composer-body');
const inputTitle = el('input', 'notes-input');
inputTitle.type = 'text';
inputTitle.placeholder = 'Заголовок';
inputTitle.maxLength = 120;
inputTitle.setAttribute('aria-label', 'Заголовок заметки');
const inputText = el('textarea', 'notes-textarea');
inputText.placeholder = 'Текст заметки…';
inputText.rows = 3;
inputText.maxLength = 8000;
inputText.setAttribute('aria-label', 'Текст заметки');
const inputRow = el('div', 'notes-input-row');
const inputTags = el('input', 'notes-input');
inputTags.type = 'text';
inputTags.placeholder = 'теги через запятую';
inputTags.maxLength = 200;
inputTags.setAttribute('aria-label', 'Теги');
const scopeSelect = el('select', 'notes-select');
scopeSelect.setAttribute('aria-label', 'Куда сохранить');
const scopeOptions: Array<[Scope, string]> = [
  ['session', 'Сессия'],
  ['branch', 'Ветка'],
  ['project', 'Проект'],
  ['global', 'Везде'],
];
for (const [value, label] of scopeOptions) {
  const opt = el('option', undefined, label);
  opt.value = value;
  scopeSelect.append(opt);
}
inputRow.append(inputTags, scopeSelect);
const composerActions = el('div', 'notes-composer-actions');
const composerCancel = button('notes-btn notes-btn-ghost notes-btn-sm', 'Отмена');
const composerSubmit = button('notes-btn notes-btn-primary notes-btn-sm', 'Сохранить заметку', 'check');
composerActions.append(composerCancel, composerSubmit);
composerBody.append(inputTitle, inputText, inputRow, composerActions);
composerCard.append(composerToggle, composerBody);

// filters
const filterBar = el('div', 'notes-filters');
const filterButtons = new Map<string, { button: HTMLButtonElement; count: HTMLSpanElement; label: HTMLSpanElement }>();
const FILTERS: Array<{ id: typeof filter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'session', label: 'Сессия' },
  { id: 'branch', label: 'Ветка' },
  { id: 'project', label: 'Проект' },
];
for (const item of FILTERS) {
  const b = el('button', 'notes-filter');
  b.type = 'button';
  b.dataset.filter = item.id;
  const label = el('span', 'notes-filter-label', item.label);
  const count = el('span', 'notes-filter-count', '0');
  b.append(label, count);
  b.addEventListener('click', () => {
    filter = item.id;
    renderFilters();
    renderNotes();
  });
  filterButtons.set(item.id, { button: b, count, label });
  filterBar.append(b);
}

const listTitleRow = el('div', 'notes-list-head');
const listTitle = el('div', 'notes-list-title', 'Заметки');
const listCount = el('div', 'notes-list-count', '');
listTitleRow.append(listTitle, listCount);
const listEl = el('div', 'notes-list');

scroller.append(composerCard, aiCard, filterBar, listTitleRow, listEl);
shell.append(header, bannerEl, scroller);
root.replaceChildren(shell);

void host.onServiceEvent((event: { topic: string; data: unknown }) => {
  if (event.topic === 'notes') void refresh();
});

// ---------- static event handlers ----------

refreshBtn.addEventListener('click', () => { void refresh(true); });

aiToggle.addEventListener('change', () => {
  const next: Policy = aiToggle.checked ? 'auto' : 'manual';
  const prev = state?.settings.aiPolicy === 'auto' ? 'auto' : 'manual';
  if (next === prev) return;
  void (async () => {
    aiToggle.disabled = true;
    const prevSettings = state?.settings;
    if (state) state.settings.aiPolicy = next;
    renderPolicy();
    const ok = await mutate(async () => {
      const result = await api<{ settings: Settings }>('PUT', '/settings', { aiPolicy: next });
      if (state) state.settings = result.settings;
      setBanner('success', next === 'auto' ? 'ИИ разрешено создавать и менять заметки' : 'ИИ снова может только предлагать заметки');
    });
    aiToggle.disabled = false;
    if (!ok) {
      if (state && prevSettings) state.settings.aiPolicy = prevSettings.aiPolicy;
      renderPolicy();
    }
  })();
});

ruleAdd.addEventListener('click', () => {
  const pattern = rulePattern.value.trim();
  if (!pattern) {
    setBanner('error', 'Укажите ветку или шаблон, например feature/*');
    rulePattern.focus();
    return;
  }
  if (state?.settings.branchRules.some((rule) => rule.pattern === pattern)) {
    setBanner('error', `Правило для «${pattern}» уже есть`);
    return;
  }
  const policy = rulePolicy.value === 'auto' ? 'auto' : 'manual';
  void (async () => {
    ruleAdd.disabled = true;
    const ok = await mutate(async () => {
      const current = state?.settings.branchRules ?? [];
      const result = await api<{ settings: Settings }>('PUT', '/settings', {
        branchRules: [...current, { pattern, policy }],
      });
      if (state) state.settings = result.settings;
      rulePattern.value = '';
      setBanner('success', `Правило для «${pattern}» добавлено`);
    });
    ruleAdd.disabled = false;
    renderPolicy();
  })();
});

rulePattern.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    ruleAdd.click();
  }
});

composerToggle.addEventListener('click', () => {
  composerOpen = !composerOpen;
  renderComposer();
  if (composerOpen) window.setTimeout(() => inputTitle.focus(), 30);
});
composerCancel.addEventListener('click', () => {
  composerOpen = false;
  clearComposer();
  renderComposer();
});
composerBody.addEventListener('submit', (event) => {
  event.preventDefault();
  const title = inputTitle.value.trim();
  const text = inputText.value.trim();
  if (!title && !text) {
    setBanner('error', 'Добавьте заголовок или текст заметки');
    inputTitle.focus();
    return;
  }
  if (scopeSelect.value === 'branch' && !hostBranch) {
    setBanner('error', 'Ветка не определена: папка сессии не является git-репозиторием');
    return;
  }
  const scope = scopeSelect.value as Scope;
  void (async () => {
    composerSubmit.disabled = true;
    const ok = await mutate(async () => {
      await api('POST', '/notes', {
        title,
        text,
        tags: inputTags.value,
        scope,
        sessionId,
        directory,
      });
      setBanner('success', 'Заметка сохранена');
    });
    composerSubmit.disabled = false;
    if (ok) {
      clearComposer();
      composerOpen = false;
      renderComposer();
      await refresh();
    }
  })();
});

function clearComposer(): void {
  inputTitle.value = '';
  inputText.value = '';
  inputTags.value = '';
}

// ---------- render ----------

function relativeTime(iso: string): string {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return '';
  const diff = Math.max(0, Date.now() - time);
  if (diff < 45_000) return 'только что';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} мин назад`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} ч назад`;
  const date = new Date(time);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString('ru-RU', sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

function scopeLabel(scope: Scope): string {
  return scope === 'session' ? 'Сессия' : scope === 'branch' ? 'Ветка' : scope === 'project' ? 'Проект' : 'Везде';
}

function plural(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ${few}`;
  return `${count} ${many}`;
}

function visibleNotes(notes: Note[]): Note[] {
  if (filter === 'all') return notes;
  if (filter === 'session') return notes.filter((note) => note.scope === 'session' && sessionId !== null && note.sessionId === sessionId);
  if (filter === 'branch') return notes.filter((note) => note.scope === 'branch' && note.directory === directory && note.branch === (hostBranch || note.branch));
  return notes.filter((note) => note.scope === 'global' || (note.scope === 'project' && note.directory === directory));
}

function counts(notes: Note[]): Record<string, number> {
  return {
    all: notes.length,
    session: notes.filter((note) => note.scope === 'session' && sessionId !== null && note.sessionId === sessionId).length,
    branch: notes.filter((note) => note.scope === 'branch' && note.directory === directory && note.branch === hostBranch).length,
    project: notes.filter((note) => note.scope === 'global' || (note.scope === 'project' && note.directory === directory)).length,
  };
}

function renderBanner(): void {
  bannerEl.replaceChildren();
  bannerEl.className = banner ? `notes-banner is-${banner.kind}` : 'notes-banner';
  if (!banner) return;
  bannerEl.append(iconSvg(banner.kind === 'success' ? 'check' : 'info', 15));
  const text = el('span', 'notes-banner-text', banner.text);
  const close = iconButton('notes-banner-close', 'close', 'Скрыть');
  close.addEventListener('click', () => {
    banner = null;
    renderBanner();
  });
  bannerEl.append(text, close);
}

function renderHeader(): void {
  const folder = directory ? directory.split(/[\\/]/).filter(Boolean).pop() ?? directory : '';
  const parts: string[] = [];
  if (hostBranch) parts.push(`ветка ${hostBranch}`);
  if (folder) parts.push(folder);
  subtitle.textContent = parts.length > 0 ? parts.join(' · ') : 'Личные заметки и заметки сессий';
  const noteCount = state?.notes.length ?? 0;
  subtitle.textContent += ` · ${plural(noteCount, 'заметка', 'заметки', 'заметок')}`;
  const isAuto = state?.settings.aiPolicy === 'auto';
  const chipExisting = header.querySelector('.notes-policy-chip');
  if (chipExisting) chipExisting.remove();
  const chip = el('span', `notes-policy-chip ${isAuto ? 'is-auto' : 'is-manual'}`, isAuto ? 'ИИ: может создавать' : 'ИИ: только предлагает');
  chip.title = 'Текущая общая политика ИИ. Правила по веткам могут её переопределить.';
  brandText.append(chip);
}

function renderFilters(): void {
  const all = state?.notes ?? [];
  const c = counts(all);
  for (const item of FILTERS) {
    const entry = filterButtons.get(item.id)!;
    entry.button.classList.toggle('is-active', filter === item.id);
    entry.button.setAttribute('aria-pressed', filter === item.id ? 'true' : 'false');
    entry.count.textContent = String(c[item.id] ?? 0);
  }
  const list = visibleNotes(all);
  listCount.textContent = plural(list.length, 'заметка', 'заметки', 'заметок');
}

function renderComposer(): void {
  composerCard.classList.toggle('is-open', composerOpen);
  composerBody.style.display = composerOpen ? '' : 'none';
  composerToggleIcon.replaceChildren(iconSvg(composerOpen ? 'close' : 'plus', 16));
  composerToggleText.textContent = composerOpen ? 'Свернуть' : 'Новая заметка';
  composerSubmit.disabled = busy;
  if (composerOpen && scopeSelect.options.length > 0) {
    // keep the selected scope if the context lets it stay; default to session when a session exists
    const current = scopeSelect.value as Scope;
    const allowed = new Set<Scope>(['global']);
    if (directory) allowed.add('project');
    if (directory && (hostBranch || state?.context.branch)) allowed.add('branch');
    if (sessionId) allowed.add('session');
    for (const opt of Array.from(scopeSelect.options)) {
      const value = opt.value as Scope;
      opt.disabled = !allowed.has(value);
    }
    if (!allowed.has(current)) {
      scopeSelect.value = sessionId ? 'session' : directory ? 'project' : 'global';
    }
  }
}

function renderPolicy(): void {
  const settings = state?.settings ?? { aiPolicy: 'manual' as Policy, branchRules: [] };
  const isAuto = settings.aiPolicy === 'auto';
  aiToggle.checked = isAuto;
  aiHint.textContent = isAuto
    ? 'ИИ может создавать и изменять заметки, кроме защищённых. Правила по веткам ниже могут это запретить.'
    : 'ИИ только читает заметки и предлагает карточки NoteCard — сохраняете вы кнопкой в правом верхнем углу блока.';
  aiSwitchTrack.title = isAuto ? 'Выключить право ИИ создавать заметки' : 'Разрешить ИИ создавать заметки';

  rulesList.replaceChildren();
  if (settings.branchRules.length === 0) {
    rulesList.append(el('div', 'notes-rules-empty', 'Правил пока нет — действует общий переключатель.'));
  }
  for (const rule of settings.branchRules) {
    const row = el('div', 'notes-rule-row');
    const pattern = el('code', 'notes-rule-pattern', rule.pattern);
    const select = el('select', `notes-select notes-select-xs ${rule.policy === 'auto' ? 'is-auto' : 'is-manual'}`);
    select.setAttribute('aria-label', `Права ИИ для ветки ${rule.pattern}`);
    const allow = el('option', undefined, 'Разрешено ИИ');
    allow.value = 'auto';
    const deny = el('option', undefined, 'Запрещено ИИ');
    deny.value = 'manual';
    select.append(allow, deny);
    select.value = rule.policy;
    select.addEventListener('change', () => {
      const nextPolicy = select.value === 'auto' ? 'auto' : 'manual';
      const others = (state?.settings.branchRules ?? []).map((item) => item.id === rule.id ? { ...item, policy: nextPolicy } : item);
      void (async () => {
        select.disabled = true;
        const ok = await mutate(async () => {
          const result = await api<{ settings: Settings }>('PUT', '/settings', { branchRules: others });
          if (state) state.settings = result.settings;
          setBanner('success', `Ветка «${rule.pattern}»: ${nextPolicy === 'auto' ? 'ИИ разрешено' : 'ИИ запрещено'}`);
        });
        select.disabled = false;
        if (!ok) select.value = rule.policy;
        renderPolicy();
        renderHeader();
      })();
    });
    const remove = iconButton('notes-icon-btn notes-icon-btn-sm', 'trash', 'Удалить правило');
    remove.addEventListener('click', () => {
      const others = (state?.settings.branchRules ?? []).filter((item) => item.id !== rule.id);
      void (async () => {
        const ok = await mutate(async () => {
          const result = await api<{ settings: Settings }>('PUT', '/settings', { branchRules: others });
          if (state) state.settings = result.settings;
          setBanner('success', `Правило для «${rule.pattern}» удалено`);
        });
        if (ok) renderPolicy();
        renderHeader();
      })();
    });
    row.append(pattern, select, remove);
    rulesList.append(row);
  }
}

function renderNotes(): void {
  listEl.replaceChildren();
  const notes = state?.notes ?? [];
  const visible = visibleNotes(notes);
  if (loading && !loadedOnce) {
    listEl.append(el('div', 'notes-empty', 'Загрузка…'));
    return;
  }
  if (visible.length === 0) {
    const empty = el('div', 'notes-empty');
    const iconWrap = el('div', 'notes-empty-icon');
    iconWrap.append(iconSvg('note', 22));
    const title = el('div', 'notes-empty-title', notes.length === 0 ? 'Пока нет заметок' : 'Здесь заметок нет');
    const hint = el('div', 'notes-empty-hint', notes.length === 0
      ? 'Добавьте заметку выше или попросите ИИ предложить её — карточка NoteCard сохранится кнопкой в правом верхнем углу.'
      : 'Переключите фильтр или добавьте заметку в этой области.');
    empty.append(iconWrap, title, hint);
    listEl.append(empty);
    return;
  }

  for (const note of visible) {
    const card = el('article', `note-item ${note.locked ? 'is-locked' : ''}`);
    card.dataset.id = note.id;

    const top = el('div', 'note-item-top');
    const titleWrap = el('div', 'note-item-title-wrap');
    const title = el('h3', 'note-item-title', note.title || 'Без названия');
    const badges = el('div', 'note-item-badges');
    const sourceBadge = el('span', `note-badge note-badge-source is-${note.source}`);
    sourceBadge.append(iconSvg(note.source === 'ai' ? 'bot' : 'user', 11), el('span', undefined, note.source === 'ai' ? 'ИИ' : 'Вы'));
    badges.append(sourceBadge);
    const scopeBadge = el('span', 'note-badge', scopeLabel(note.scope));
    badges.append(scopeBadge);
    if (note.locked) {
      const lockBadge = el('span', 'note-badge note-badge-lock');
      lockBadge.append(iconSvg('lock', 11), el('span', undefined, 'Защита от ИИ'));
      badges.append(lockBadge);
    }
    titleWrap.append(title, badges);
    top.append(titleWrap);

    const metaRow = el('div', 'note-item-meta');
    const metaParts: string[] = [];
    if (note.scope === 'branch' && note.branch) metaParts.push(note.branch);
    if (note.scope === 'project' && note.directory) metaParts.push(note.directory.split(/[\\/]/).filter(Boolean).pop() ?? note.directory);
    if (note.scope === 'session' && note.sessionId) metaParts.push(`сессия ${note.sessionId.slice(0, 8)}`);
    metaParts.push(relativeTime(note.updatedAt));
    metaRow.textContent = metaParts.join(' · ');
    top.append(metaRow);

    card.append(top);

    if (editingId === note.id) {
      const form = el('form', 'note-edit-form');
      const eTitle = el('input', 'notes-input notes-input-sm');
      eTitle.type = 'text';
      eTitle.value = note.title;
      eTitle.maxLength = 120;
      eTitle.placeholder = 'Заголовок';
      eTitle.setAttribute('aria-label', 'Заголовок');
      const eText = el('textarea', 'notes-textarea notes-textarea-sm');
      eText.value = note.text;
      eText.rows = 4;
      eText.maxLength = 8000;
      eText.placeholder = 'Текст заметки';
      eText.setAttribute('aria-label', 'Текст');
      const eTags = el('input', 'notes-input notes-input-sm');
      eTags.type = 'text';
      eTags.value = note.tags.join(', ');
      eTags.placeholder = 'теги через запятую';
      eTags.setAttribute('aria-label', 'Теги');
      const editActions = el('div', 'note-item-actions');
      const saveBtn = button('notes-btn notes-btn-primary notes-btn-sm', 'Сохранить', 'check');
      saveBtn.type = 'submit';
      const cancelBtn = button('notes-btn notes-btn-ghost notes-btn-sm', 'Отмена');
      editActions.append(saveBtn, cancelBtn);
      form.append(eTitle, eText, eTags, editActions);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (busy) return;
        const nextTitle = eTitle.value.trim();
        const nextText = eText.value.trim();
        if (!nextTitle && !nextText) {
          setBanner('error', 'Заметка не может быть пустой');
          return;
        }
        saveBtn.disabled = true;
        void (async () => {
          const ok = await mutate(async () => {
            await api('PUT', `/notes/${encodeURIComponent(note.id)}`, { title: nextTitle, text: nextText, tags: eTags.value });
            setBanner('success', 'Изменения сохранены');
          });
          saveBtn.disabled = false;
          if (ok) {
            editingId = null;
            await refresh();
          }
        })();
      });
      cancelBtn.addEventListener('click', () => {
        editingId = null;
        renderNotes();
      });
      card.append(form);
    } else {
      if (note.text) {
        const text = el('p', 'note-item-text', note.text);
        card.append(text);
      }
      if (note.tags.length > 0) {
        const tags = el('div', 'note-item-tags');
        for (const tag of note.tags) tags.append(el('span', 'note-item-tag', `#${tag}`));
        card.append(tags);
      }
      const actions = el('div', 'note-item-actions');
      const lockBtn = button(`notes-btn notes-btn-ghost notes-btn-sm ${note.locked ? 'is-locked' : ''}`, note.locked ? 'Снять защиту' : 'Защитить от ИИ', note.locked ? 'unlock' : 'lock', 'Защищённую заметку ИИ не может менять и удалять');
      lockBtn.addEventListener('click', () => {
        void (async () => {
          lockBtn.disabled = true;
          const ok = await mutate(async () => {
            await api('PUT', `/notes/${encodeURIComponent(note.id)}`, { locked: !note.locked });
            setBanner('success', !note.locked ? 'Заметка защищена от ИИ' : 'Защита снята — ИИ снова может менять заметку');
          });
          lockBtn.disabled = false;
          if (ok) await refresh();
        })();
      });
      const editBtn = button('notes-btn notes-btn-ghost notes-btn-sm', 'Изменить', 'edit');
      editBtn.addEventListener('click', () => {
        editingId = note.id;
        confirmDeleteId = null;
        renderNotes();
      });
      const deleting = confirmDeleteId === note.id;
      const delBtn = button(`notes-btn notes-btn-ghost notes-btn-sm notes-btn-danger ${deleting ? 'is-confirm' : ''}`, deleting ? 'Точно удалить?' : 'Удалить', 'trash');
      delBtn.addEventListener('click', () => {
        if (busy) return;
        if (confirmDeleteId !== note.id) {
          confirmDeleteId = note.id;
          if (confirmTimer !== null) window.clearTimeout(confirmTimer);
          confirmTimer = window.setTimeout(() => {
            if (confirmDeleteId === note.id) {
              confirmDeleteId = null;
              renderNotes();
            }
          }, 3500);
          renderNotes();
          return;
        }
        confirmDeleteId = null;
        if (confirmTimer !== null) window.clearTimeout(confirmTimer);
        void (async () => {
          delBtn.disabled = true;
          const ok = await mutate(async () => {
            await api('DELETE', `/notes/${encodeURIComponent(note.id)}`);
            setBanner('success', 'Заметка удалена');
          });
          if (ok) await refresh();
          else renderNotes();
        })();
      });
      actions.append(lockBtn, editBtn, delBtn);
      card.append(actions);
    }
    listEl.append(card);
  }
}

function render(): void {
  renderHeader();
  renderPolicy();
  renderComposer();
  renderFilters();
  renderNotes();
  renderBanner();
  document.body.classList.toggle('is-loading', loading && !loadedOnce);
}

// ---------- host wiring ----------

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  sessionId = context.session?.id ?? null;
  directory = context.directory ?? null;
  void refresh(true);
});

host.onSession((session) => {
  const next = session?.id ?? null;
  if (next === sessionId) return;
  sessionId = next;
  editingId = null;
  composerOpen = false;
  renderComposer();
  void refresh();
});

host.onDirectory((nextDirectory) => {
  const next = nextDirectory ?? null;
  if (next === directory) return;
  directory = next;
  hostBranch = '';
  editingId = null;
  composerOpen = false;
  renderComposer();
  void refresh();
});
