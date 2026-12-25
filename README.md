# openchamber-notes

[![OpenChamber](https://img.shields.io/badge/OpenChamber-%E2%89%A52.11.0-111827?style=flat-square)](https://openchamber.dev)
[![SDK](https://img.shields.io/badge/SDK-2.11%2B-2563eb?style=flat-square)](https://www.npmjs.com/package/@openchamber/sdk)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520-16a34a?style=flat-square)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square)](LICENSE)

**Заметки для OpenChamber:** UI-блоки `NoteCard` с кнопкой «В заметки» в правом верхнем углу, панель «Заметки» в правом рельсе, счётчик-метка у сессии в сайдбаре и инструменты для ИИ с правами по веткам и защитой отдельных заметок.

Расширение не требует ручной настройки портов: сервис, панель, блок и OpenCode-плагин сами находят друг друга после любого перезапуска OpenChamber.

---

## Возможности

| Что | Как работает |
| --- | --- |
| **NoteCard** | Агент выводит заметку как UI-блок. Кнопка в правом верхнем углу сохраняет её в «Заметки». |
| **Панель «Заметки»** | Правый рельс → иконка Notes. Создание, редактирование, удаление, теги, фильтры «Все / Сессия / Ветка / Проект». |
| **Метка в сайдбаре** | У сессии с заметками появляется счётчик «N заметок». |
| **Пункт в меню сессии** | «…» в шапке чата → «Заметки» открывает панель. |
| **Инструменты ИИ** | `notes_list`, `notes_create`, `notes_update`, `notes_delete` в OpenCode. |
| **Права ИИ** | Общий режим `manual` / `auto`, правила по веткам и шаблонам (`feature/*`), замок на конкретной заметке. |
| **Области видимости** | `session` — эта сессия, `branch` — текущая git-ветка, `project` — папка проекта, `global` — везде. |
| **Без переписывания портов** | Сервис читает порт и callback из окружения хоста, плагин — из `bridge.json`; после перезапуска всё подхватывается автоматически. |

---

## Установка

```bash
git clone https://github.com/ReaalRick/openchamber-notes.git
```

1. Подключите папку как расширение OpenChamber в разделе расширений (Integrations → Extensions → добавить расширение из папки), либо через API:

   ```bash
   curl -sS -X POST "http://127.0.0.1:40947/api/guests" \
     -H "Content-Type: application/json" \
     -b cookies.txt \
     -d '{"path":"/path/to/openchamber-notes"}'
   ```

2. Выдайте расширению запрошенные права: `service`, `instructions`, `opencodePlugin`, `marks` (в UI расширения или запросом `PUT /api/guests/notes/capabilities`).

После этого в правом рельсе появится кнопка **Notes**, а OpenCode подключит плагин с инструментами заметок.

> Порт `40947` в примере — это порт вашего OpenChamber; сама панель и блок работают через SDK-хост и порт знать не должны.

---

## UI-блок `NoteCard`

Агент создаёт блок как обычный Item UI-блока:

```openui-lang
root = Stack([NoteCard("Деплой на прод", "Перед релизом прогнать smoke-тесты и проверить миграции.", "релиз, чеклист", "session", "false")])
```

| Аргумент | Описание |
| --- | --- |
| `title` | Заголовок заметки (до 120 символов). |
| `text` | Текст (до 8000 символов). |
| `tags` | Теги через запятую (до 8 тегов). |
| `scope` | `session` (по умолчанию), `branch`, `project` или `global`. |
| `locked` | `"true"` — сразу защитить заметку от изменений ИИ. |

Кнопка **«В заметки»** в правом верхнем углу сохраняет заметку от имени пользователя: контекст сессии и папки берётся из хоста. После сохранения кнопка становится зелёной «Сохранено», а метка сессии обновляется.

---

## Права ИИ

По умолчанию действует режим **`manual`**: ИИ может только читать заметки и предлагать `NoteCard`. Если он вызывает `notes_create`, сервис отвечает `403 ai_disabled` и кладёт готовый `suggestedBlock` — агент показывает его пользователю, а сохраняет заметку человек кнопкой.

В панели «Заметки» можно:

- включить общий режим **`auto`** — ИИ разрешено создавать, менять и удалять незащищённые заметки;
- добавить правила по веткам: точное имя (`main`, `feature/special`) или шаблон со `*` (`feature/*`, `release/*`);
- защитить отдельную заметку кнопкой **«Защитить от ИИ»** — `locked: true` запрещает ИИ менять и удалять её даже в режиме `auto`; пользователь может редактировать её как обычно.

Приоритет правил: точное имя ветки → шаблон → общий переключатель. Ветка определяется сервисом через `git -C <папка> rev-parse --abbrev-ref HEAD` на каждый запрос, поэтому переключение ветки в сессии сразу меняет права.

Пример настроек:

```json
{
  "aiPolicy": "manual",
  "branchRules": [
    { "pattern": "feature/*", "policy": "auto" },
    { "pattern": "feature/special", "policy": "manual" }
  ]
}
```

### Инструменты OpenCode

| Инструмент | Назначение |
| --- | --- |
| `notes_list` | Показать заметки, видимые в текущей сессии/папке/ветке. Доступен всегда. |
| `notes_create` | Создать заметку (`title`, `text`, `tags`, `scope`). |
| `notes_update` | Изменить `title`, `text`, `tags` по `id`. |
| `notes_delete` | Удалить заметку по `id`. |

При отказе инструменты возвращают JSON с `error` (`ai_disabled`, `note_locked`, `service_unavailable`) и понятным сообщением; агент не пытается обойти запрет.

---

## Как это устроено

```mermaid
flowchart LR
  subgraph UI["OpenChamber UI"]
    Card["NoteCard<br/>кнопка «В заметки»"]
    Panel["Панель «Заметки»<br/>фильтры, права, правила"]
    Mark["Метка в сайдбаре<br/>и пункт меню сессии"]
  end

  subgraph Host["OpenChamber host"]
    SR["serviceRequest<br/>(SDK, без портов)"]
    CB["Host callbacks<br/>marks · instructions · events"]
  end

  subgraph Svc["Notes service (127.0.0.1)"]
    API["HTTP API + JSON store"]
    Bridge["bridge.json 0600<br/>port + token"]
  end

  subgraph OC["OpenCode"]
    Plugin["Плагин openchamber-notes<br/>4 инструмента"]
  end

  Card --> SR
  Panel --> SR
  SR --> API
  API --> CB
  CB --> Mark
  API <--> Bridge
  Plugin -->|"читает перед каждым вызовом"| Bridge
  Plugin -->|"POST /ai"| API
```

### Автоматический порт после перезапуска

В коде нет зашитых портов:

- сервис слушает `OPENCHAMBER_SERVICE_PORT` и ходит в хост по `OPENCHAMBER_HOST_CALLBACK_URL` с токеном `OPENCHAMBER_SERVICE_TOKEN`;
- панель и `NoteCard` обращаются к сервису только через `host.serviceRequest` из `@openchamber/sdk`;
- при старте сервис пишет `~/.config/openchamber/notes-extension/bridge.json` (`0600`) с актуальными `port`, `token`, `pid`;
- OpenCode-плагин перечитывает `bridge.json` перед каждым вызовом инструмента, поэтому переживает перезапуск OpenChamber и смену порта без правок кода;
- при штатной остановке сервис удаляет свой мост.

Данные хранятся в `OPENCHAMBER_SERVICE_DATA_DIR` (у OpenChamber это `~/.config/openchamber/guest-data/notes/notes.json`) и переживают перезапуски. Если `OPENCHAMBER_SERVICE_DATA_DIR` не задан, используется `~/.config/openchamber/notes-data/notes.json`.

---

## HTTP API сервиса

Все маршруты, кроме `/health`, требуют заголовок `Authorization: Bearer <OPENCHAMBER_SERVICE_TOKEN>`. Сервис слушает только `127.0.0.1`.

| Метод | Путь | Действие |
| --- | --- | --- |
| `GET` | `/health` | Проверка жизни. |
| `GET` | `/state?sessionId=&directory=` | Все заметки, настройки и вычисленный контекст (ветка, папка, сессия). |
| `POST` | `/notes` | Создать заметку от пользователя. |
| `PUT` | `/notes/:id` | Изменить `title`, `text`, `tags`, `locked`. |
| `DELETE` | `/notes/:id` | Удалить заметку. |
| `GET` / `PUT` | `/settings` | Прочитать или изменить `aiPolicy` и `branchRules`. |
| `POST` | `/ai` | Действия ИИ: `list`, `create`, `update`, `delete` с проверкой прав. |

---

## Структура репозитория

```text
openchamber-notes/
├── package.json              # манифест OpenChamber + npm-скрипты
├── blocks/
│   ├── note.ts / note.js     # исходник и собранный IIFE для NoteCard
│   └── note.html             # разметка и стили карточки
├── panel/
│   ├── main.ts / main.js     # исходник и собранный IIFE панели
│   ├── index.html
│   └── style.css
├── service/main.js           # локальный сервис (Node ESM, только builtins)
├── plugin/index.js           # OpenCode-плагин с 4 инструментами
├── scripts/build.mjs         # сборка бандлов через esbuild
├── LICENSE
└── README.md
```

---

## Разработка

```bash
npm install
npm run build
```

`blocks/note.js` и `panel/main.js` уже собраны и лежат в репозитории — для установки расширения сборка не нужна. `service/main.js` и `plugin/index.js` запускаются как есть.

Ограничения: до 2000 заметок, заголовок 120 символов, текст 8000, до 8 тегов, до 50 правил веток. Область `branch` требует, чтобы папка сессии была git-репозиторием с именованной веткой; при `detached HEAD` заметка с этой областью не создаётся.

---

## Безопасность

- Сервис доступен только на loopback и защищён случайным токеном, который генерирует OpenChamber.
- `bridge.json` создаётся с правами `0600`; токен не логируется и не попадает в репозиторий.
- Заметки, настройки и правила хранятся локально; расширение не отправляет данные наружу.
- Защищённые заметки (`locked`) недоступны для изменения и удаления инструментами ИИ, но остаются доступны пользователю в панели.

---

## Авторы

- [ReaalRick](https://github.com/ReaalRick)
- [OpenChamber](https://github.com/openchamber)

---

## Лицензия

[MIT](LICENSE) © 2026 ReaalRick, OpenChamber
