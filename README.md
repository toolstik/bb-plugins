# bb-plugins

Мои плагины для [bb](https://getbb.app).

| Плагин | Что делает |
| --- | --- |
| `bulk-delete` | Выделение нескольких тредов в сайдбаре и удаление или архивация разом. Удаление всех простаивающих дочерних тредов |
| `clean-copy` | Копирование текста из окна bb без цветов темы, фонов и шрифтов |
| `litellm` | Корпоративный LiteLLM через Claude Code и Codex, с выбором модели и сохранением личных подключений |
| `nested-session-count` | Число дочерних тредов рядом с названием в боковой панели |
| `new-chat-personal` | Кнопка и шорткат New thread всегда открывают чат без проекта |
| `obsidian` | Открывает ссылки на заметки Obsidian из чатов в Obsidian |
| `session-colors` | Цветные метки тредов в сайдбаре и заголовке |
| `statusline` | Заполнение контекста и лимиты провайдера в строке над композером |
| `thread-kanban` | Доска тредов bb, на которой агенты двигают карточки по мере выполнения работы |
| `token-cost` | Расход токенов Codex и Claude Code и оценка стоимости API за выбранный период. Раздел Token Cost и команда `bb token-cost` |
| `work-delegation` | Делегирование объёмных задач в дочерние треды bb |

## Установка

На каждом независимом сервере bb добавь маркетплейс в Settings → Plugin marketplaces. Укажи источник `git:github.com/toolstik/bb-plugins@main` или выполни в CLI команду для этого сервера.

```sh
bb marketplace add git:github.com/toolstik/bb-plugins@main
```

В магазине bb нажми **Install** у каждого нужного плагина. Из CLI можно установить выбранный плагин командой `bb plugin install <id>@toolstik`. Если несколько клиентов подключены к одному серверу bb, достаточно добавить маркетплейс и установить плагины один раз на этом сервере. При первом запуске `new-chat-personal` назначает Cmd+Shift+O своей команде.

## Обновления

Включи **Plugin updates** в Settings → Experiments. В Settings → Updates доступны **Update** и **Update all**. В CLI проверь обновления командой `bb plugin outdated` и установи нужное через `bb plugin update <id>`. Команда `bb plugin update --all` обновляет все плагины с доступными совместимыми версиями.

## Исходники

Локальный клон находится в `~/src/bb-plugins`, а исходники плагинов лежат в `plugins/<id>/`. [toolstik/bb-plugins](https://github.com/toolstik/bb-plugins)

В манифесте запись каждого плагина можно найти по его `id`. Поле `source.git.url` указывает репозиторий, `source.git.subdir` задаёт путь внутри него, а `source.git.ref` указывает ветку или другую ссылку Git. Для текущих записей указана ветка `main`. [marketplace.json](marketplace.json)

## Разработка

Для разработки на отдельном экземпляре bb установи плагин из локального каталога.

```sh
git clone https://github.com/toolstik/bb-plugins.git ~/src/bb-plugins
bb plugin install path:$HOME/src/bb-plugins/plugins/<id>
bb plugin dev ~/src/bb-plugins/plugins/<id>   # пересборка и перезагрузка при сохранении
```

Изменения попадут в штатную проверку обновлений на других серверах после `git push` в `main`. Для пуша нужна авторизация через `gh auth login` и `gh auth setup-git`.

Для нового плагина создай каталог `plugins/<id>/`, добавь запись в `marketplace.json` по образцу соседних и запушь изменения.
