# Changelog

Significant changes are grouped by deployment date, newest first.

## 2026-12-20

### Added

- Games can offer multiple source languages, illustrated glossaries and custom rich text. Managers can import terms, sprites and formatting rules together from a ZIP archive or manage them through MCP.
- The translation editor supports formatted input, tag completion, local drafts and direct links to individual strings and proposals.
- RimWorld projects can import approved translations and work in progress from GitHub separately, then submit reviewed XML changes as draft pull requests.

### Changed

- Proposals stay in creation order as votes change.
- Project documentation, API messages and MCP instructions now use English. The site retains its translated interfaces.

### Fixed

- Inserting a sprite no longer interrupts typing. Repeated line breaks survive editing in the formatted view.

## 2026-12-17

### Added

- Added ZanZarah JSON support and bulk import and approval of AI proposals.
- MCP clients can configure file formats, download approved files and start revisions while retaining proposals and votes.

### Fixed

- Validation distinguishes percentages in game text from printf placeholders.

## 2026-10-07

### Added

- Translation revisions preserve previous approvals for review. Managers can recover deleted source files and their translations for 30 days.
- Games can mix file formats, choose an output encoding per language and publish selected languages to GitHub.
- A read-only GitHub Pages snapshot keeps translations available during API outages.

### Changed

- Game repositories sync daily and after approvals instead of polling every hour.

### Fixed

- Exports preserve untranslated source text and original file paths.

## 2026-10-06

### Added

- Launched collaborative translation with GitHub sign-in, proposals, voting, moderator approval and downloadable releases.
- Added game creation, source uploads, built-in parsers and configurable line formats.
- Enabled MCP access through OAuth and personal tokens.

### Fixed

- The Gunpoint parser skips scene terminators when extracting dialogue.
