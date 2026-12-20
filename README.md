# LocalizationForum

[Open the forum](https://localization-forum.vercel.app/) · [Read-only mirror](https://mitay-walle.github.io/LocalizationForum/) · [Changelog](CHANGELOG.md)

LocalizationForum brings game translators and reviewers together. Contributors suggest translations for individual strings and vote on proposals. Moderators approve the text that goes into downloadable game files.

Anyone can browse and download translations. Sign in with GitHub to contribute. The mirror serves a daily snapshot when the API is unavailable.

## Download a translation

Choose a game and language. For a published version, follow the game's releases link and look for a tag such as `ru-1.6.0`. Download the ZIP asset and follow the game's installation instructions. For the latest approved text, download the language directly from the game page. The archive preserves the game's directory structure.

## Translate and review

1. Open a language and filter by translation status, search by key or text, or expand the file panel. Select the original language if the game offers more than one.
2. Hover over the key icon for file context and underlined terms for glossary definitions. Use the link icons to share a string or a specific proposal. The destination briefly highlights the linked item.
3. Press **+** to open the editor. For games with rich text, switch between markup, preview and line breaks. The toolbar inserts styles, sprites and breaks. Drafts are stored locally in the browser.
4. Keep placeholders such as `{0}` and `%s` intact. Resolve validation errors and review warnings before submitting with **Ctrl+Enter**.
5. Vote for one proposal per string and language. Changing your vote moves it to the new proposal. For actions that offer undo, use the notification or **Ctrl+Z**.

Use the gear menu to change the interface language, contrast and reading preferences.

## Manage a game

Create a game, specify the main source language and add target languages. Upload files or a folder with relative paths intact. Check the detected formats before importing. You can configure a parser per extension, preview custom line formats and select output encodings per language.

- Upload a second original by matching paths and keys. Missing strings fall back to the main original.
- Open **Glossary** to edit terms, descriptions and portraits. The **Rich Text** tab controls formatting and previews. You can exchange all of these in [one ZIP package](docs/DEVELOPMENT.md#glossary-packages).
- Use **Group translation** for open contributions, **Review** for moderator-only proposals and votes, and **Done** to close editing. By default a new revision returns approvals to voting and retains proposals and votes.
- To start at 0% with no active proposals or approvals, call MCP `start_revision` with `{"game":"example","lang":"ru","stage":"open","clean":true}`. The same option is available on `POST /api/games/:slug/revision`. This archives active variants with their authors and votes. Read previous approvals with MCP `get_revision_history` or `GET /api/games/:slug/revisions/:revision?lang=ru&page=1`. Participants may resubmit previous translations. Unapproved strings export as source text. Undo is available before new proposals or approval changes. Starting a revision does not publish a release.
- Manage moderators and bans in game settings. Default contributor limits are three proposals per person per string, 30 total per string and 500 per person per hour.
- Configure a GitHub repository to publish selected languages. For automated source imports, synchronization and releases, see the [game repository template](game-template/README.md).

## Connect an assistant

Open the gear menu for tokens and MCP connection details. Connect to `https://localization-forum.vercel.app/api/mcp` using OAuth or a personal token. Assistants act with your account's permissions and contribution limits. AI proposals carry an AI label. Bulk approvals require elevated permissions.

- [Forum MCP workflow](.agents/skills/localization-forum/SKILL.md)
- [RimWorld community imports and draft pull requests](.agents/skills/localization-forum-rimworld/SKILL.md)
- [Development, deployment and API reference](docs/DEVELOPMENT.md)
