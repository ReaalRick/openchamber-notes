import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

type BlockCall = { name: string; args: Record<string, string>; answered: string | null };
type ReadyContext = { directory: string | null; session: { id: string } | null };

const host = connectHost();
const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('NoteCard: missing root');

let ready: ReadyContext | null = null;
let pending: BlockCall | null = null;
let rendered = false;

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  ready = {
    directory: context.directory ?? null,
    session: context.session ? { id: context.session.id } : null,
  };
  if (pending && !rendered) render(pending);
});

host.onBlock((call) => {
  pending = call;
  if (ready) render(call);
});

const SCOPE_LABEL: Record<string, string> = {
  session: 'Сессия',
  branch: 'Ветка',
  project: 'Проект',
  global: 'Везде',
};

const svgNS = 'http://www.w3.org/2000/svg';
function icon(path: string, size = 14): SVGSVGElement {
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(svgNS, 'path');
  p.setAttribute('d', path);
  svg.append(p);
  return svg;
}

const ICON_BOOKMARK = 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z';
const ICON_CHECK = 'M20 6L9 17l-5-5';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function parseTags(value: string | undefined): string[] {
  return String(value ?? '')
    .split(',')
    .map((tag) => tag.trim().replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 8);
}

async function persist(call: BlockCall): Promise<void> {
  const args = call.args ?? {};
  const tags = parseTags(args.tags);
  const scope = ['session', 'branch', 'project', 'global'].includes(args.scope ?? '') ? args.scope : (args.scope ? 'session' : '');
  const body = {
    title: (args.title ?? '').trim(),
    text: (args.text ?? '').trim(),
    tags,
    scope,
    locked: args.locked === 'true',
    sessionId: ready?.session?.id ?? null,
    directory: ready?.directory ?? null,
  };
  const response = await host.serviceRequest({
    method: 'POST',
    path: '/notes',
    body: JSON.stringify(body),
  });
  let data: { ok?: boolean; error?: string; message?: string } = {};
  try {
    data = JSON.parse(response.body || '{}');
  } catch {
    data = {};
  }
  if (response.status < 200 || response.status >= 300 || data.ok === false) {
    throw new Error(data.message || 'Не удалось сохранить заметку');
  }
}

function render(call: BlockCall): void {
  rendered = true;
  const args = call.args ?? {};
  const title = (args.title ?? '').trim() || 'Без названия';
  const text = (args.text ?? '').trim();
  const tags = parseTags(args.tags);
  const scope = SCOPE_LABEL[args.scope ?? ''] ?? 'Сессия';
  const locked = args.locked === 'true';

  root!.replaceChildren();
  const card = el('article', 'note-card');
  card.setAttribute('data-surface', 'note-card');

  const button = el('button', 'note-save');
  button.type = 'button';
  button.title = 'Перенести в заметки';
  button.append(icon(ICON_BOOKMARK), el('span', undefined, 'В заметки'));

  const content = el('div', 'note-content');
  const heading = el('div', 'note-heading');
  const h = el('h3', 'note-title', title);
  const meta = el('div', 'note-meta');
  meta.append(el('span', 'note-chip', scope));
  if (locked) meta.append(el('span', 'note-chip note-chip-lock', 'защищена от ИИ'));
  heading.append(h, meta);
  content.append(heading);

  if (text) {
    content.append(el('p', 'note-text', text));
  }

  if (tags.length > 0) {
    const tagRow = el('div', 'note-tags');
    for (const tag of tags) tagRow.append(el('span', 'note-tag', `#${tag}`));
    content.append(tagRow);
  }

  const footer = el('div', 'note-footer');
  const status = el('span', 'note-status', '');
  footer.append(status);

  card.append(button, content, footer);
  root!.append(card);

  const setSaved = (): void => {
    button.replaceChildren(icon(ICON_CHECK), el('span', undefined, 'Сохранено'));
    button.classList.add('is-saved');
    button.disabled = true;
    status.textContent = 'Заметка добавлена в «Заметки»';
    status.classList.add('is-ok');
  };

  if (call.answered) {
    // The host replays the block after reload; keep the button usable for a fresh save only if nothing was stored.
  }

  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.disabled = true;
    button.classList.add('is-busy');
    button.replaceChildren(el('span', 'note-spinner'), el('span', undefined, 'Сохраняю…'));
    status.textContent = '';
    status.classList.remove('is-error', 'is-ok');
    persist(call)
      .then(() => setSaved())
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Не удалось сохранить заметку';
        button.disabled = false;
        button.classList.remove('is-busy');
        button.replaceChildren(icon(ICON_BOOKMARK), el('span', undefined, 'В заметки'));
        status.textContent = message;
        status.classList.add('is-error');
      });
  });
}

const cardObserver = new ResizeObserver(() => {
  const card = root!.firstElementChild as HTMLElement | null;
  if (!card) return;
  const height = Math.ceil(card.getBoundingClientRect().height + 6);
  void host.setHeight(Math.min(960, Math.max(24, height)));
});
cardObserver.observe(root!);
new MutationObserver(() => {
  const card = root!.firstElementChild as HTMLElement | null;
  if (card) cardObserver.observe(card);
}).observe(root!, { childList: true });
