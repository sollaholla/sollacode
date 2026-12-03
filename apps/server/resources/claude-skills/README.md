# Bundled Claude skills

Skills from [anthropics/skills](https://github.com/anthropics/skills), copied at commit
`2c5958ecac7cee2b583967a2c4981d0f4a75c579`. Each folder is licensed under the Apache License 2.0;
its `LICENSE.txt` holds the terms.

One change was made: in `mcp-builder/reference/node_mcp_server_v2.md`, an example address at a
real company domain became `john@example.com`, because this repository's public-safety check rejects
addresses at real domains.

- `frontend-design`: distinctive visual design for new or reshaped UI.
- `mcp-builder`: building MCP servers, with reference guides and an evaluation harness.

`unslop` comes from [heydamir/unslop](https://github.com/heydamir/unslop) by Damir Sokolovsky,
copied unchanged from `skills/unslop` at commit `97daa3eb365670ea3f87ed85356cbfcee18105a5`, with the
repository's `LICENSE` added beside it. It is licensed under Creative Commons Attribution 4.0
(CC BY 4.0); keep the credit in its `SKILL.md`. It turns AI-looking UI into a designed interface in
ordered passes. Its optional scripts (saving a live page, rendering a before/after video) need
Playwright and ffmpeg; the skill itself works without them.

The server build copies this folder into `dist/claude-skills`, and Claude sessions load the skills
through Solla's local plugin (`apps/server/src/provider/sollaSkills.ts`) next to Solla's own skills.
`skill-creator` is left out on purpose: Claude chats signed in with a claude.ai account already
have it as `anthropic-skills:skill-creator`, and a second copy would compete with it.
`webapp-testing` is left out because it drives a standalone Playwright browser, which Solla's
browser policy tells agents not to use.

To update, download the same folders at a newer commit, replace them here, redo the change above,
and change the commit. The same goes for `unslop` and its repository.
