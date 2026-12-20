---
name: localization-forum
description: Manage games, source files, translations, glossaries, rich text and revisions in LocalizationForum through MCP. Use for imports, moderation, exports and data verification.
---

# LocalizationForum

1. Connect to https://localization-forum.vercel.app/api/mcp using OAuth or a bearer token. Check `whoami`, `list_games`, `get_game` and your role. If tools are missing, reconnect and refresh the tool list in a new session. Keep tokens out of documents and URLs.
2. Check extension mappings in `get_game`. Configure `set_format_map` before importing. Send complete files to `upload_source_files` in batches of up to 3 MB with `replace=false`. For an additional source language, run `upload_source_language` with `preview=true`, review paths, keys and unmatched rows, then save.
3. Use `find_strings` with an explicit language and filter. Check proposals with `check_translation` before calling `propose_translations`. Preserve variables and control tags.
4. Choose an explicit `upload_translation_files` mode. Use `propose` or `approve` for AI translations. Managers can import accepted community translations as `baseline` and open pull request suggestions as `wip`. Keep `overwrite=false` unless asked to replace approvals. Review imported, proposed, skipped, warnings, rejected, errors and unknown counts.
5. Read `list_glossary`, `get_glossary_entry` and `get_rich_text` before editing. Send `upsert_glossary` entries with term, lang, translation, source_description, description and optional note and sprite_base64. Use PNGs up to 512 × 512 and 256 KiB. Omitted descriptions and images are preserved. Preview with `preview=true` before writing with `false`.
6. For `import_glossary_zip`, match IDs across `en.json` and `ru.json` entries containing text, description and note. Map IDs to `sprites/*.png` in `sprites.json`. Include formatting rules in `rich-text.json`, fonts in `fonts/` and icons in `icons/`. Use `upload_glossary_sprites` for images alone. Supply the entire rule set to `set_rich_text` or `rich_rules` because it replaces existing rules.
7. Before a revision, retrieve approved files via `download_approved_file`. Follow `next_offset` and assemble the returned base64 chunks. Only call `start_revision` with `stage=open` when requested. By default approvals return to voting. For an explicitly requested empty vote, pass `clean=true` to archive approvals and active proposals with authors and votes. Verify zero active approvals and proposals, then check the previous revision with `get_revision_history`. Unapproved strings export as source text. Publish releases separately only when authorized.
8. After writing, check statistics, sample strings and exported files. Report omissions and discrepancies separately.
