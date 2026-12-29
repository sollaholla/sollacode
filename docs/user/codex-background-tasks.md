# Codex background tasks

Codex subagents appear under the same background-tasks chip at the top right of the composer as Claude tasks. Each row identifies the child, its current work, status, and provider-reported cumulative tokens. A missing token reading says **tokens unknown**. Repeated readings replace the total rather than adding to it.

Child text, reasoning and command streams stay out of the main assistant transcript. Their progress and final summary belong to their background task. The main assistant can still report or discuss a child's results in its own reply.

When a Codex subagent views an image, the parent turn's work log shows a preview, just as it does for an image read by the main agent.

**Stop** targets that child's observed running turn, without interrupting the parent. Finished tasks can be dismissed, and the existing retention and stale-status rules apply. The panel is shared by desktop and web, including Safari on a phone.

## How many run at once

The cap on simultaneous Codex subagents is Codex's own, not this app's: a session allows a fixed number of concurrent agent threads including the main one (sessions report four by default). To raise it for an instance, add a config override to **Settings → Providers → Codex → Launch arguments**:

```
-c features.multi_agent_v2.max_concurrent_threads_per_session=8
```

The change applies to sessions started afterwards; running chats keep their current cap until their session restarts. Codex itself warns that many concurrent subagents increase usage quickly, so raise it only as far as you mean to spend. This knob is separate from the worker limit for [custom-agent delegation](./custom-agents.md#collaboration) and from the environment's [automatic turn limits](./composer.md#automatic-turn-limits).
