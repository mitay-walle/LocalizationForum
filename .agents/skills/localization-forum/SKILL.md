---
name: localization-forum
description: Управление играми, оригиналами, переводами, глоссарием, Rich Text и ревизиями LocalizationForum через MCP. Используй для импорта, модерации, выгрузки и проверки данных форума.
---

# LocalizationForum

- Подключи https://localization-forum.vercel.app/api/mcp через OAuth или Bearer. Проверь `whoami`, `list_games`, `get_game` и роль. Если видны только старые инструменты, переподключи сервер и обнови список инструментов в новой сессии. Не вставляй токены в документы и ссылки.
- Сверь карту расширений через `get_game`. Настрой `set_format_map` до импорта. Для основных оригиналов вызывай `upload_source_files` с `replace=false`, пачками целых файлов до 3 МБ. Для другого исходного языка сначала вызови `upload_source_language` с `preview=true`, проверь пути, ключи и unmatched, затем сохрани.
- Ищи контекст через `find_strings` с явным языком и фильтром. Для своих предложений используй `check_translation` и `propose_translations`. Сохраняй переменные и управляющие теги.
- В `upload_translation_files` выбери режим явно. Для ИИ доступны `propose` и `approve`. Для уже принятого перевода сообщества используй `baseline`, для предложений из открытых PR — `wip`. Последние два режима доступны управляющему. По умолчанию сохраняй чужие утверждения через `overwrite=false`. Сверяй imported, proposed, skipped, warnings, rejected, errors и unknown.
- Перед правками вызови `list_glossary`, `get_glossary_entry` и `get_rich_text`. В `upsert_glossary` передай entries с term, lang, translation, source_description, description и при наличии note и sprite_base64. PNG до 512×512 и 256 КиБ. Пропущенные описания и картинки сохраняются. Сначала `preview=true`, затем `false`.
- Для пакета используй `import_glossary_zip`. Файлы en.json и ru.json содержат одинаковые ID с полями text, description и note. sprites.json связывает ID с путями sprites/*.png. Для оформления положи rich-text.json с rules, шрифты в fonts/, иконки в icons/. Для отдельных картинок используй `upload_glossary_sprites`. В `set_rich_text` и rich_rules передавай полный набор правил, так как он заменяет прежний.
- Перед новой ревизией выгрузи утверждённые файлы через `download_approved_file`, собери base64 по next_offset. Только по просьбе пользователя запускай `start_revision` со stage=open. Проверь сохранность вариантов, авторства и голосов.
- После записи перечитай статистику, примеры и выгрузку. Отдельно укажи пропуски и расхождения.
