# Solla skills and project checks

Two defaults help agents finish work correctly the first time instead of reporting it done early:
Solla skills (for Claude sessions) and project checks (for every provider).

## Solla skills

Every new Claude session gets three skills written for Solla Code:

- **verify-before-done**: before saying a change works, Claude finds the project's own test, typecheck, and lint commands (from AGENTS.md or CLAUDE.md first, then the package files and CI config) and runs the narrowest ones that cover the change, reporting what it ran.
- **fresh-eyes-review**: after a change that touches several files or risky logic, Claude reviews the diff as a stranger would. For larger changes it uses one read-only reviewer; small ones it re-reads itself.
- **plan-first**: before a multi-file change or work in unfamiliar code, Claude explores, writes a short plan, then implements.

Two skills from Anthropic's public collection come with them, unchanged and under their Apache 2.0 license:

- **frontend-design**: distinctive, deliberate visual design when building or reshaping UI.
- **mcp-builder**: building MCP servers that connect an agent to an outside service, with reference guides and an evaluation harness.

**unslop**, by Damir Sokolovsky ([heydamir/unslop](https://github.com/heydamir/unslop), CC BY 4.0), is bundled unchanged too. Ask Claude to unslop, polish or redesign a screen so it stops looking AI-generated: it audits the usual tells (purple gradients, glows, emoji labels), picks a direction from the product, then fixes spacing, color, icons, copy, type, layout, details, visuals and motion in that order. Its optional extras, saving a live page and rendering a before/after video, need Playwright and ffmpeg.

Anthropic's `skill-creator` is not bundled, because Claude chats signed in with a claude.ai account already have it. `webapp-testing` is not bundled either, because it drives a separate Playwright browser instead of Solla's preview browser.

A skill costs little until it is used: only its name and a one-line description sit in Claude's context, and Claude opens the rest when a task calls for it. They show up in Claude's skill list as `solla:verify-before-done`, `solla:frontend-design`, `solla:unslop`, and so on. Typing `$` in the composer of a Claude chat lists them too (marked **Solla**), so `$unslop` finds `solla:unslop`.

Turn them off in **Settings → Providers → Solla skills** on web and desktop, or **Settings → Solla skills** on the phone (one row per computer). The change applies to sessions that start afterwards. Codex and the other providers do not load Claude skills.

## Check before finishing

Mark one project action as the project's check, and the agent must pass it before finishing a turn in which it edited files:

1. Open the project's actions menu in a chat and add or edit an action, for example `pnpm test` or `make check`.
2. Turn on **Check before finishing**. A project has one check; turning it on for an action turns it off for the previous one. The action shows as "(check)" in the menu.

When an agent tries to finish after editing files, Solla runs the check in the thread's folder (its worktree, if it has one). Claude runs it through its native Stop hook; other providers run it automatically when the turn completes. If the check fails, the agent is sent back with the end of the output and keeps working; the work log shows "A check failed before finishing, so the agent kept working." After three failures in a row the agent may finish anyway, so a check that is broken for reasons outside the change cannot trap it. A check that runs longer than ten minutes counts as a failure.

The check applies to the project's main chats, not side chats. Keep it fast: it runs at the end of every turn that edits files. A `t3.json` script can set `"checkBeforeDone": true` to offer the same when it is imported.
