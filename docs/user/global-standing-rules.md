# Global standing rules

Different coding providers read different user-level global instruction files on your computer:

- **Claude** reads `~/.claude/CLAUDE.md`
- **Codex** reads `~/.codex/AGENTS.md`
- **Antigravity** reads `~/.gemini/GEMINI.md`
- Other providers (Cursor, Grok, OpenCode, Kimi, Muse, Deep Code) do not share a single native global rules file.

Solla Code keeps your personal standing rules consistent across every provider without editing your native CLI dotfiles or writing into repository instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`).

## Setting global standing rules in Solla

Open **Settings → Providers → Global standing rules** to write, edit, or clear a single set of global standing rules (up to 16 KiB):

- When set, Solla delivers your rules once per provider session (on session start, provider switch, or whenever the rules change), tracked by content hash so unchanged turns never repeat them.
- Rules are wrapped in `<solla_global_rules>` so agents treat them as user-level standing guidance and never copy them into repository files.
- Clearing the field restores default native/fallback behavior immediately.

## Automatic read-only fallback

When **Global standing rules** is left empty:

- **Claude** and **Codex** continue using their native `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` files without double-injection.
- **Antigravity** uses `~/.gemini/GEMINI.md` when it exists and is non-empty. If `~/.gemini/GEMINI.md` is missing or empty, Solla automatically shares `~/.codex/AGENTS.md` (falling back to `~/.claude/CLAUDE.md`) read-only once per session.
- **Cursor, Grok, OpenCode, Kimi, Muse, and Deep Code** automatically inherit the first available native global file read-only (`Codex` → `Claude` → `Antigravity`).

## Importing from native files

The **Native global rule files** status panel in **Settings → Providers → Global standing rules** shows which native files are present, empty, missing, or differ across providers on the host computer without displaying raw home paths. Use **Import from Claude**, **Import from Codex**, or **Import from Antigravity** to copy a native file into Solla's setting in one click (oversized files over 16 KiB are bounded cleanly at a line boundary with a truncation notice). If you already have rules saved or typed there, Solla asks before replacing them. Your native CLI files on disk are never modified.
