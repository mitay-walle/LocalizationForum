# Game repository template

Use one repository per game. Translators work on the forum and the sync workflow commits approved translations in the game's own formats.

## Set up the repository

1. Copy the contents of this directory to the repository root. Move `github-workflows/*.yml` to `.github/workflows/`.
2. Edit [game.json](game.json). Choose a unique `slug` using lowercase Latin letters, digits and hyphens. Set `title`, `sourceLang` and `languages`. Each target language code names its output directory.
3. Map extensions in `format_map`, for example `{".xml":"rimworld",".json":"json-nested",".png":"-"}`. A dash copies a file unchanged. The importer can infer unmapped extensions. Keep `format` for the legacy default. You can adjust the mapping and reparse in game settings.
4. Put originals under `source/` with their game-relative paths. RimWorld uses paths such as `Core/Keyed/`, `Core/DefInjected/` and `Royalty/`. Supply English originals or generated files with `TODO` and `EN:` comments.
5. Add language-specific validation rules under `rules/`. See [the Russian example](rules/ru.json). Maintain files outside the translation workflow, such as `LanguageInfo.xml` and `WordInfo/`, through normal pull requests.
6. In GitHub **Settings → Secrets and variables → Actions**, set the variable `FORUM_API_URL` to the forum origin without `/api`. Set the secret `FORUM_SYNC_TOKEN` to the forum's `SYNC_TOKEN`.
7. Push the sources and check **Import source**. To seed an existing translation, put it in its target directory, such as `ru/`, then run the workflow manually for that language. Existing approvals are protected unless you select overwrite.

## Workflows

| Workflow | Trigger | Result |
| --- | --- | --- |
| Import source | Changes to `source/`, `rules/` or `game.json`, or manual dispatch | Adds strings, flags changed originals for review and hides missing entries. |
| Sync translations | Approval dispatch, daily schedule or manual run | Commits approved files into language directories. Approval dispatches are throttled to about one per ten minutes. |
| Release translation | Manual run with a language and version | Syncs the language and publishes a ZIP with translator credits. |

Use the game version followed by the translation patch number. For example, the first Russian release for game 1.6 has tag `ru-1.6.0`. Run the release from master or the appropriate version branch.

The workflows use [scripts/forum.mjs](scripts/forum.mjs), which runs without third-party dependencies.
