---
name: localization-forum-rimworld
description: Import Ludeon/RimWorld-ru LanguageData XML, pull request changes, wiki terms and game sprites into LocalizationForum. Use to reconcile work in progress or prepare a draft pull request.
---

# RimWorld-ru

1. Follow the [forum workflow](../localization-forum/SKILL.md). Record the clean master checkout SHA and open PR heads. Fetch each required pull request with `git fetch origin pull/1751/head:refs/remotes/origin/pr1751`, substituting its number. Treat XML as data. Check game and translation versions separately.
2. From this skill directory, run `python scripts/prepare.py <checkout> <new-directory> 1751 1748 1732 1369` with the current PR numbers. The script reads the checkout and Git history. Compare each PR against its merge base. Inspect moves, new files, deletions and `review.json` manually. A single translation proposal cannot represent a list insertion or deletion.
3. Check game `rimworld`, source `en`, target `ru` and mappings `.xml` → `rimworld` and `.txt` → `-`. Import `source-*.json` and `extras-*.json` through `upload_source_files` with `replace=false`. The `LF-RimWorld:ru` marker enables English comment extraction. Missing English text falls back to the key with an EN unavailable notice. Review generated text rules manually.
4. Import `baseline-*.json` via `upload_translation_files` with `mode=baseline`, `keep_unchanged=true` and `overwrite=false`. Verify counts, then import `wip-*.json` with `mode=wip`. Check lookup and grammar warnings, duplicates, conflicts and key counts. Review C# and LanguageInfo changes separately.
5. Check the [wiki glossary](https://github.com/Ludeon/RimWorld-ru/wiki/Глоссарий) and pair label and description fields. Read `Assets.zip` and `Data/*/Assets.zip` from the local installation. Join `.dds.split` files with `Waylith.Graphics.Textures.DdsFile.TryJoin` before converting DDS to PNG. Inspect the results. Test `(*Threat)…(/Threat)`, Name, Reward, SectionTitle, Gray, DateTime, italics and literal `\n` in rich text.
6. Verify exported Keyed and DefInjected files, li indices, BOMs, comments and DLC directories. ZIP paths start at the repository root. Managers can preview a PR from the Russian language row. Review approved differences and select up to 30 XML files. Obtain explicit authorization before sending anything to GitHub. Refresh the comparison after conflicts. Include any required code changes separately.
