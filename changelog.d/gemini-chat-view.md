### Added
- Native Chat View and session transcript resolution for Gemini CLI (`gemini`). Ovis reads the
  active session JSONL from `~/.gemini/tmp/`, translates `$patch` deltas and thinking blocks into
  first-class conversation turns, trims large tool outputs, and displays collapsible tool accordions
  instead of falling back to terminal scrollback.
- Slash command and Agent Skills autocomplete for Gemini CLI (`/help`, `/compress`, `/rewind`,
  plus custom skills from `~/.gemini/skills`, `~/.gemini/extensions/*/skills`, and `.gemini/skills`).
