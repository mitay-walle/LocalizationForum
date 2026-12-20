---
name: localization-forum-rimworld
description: Импорт Ludeon/RimWorld-ru, XML LanguageData, правок из pull requests, терминов wiki и игровых спрайтов в LocalizationForum. Применяй для сверки WIP и подготовки черновика PR.
---

# RimWorld-ru

1. Используй также localization-forum. Запиши SHA чистого checkout master и открытых PR. Получи ветки командой `git fetch origin pull/1751/head:refs/remotes/origin/pr1751` для каждого нужного номера. Читай XML как данные. Сверяй версию игры отдельно от версии перевода.
2. Запусти `python scripts/prepare.py <checkout> <новый-каталог> 1751 1748 1732 1369` из каталога навыка. Скрипт читает только данные checkout и Git. Номера замени актуальными. Для каждого PR сравни diff с merge-base. Проверь переезды, новые файлы, удаления и review.json вручную. Вариант отдельной строки не описывает добавление или удаление элемента списка.
3. Проверь игру rimworld, основной язык en, перевод ru, карту .xml → rimworld, .txt → -. Загрузи source-*.json и extras-*.json через upload_source_files без replace. Маркер LF-RimWorld:ru включает чтение английских комментариев. Если нет соответствия, показывается ключ и EN unavailable. Вручную сверяй правила генерации текста.
4. Загрузи baseline-*.json через upload_translation_files с mode=baseline, keep_unchanged=true, overwrite=false. После сверки загрузи wip-*.json с mode=wip. Просмотри предупреждения по lookup и грамматике, дубликаты и конфликты. Сопоставь статистику с числом ключей. Изменения C# и LanguageInfo из PR требуют отдельной проверки.
5. Сверь термины с wiki/Глоссарий, описания с парами label и description. В локальной игре читай Assets.zip и Data/*/Assets.zip. Для .dds.split сначала используй Waylith.Graphics.Textures.DdsFile.TryJoin, затем конвертируй DDS в PNG и проверь визуально. Для Rich Text проверь пары (*Threat)…(/Threat), Name, Reward, SectionTitle, Gray, DateTime, курсив и литерал \n.
6. Проверь выгрузку Keyed и DefInjected, индексы li, BOM, комментарии и папки DLC. ZIP содержит файлы локализации от корня репозитория. Кнопка PR доступна управляющему у русского языка. Проверь список утверждённых отличий, выбери до 30 XML и дождись явного поручения на внешнюю отправку. При конфликте обнови сравнение. Для PR с зависимостью от кода добавь сопутствующий код отдельно.
